const mongoose = require("mongoose");
const Kitty = require("../models/kitty");
const { NotFoundError, ForbiddenError, BadRequestError } = require("../errors");
const { newOwnerToken, hashOwnerToken, ownerTokenMatches } = require("../utils/ownerToken");
const { schedule, endMonth } = require("../utils/kittySchedule");

/**
 * Kitty / committee book-keeping (models/kitty.js). Read by link, written by
 * the organiser's owner token.
 */
const MAX_MEMBERS = 50;
const YEAR_MS = 365 * 86400000;

const expiryFor = (startMonth, memberCount) =>
  new Date(Date.parse(`${endMonth(startMonth, memberCount)}-01T00:00:00Z`) + YEAR_MS + 31 * 86400000);

const serialize = (doc) => {
  const k = doc.toObject ? doc.toObject() : doc;
  const rows = schedule(k);
  return {
    code: k.code,
    name: k.name,
    organizerName: k.organizerName,
    upiId: k.upiId,
    currency: k.currency,
    contributionMinor: k.contributionMinor,
    potMinor: k.contributionMinor * (k.members || []).length,
    startMonth: k.startMonth,
    endMonth: endMonth(k.startMonth, (k.members || []).length),
    members: (k.members || []).map((m) => ({ id: String(m._id), name: m.name })),
    payoutOrder: (k.payoutOrder || []).map(String),
    schedule: rows,
    updatedAt: k.updatedAt,
  };
};

const load = async (code, { owner } = {}) => {
  const query = Kitty.findOne({ code });
  if (owner !== undefined) query.select("+ownerTokenHash");
  const doc = await query;
  if (!doc) throw new NotFoundError("This kitty doesn't exist or has expired", "KITTY_NOT_FOUND");
  if (owner !== undefined && !ownerTokenMatches(owner, doc.ownerTokenHash)) {
    throw new ForbiddenError("Only the organiser can do that", "NOT_ORGANISER");
  }
  return doc;
};

const cleanNames = (names) => {
  const seen = new Set();
  return names
    .map((n) => String(n || "").trim())
    .filter((n) => n && !seen.has(n.toLowerCase()) && seen.add(n.toLowerCase()));
};

const create = async ({ name, organizerName, upiId, contributionMinor, startMonth, members }) => {
  const names = cleanNames(members).slice(0, MAX_MEMBERS);
  if (names.length < 2) throw new BadRequestError("A kitty needs at least two members");
  const memberDocs = names.map((n) => ({ _id: new mongoose.Types.ObjectId(), name: n }));
  const ownerToken = newOwnerToken();
  const doc = await Kitty.create({
    ownerTokenHash: hashOwnerToken(ownerToken),
    name,
    organizerName,
    upiId,
    contributionMinor,
    startMonth,
    members: memberDocs,
    payoutOrder: memberDocs.map((m) => m._id),
    expireAt: expiryFor(startMonth, memberDocs.length),
  });
  return { ...serialize(doc), ownerToken };
};

const get = async (code) => serialize(await load(code));

const MAX_CLAIMS = 600;
const sameKey = (month, memberId) => (p) => p.month === month && String(p.memberId) === String(memberId);

/**
 * Public: a member says "I've paid" for a month. Anyone with the link can do
 * this for any row, the same as a collection; it only shows "says paid" until
 * the organiser ticks it. Already ticked → nothing to do.
 */
const claim = async (code, { month, memberId }) => {
  const doc = await load(code);
  if (!doc.members.id(memberId)) throw new NotFoundError("That member isn't in this kitty", "MEMBER_NOT_FOUND");
  const months = new Set(schedule(doc.toObject()).map((r) => r.month));
  if (!months.has(month)) throw new BadRequestError("That month isn't part of this kitty");
  const key = sameKey(month, memberId);
  if (!doc.payments.some(key) && !doc.claims.some(key)) {
    if (doc.claims.length >= MAX_CLAIMS) doc.claims.shift();
    doc.claims.push({ month, memberId });
    await doc.save();
  }
  return serialize(doc);
};

/** A bank reference can pay for one row only; matching one SMS twice would double-count it. */
const assertRefUnused = (doc, upiRef, month, memberId) => {
  if (!upiRef) return;
  const other = doc.payments.find((p) => p.upiRef === upiRef && !sameKey(month, memberId)(p));
  if (other) {
    const who = doc.members.id(other.memberId)?.name || "someone else";
    throw new BadRequestError(`That payment (UPI ref ${upiRef}) is already marked for ${who}`, "UPI_REF_USED");
  }
};

/**
 * Owner edits. `payoutOrder` must be a permutation of the members; a member
 * added later joins the end of the order. Removing a member drops their
 * payments too, so no paid tick can point at nobody.
 */
const update = async (code, { ownerToken, ...changes }) => {
  const doc = await load(code, { owner: ownerToken });
  for (const key of ["name", "organizerName", "upiId", "contributionMinor", "startMonth"]) {
    if (changes[key] !== undefined) doc[key] = changes[key];
  }

  if (changes.addMembers?.length) {
    const have = new Set(doc.members.map((m) => m.name.toLowerCase()));
    for (const n of cleanNames(changes.addMembers)) {
      if (doc.members.length >= MAX_MEMBERS) break;
      if (have.has(n.toLowerCase())) continue;
      const _id = new mongoose.Types.ObjectId();
      doc.members.push({ _id, name: n });
      doc.payoutOrder.push(_id);
    }
  }

  for (const id of changes.removeMembers || []) {
    const m = doc.members.id(id);
    if (!m) continue;
    m.deleteOne();
    doc.payoutOrder = doc.payoutOrder.filter((o) => String(o) !== String(id));
    doc.payments = doc.payments.filter((p) => String(p.memberId) !== String(id));
    doc.claims = doc.claims.filter((c) => String(c.memberId) !== String(id));
  }

  if (changes.payoutOrder) {
    const ids = doc.members.map((m) => String(m._id)).sort();
    const next = [...changes.payoutOrder].map(String);
    if (next.length !== ids.length || [...next].sort().join() !== ids.join()) {
      throw new BadRequestError("The payout order must list every member exactly once");
    }
    doc.payoutOrder = next.map((id) => new mongoose.Types.ObjectId(id));
  }

  for (const { month, memberId, paid, upiRef = "" } of changes.payments || []) {
    if (!doc.members.id(memberId)) throw new NotFoundError("That member isn't in this kitty", "MEMBER_NOT_FOUND");
    const key = sameKey(month, memberId);
    const exists = doc.payments.some(key);
    if (paid) assertRefUnused(doc, upiRef, month, memberId);
    if (paid && !exists) doc.payments.push({ month, memberId, upiRef });
    if (!paid && exists) doc.payments = doc.payments.filter((p) => !key(p));
    // Ticked or unticked, the organiser has looked at it: the claim is settled.
    doc.claims = doc.claims.filter((c) => !key(c));
  }

  doc.expireAt = expiryFor(doc.startMonth, doc.members.length);
  await doc.save();
  return serialize(doc);
};

const remove = async (code, { ownerToken }) => {
  const doc = await load(code, { owner: ownerToken });
  await doc.deleteOne();
  return { deleted: true };
};

module.exports = { create, get, claim, update, remove, serialize, MAX_MEMBERS };
