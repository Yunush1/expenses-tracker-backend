const test = require("node:test");
const assert = require("node:assert/strict");

process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://localhost/test";

const { dueRecapMonth, recapLine } = require("../src/utils/monthlyRecap");

const IST = { timeZone: "Asia/Kolkata", graceDays: 5 };
// 12:00 IST is 06:30 UTC.
const at = (isoDate, utcTime = "06:30:00") => new Date(`${isoDate}T${utcTime}Z`);

test("recap: not before the grace window closes", () => {
  assert.equal(dueRecapMonth(at("2026-12-01"), IST), null);
  assert.equal(dueRecapMonth(at("2026-12-05"), IST), null);
});

test("recap: due for the previous month for three days after grace", () => {
  for (const day of ["06", "07", "08"]) {
    const month = dueRecapMonth(at(`2026-12-${day}`), IST);
    assert.deepEqual(month, { key: "2026-11", label: "November", from: "2026-11-01", to: "2026-11-30" });
  }
  assert.equal(dueRecapMonth(at("2026-12-09"), IST), null);
});

test("recap: only between 10:00 and 21:00 local", () => {
  assert.equal(dueRecapMonth(at("2026-12-06", "04:29:00"), IST), null); // 09:59 IST
  assert.ok(dueRecapMonth(at("2026-12-06", "04:30:00"), IST)); // 10:00 IST
  assert.ok(dueRecapMonth(at("2026-12-06", "15:29:00"), IST)); // 20:59 IST
  assert.equal(dueRecapMonth(at("2026-12-06", "15:30:00"), IST), null); // 21:00 IST
});

test("recap: the local date decides, not UTC", () => {
  // 2026-12-05 20:00 UTC is already 6 December, 01:30 in India: right day, wrong hour.
  assert.equal(dueRecapMonth(new Date("2026-12-05T20:00:00Z"), IST), null);
  // 2026-12-06 00:00 UTC is 05:30 IST on the 6th: still too early.
  assert.equal(dueRecapMonth(new Date("2026-12-06T00:00:00Z"), IST), null);
});

test("recap: January recaps December of the year before, February has its real length", () => {
  assert.deepEqual(dueRecapMonth(at("2027-01-06"), IST), {
    key: "2026-12",
    label: "December",
    from: "2026-12-01",
    to: "2026-12-31",
  });
  assert.equal(dueRecapMonth(at("2028-03-06"), IST).to, "2028-02-29");
  assert.equal(dueRecapMonth(at("2027-03-06"), IST).to, "2027-02-28");
});

test("recap: zero grace sends from the 1st", () => {
  assert.ok(dueRecapMonth(at("2026-12-01"), { ...IST, graceDays: 0 }));
});

test("recap line: owes, owed, settled", () => {
  const base = { monthLabel: "November", spentMinor: 1840000, expenseCount: 23, currency: "INR" };
  const owes = recapLine({ ...base, netMinor: -120000 });
  assert.match(owes, /^November: ₹18,400(\.00)? spent across 23 expenses\. You owe ₹1,200/);
  assert.match(recapLine({ ...base, netMinor: 50050 }), /You're owed ₹500\.50\.$/);
  assert.match(recapLine({ ...base, netMinor: 0 }), /You're all settled up\.$/);
  assert.match(recapLine({ ...base, expenseCount: 1, netMinor: 0 }), /across 1 expense\./);
});
