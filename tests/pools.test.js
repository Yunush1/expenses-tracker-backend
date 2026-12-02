process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://localhost/test";

const test = require("node:test");
const assert = require("node:assert/strict");

const { addMonths, isMonth, schedule, endMonth } = require("../src/utils/kittySchedule");
const { newOwnerToken, hashOwnerToken, ownerTokenMatches } = require("../src/utils/ownerToken");
const v = require("../src/validators/poolValidators");
const Collection = require("../src/models/collection");
const collectionService = require("../src/services/collectionService");
const { normalizePath } = require("../src/utils/siteStats");

test("addMonths crosses year boundaries both ways", () => {
  assert.equal(addMonths("2026-11", 3), "2027-02");
  assert.equal(addMonths("2026-12", 1), "2027-01");
  assert.equal(addMonths("2027-01", -1), "2026-12");
  assert.equal(addMonths("2026-05", 0), "2026-05");
  assert.equal(endMonth("2026-12", 12), "2027-11");
});

test("isMonth only accepts YYYY-MM", () => {
  assert.ok(isMonth("2026-12"));
  for (const bad of ["2026-13", "2026-00", "2026-1", "26-12", "", null, 202612]) assert.ok(!isMonth(bad));
});

test("schedule gives each member one turn in payout order and tracks who paid", () => {
  const members = [
    { _id: "a", name: "Asha" },
    { _id: "b", name: "Bilal" },
    { _id: "c", name: "Chitra" },
  ];
  const rows = schedule({
    startMonth: "2026-12",
    members,
    payoutOrder: ["c", "a", "b", "gone"],
    payments: [
      { month: "2026-12", memberId: "a" },
      { month: "2026-12", memberId: "b" },
      { month: "2027-01", memberId: "c" },
    ],
  });
  assert.deepEqual(rows.map((r) => [r.month, r.recipientName]), [
    ["2026-12", "Chitra"],
    ["2027-01", "Asha"],
    ["2027-02", "Bilal"],
  ]);
  assert.deepEqual(rows[0].paidBy, ["a", "b"]);
  assert.equal(rows[0].paidCount, 2);
  assert.equal(rows[0].memberCount, 3);
  assert.equal(rows[2].paidCount, 0);
});

test("owner token: matches its own hash only", () => {
  const token = newOwnerToken();
  assert.ok(token.length >= 30);
  const hash = hashOwnerToken(token);
  assert.ok(ownerTokenMatches(token, hash));
  assert.ok(!ownerTokenMatches(newOwnerToken(), hash));
  assert.ok(!ownerTokenMatches("", hash));
  assert.ok(!ownerTokenMatches(token, ""));
  assert.ok(!ownerTokenMatches(token, "abcd"));
});

test("createCollection validates and normalises", () => {
  const ok = v.createCollection.parse({ title: " Goa trip ", organizerName: "Ria", upiId: " Ria@OKAxis " });
  assert.equal(ok.title, "Goa trip");
  assert.equal(ok.upiId, "ria@okaxis");
  assert.equal(ok.amountMinor, 0);
  assert.equal(ok.allowJoin, true);
  assert.ok(!v.createCollection.safeParse({ title: "", organizerName: "Ria" }).success);
  assert.ok(!v.createCollection.safeParse({ title: "x", organizerName: "Ria", upiId: "not a upi" }).success);
  assert.ok(!v.createCollection.safeParse({ title: "x", organizerName: "Ria", amountMinor: 10.5 }).success);
});

test("createKitty needs two members, a month and a positive amount", () => {
  const base = { name: "Office BC", organizerName: "Ria", contributionMinor: 500000, startMonth: "2026-12", members: ["A", "B"] };
  assert.ok(v.createKitty.safeParse(base).success);
  assert.ok(!v.createKitty.safeParse({ ...base, members: ["A"] }).success);
  assert.ok(!v.createKitty.safeParse({ ...base, startMonth: "Dec 2026" }).success);
  assert.ok(!v.createKitty.safeParse({ ...base, contributionMinor: 0 }).success);
});

test("updates require the owner token", () => {
  assert.ok(!v.updateCollection.safeParse({ closed: true }).success);
  assert.ok(!v.updateKitty.safeParse({ name: "x" }).success);
  assert.ok(v.ownerOnly.safeParse({ ownerToken: newOwnerToken() }).success);
});

test("serialize totals count only confirmed money", () => {
  const doc = new Collection({
    title: "Farewell gift",
    organizerName: "Ria",
    amountMinor: 50000,
    people: [
      { name: "A", status: "CONFIRMED" },
      { name: "B", status: "CONFIRMED", paidMinor: 70000 },
      { name: "C", status: "CLAIMED" },
      { name: "D" },
    ],
  });
  const out = collectionService.serialize(doc);
  assert.equal(out.totals.people, 4);
  assert.equal(out.totals.confirmed, 2);
  assert.equal(out.totals.claimed, 1);
  assert.equal(out.totals.collectedMinor, 120000);
  assert.equal(out.totals.expectedMinor, 200000);
  assert.equal(out.ownerTokenHash, undefined);
  assert.match(out.code, /^[0-9A-Za-z]{10}$/);
});

test("claim never downgrades a confirmed payment, and owner actions need the token", async (t) => {
  const token = newOwnerToken();
  const doc = new Collection({
    title: "Gift",
    organizerName: "Ria",
    ownerTokenHash: hashOwnerToken(token),
    people: [{ name: "A", status: "CONFIRMED" }, { name: "B" }],
  });
  doc.save = async () => doc;
  const query = { select: () => query, then: (resolve) => resolve(doc) };
  t.mock.method(Collection, "findOne", () => query);

  const [a, b] = doc.people.map((p) => String(p._id));
  let out = await collectionService.claim(doc.code, a);
  assert.equal(out.people[0].status, "CONFIRMED");
  out = await collectionService.claim(doc.code, b);
  assert.equal(out.people[1].status, "CLAIMED");

  await assert.rejects(collectionService.update(doc.code, { ownerToken: newOwnerToken(), closed: true }), /organiser/);
  out = await collectionService.update(doc.code, { ownerToken: token, setStatus: [{ personId: b, status: "CONFIRMED" }] });
  assert.equal(out.totals.confirmed, 2);
});

test("collection and kitty links are redacted in stats", () => {
  assert.equal(normalizePath("/c/AbC123xyz0"), "/c/:code");
  assert.equal(normalizePath("/k/AbC123xyz0"), "/k/:code");
});

const Kitty = require("../src/models/kitty");
const kittyService = require("../src/services/kittyService");

const mockFind = (t, Model, doc) => {
  doc.save = async () => doc;
  const query = { select: () => query, then: (resolve) => resolve(doc) };
  t.mock.method(Model, "findOne", () => query);
};

test("kitty: a member's claim shows as 'says paid' until the organiser ticks it", async (t) => {
  const token = newOwnerToken();
  const doc = new Kitty({
    name: "BC",
    organizerName: "Ria",
    ownerTokenHash: hashOwnerToken(token),
    contributionMinor: 100000,
    startMonth: "2026-12",
    members: [{ name: "A" }, { name: "B" }],
  });
  doc.payoutOrder = doc.members.map((m) => m._id);
  mockFind(t, Kitty, doc);
  const [a, b] = doc.members.map((m) => String(m._id));

  let out = await kittyService.claim(doc.code, { month: "2026-12", memberId: a });
  assert.deepEqual(out.schedule[0].claimedBy, [a]);
  out = await kittyService.claim(doc.code, { month: "2026-12", memberId: a });
  assert.equal(doc.claims.length, 1, "claiming twice keeps one claim");
  await assert.rejects(kittyService.claim(doc.code, { month: "2030-01", memberId: a }), /month/);

  out = await kittyService.update(doc.code, { ownerToken: token, payments: [{ month: "2026-12", memberId: a, paid: true, upiRef: "634512345678" }] });
  assert.deepEqual(out.schedule[0].paidBy, [a]);
  assert.deepEqual(out.schedule[0].claimedBy, []);
  assert.equal(out.payments, undefined, "payments (and their UPI refs) are not serialised");

  await assert.rejects(
    kittyService.update(doc.code, { ownerToken: token, payments: [{ month: "2027-01", memberId: b, paid: true, upiRef: "634512345678" }] }),
    /already marked for A/
  );
});

test("collection: one UPI reference confirms one person only", async (t) => {
  const token = newOwnerToken();
  const doc = new Collection({ title: "Gift", organizerName: "Ria", ownerTokenHash: hashOwnerToken(token), people: [{ name: "A" }, { name: "B" }] });
  mockFind(t, Collection, doc);
  const [a, b] = doc.people.map((p) => String(p._id));
  const out = await collectionService.update(doc.code, { ownerToken: token, setStatus: [{ personId: a, status: "CONFIRMED", upiRef: "634512345678" }] });
  assert.equal(out.people[0].status, "CONFIRMED");
  assert.equal(out.people[0].upiRef, undefined);
  await assert.rejects(
    collectionService.update(doc.code, { ownerToken: token, setStatus: [{ personId: b, status: "CONFIRMED", upiRef: "634512345678" }] }),
    /already marked for A/
  );
});

test("kitty validators: claim and SMS reference", () => {
  const id = "a".repeat(24);
  assert.ok(v.claimKitty.safeParse({ month: "2026-12", memberId: id }).success);
  assert.ok(!v.claimKitty.safeParse({ month: "Dec", memberId: id }).success);
  const base = { ownerToken: newOwnerToken(), payments: [{ month: "2026-12", memberId: id, paid: true }] };
  assert.ok(v.updateKitty.safeParse(base).success);
  assert.ok(v.updateKitty.safeParse({ ...base, payments: [{ ...base.payments[0], upiRef: "634512345678" }] }).success);
  assert.ok(!v.updateKitty.safeParse({ ...base, payments: [{ ...base.payments[0], upiRef: "12 34" }] }).success);
});
