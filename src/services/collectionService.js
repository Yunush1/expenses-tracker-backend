const Collection = require("../models/collection");
const { STATUS } = require("../models/collection");
const { NotFoundError, ForbiddenError, BadRequestError } = require("../errors");
const { newOwnerToken, hashOwnerToken, ownerTokenMatches } = require("../utils/ownerToken");

/**
 * Money collections (models/collection.js).
 *
 * Two kinds of caller, told apart only by what they hold:
 *  - the **link** (`code`): read it, add your own name if the organiser allows
 *    it, and say "I've paid" for a person;
 *  - the **owner token**: everything else — edit, add and remove people,
 *    confirm a payment, close the collection.
 */
const MAX_PEOPLE = 100;
const YEAR_MS = 365 * 86400000;

const serialize = (doc) => {
  const c = doc.toObject ? doc.toObject() : doc;
  const people = (c.people || []).map((p) => ({
    id: String(p._id),
    name: p.name,
    status: p.status,
    paidMinor: p.paidMinor || 0,
    claimedAt: p.claimedAt,
    confirmedAt: p.confirmedAt,
  }));
  const each = c.amountMinor || 0;
  const counted = (p) => p.paidMinor || each;
  return {
    code: c.code,
    title: c.title,
    note: c.note,
    organizerName: c.organizerName,
    upiId: c.upiId,
    currency: c.currency,
    amountMinor: each,
    dueDate: c.dueDate,
    allowJoin: c.allowJoin,
    closed: c.closed,
    people,
    totals: {
      people: people.length,
      confirmed: people.filter((p) => p.status === STATUS.CONFIRMED).length,
      claimed: people.filter((p) => p.status === STATUS.CLAIMED).length,
      collectedMinor: people.filter((p) => p.status === STATUS.CONFIRMED).reduce((s, p) => s + counted(p), 0),
      expectedMinor: each ? each * people.length : null,
    },
    updatedAt: c.updatedAt,
  };
};

const load = async (code, { owner } = {}) => {
  const query = Collection.findOne({ code });
  if (owner !== undefined) query.select("+ownerTokenHash");
  const doc = await query;
  if (!doc) throw new NotFoundError("This collection doesn't exist or has expired", "COLLECTION_NOT_FOUND");
  if (owner !== undefined && !ownerTokenMatches(owner, doc.ownerTokenHash)) {
    throw new ForbiddenError("Only the organiser can do that", "NOT_ORGANISER");
  }
  return doc;
};

const touch = (doc) => {
  doc.expireAt = new Date(Date.now() + YEAR_MS);
};

const uniqueNames = (names) => {
  const seen = new Set();
  return names
    .map((n) => String(n || "").trim())
    .filter((n) => n && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
};

const create = async ({ title, note, organizerName, upiId, amountMinor, dueDate, allowJoin, people = [] }) => {
  const ownerToken = newOwnerToken();
  const doc = await Collection.create({
    ownerTokenHash: hashOwnerToken(ownerToken),
    title,
    note,
    organizerName,
    upiId,
    amountMinor,
    dueDate,
    allowJoin,
    people: uniqueNames(people).slice(0, MAX_PEOPLE).map((name) => ({ name })),
  });
  return { ...serialize(doc), ownerToken };
};

const get = async (code) => serialize(await load(code));

const person = (doc, personId) => {
  const p = doc.people.id(personId);
  if (!p) throw new NotFoundError("That person isn't in this collection", "PERSON_NOT_FOUND");
  return p;
};

/** Public: add yourself. */
const join = async (code, { name }) => {
  const doc = await load(code);
  if (doc.closed) throw new BadRequestError("This collection is closed");
  if (!doc.allowJoin) throw new ForbiddenError("The organiser adds people to this collection", "JOIN_CLOSED");
  if (doc.people.length >= MAX_PEOPLE) throw new BadRequestError("This collection is full");
  const existing = doc.people.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  if (!existing) doc.people.push({ name });
  touch(doc);
  await doc.save();
  const added = existing || doc.people[doc.people.length - 1];
  return { ...serialize(doc), personId: String(added._id) };
};

/** Public: "I've paid". Never downgrades a confirmed payment. */
const claim = async (code, personId, { paidMinor = 0 } = {}) => {
  const doc = await load(code);
  if (doc.closed) throw new BadRequestError("This collection is closed");
  const p = person(doc, personId);
  if (p.status !== STATUS.CONFIRMED) {
    p.status = STATUS.CLAIMED;
    p.claimedAt = new Date();
    if (paidMinor > 0) p.paidMinor = paidMinor;
  }
  touch(doc);
  await doc.save();
  return serialize(doc);
};

/** Owner: edit details, add/remove people, set a person's status, close/reopen. */
const update = async (code, { ownerToken, ...changes }) => {
  const doc = await load(code, { owner: ownerToken });
  for (const key of ["title", "note", "organizerName", "upiId", "amountMinor", "dueDate", "allowJoin", "closed"]) {
    if (changes[key] !== undefined) doc[key] = changes[key];
  }
  if (changes.addPeople?.length) {
    const have = new Set(doc.people.map((p) => p.name.toLowerCase()));
    for (const name of uniqueNames(changes.addPeople)) {
      if (doc.people.length >= MAX_PEOPLE) break;
      if (!have.has(name.toLowerCase())) doc.people.push({ name });
    }
  }
  for (const id of changes.removePeople || []) {
    const p = doc.people.id(id);
    if (p) p.deleteOne();
  }
  for (const { personId, status, paidMinor, upiRef } of changes.setStatus || []) {
    const p = person(doc, personId);
    if (upiRef) {
      // One bank SMS pays for one person; matching it twice would double-count it.
      const other = doc.people.find((o) => o.upiRef === upiRef && String(o._id) !== String(p._id));
      if (other) throw new BadRequestError(`That payment (UPI ref ${upiRef}) is already marked for ${other.name}`, "UPI_REF_USED");
      p.upiRef = upiRef;
    }
    p.status = status;
    if (status === STATUS.PENDING) {
      p.claimedAt = null;
      p.confirmedAt = null;
      p.paidMinor = 0;
      p.upiRef = "";
    }
    if (status === STATUS.CONFIRMED) p.confirmedAt = new Date();
    if (paidMinor !== undefined) p.paidMinor = paidMinor;
  }
  touch(doc);
  await doc.save();
  return serialize(doc);
};

const remove = async (code, { ownerToken }) => {
  const doc = await load(code, { owner: ownerToken });
  await doc.deleteOne();
  return { deleted: true };
};

module.exports = { create, get, join, claim, update, remove, serialize, MAX_PEOPLE };
