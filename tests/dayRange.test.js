const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const { dayRange } = require("../src/repositories/expenseRepository");

/*
 * The bug this guards: an expense dated 1 December in India is stored as local
 * midnight, 2026-11-30T18:30Z. A UTC "December" missed it, so the month screen
 * said nothing was spent while the activity feed showed it being added.
 */
describe("dayRange", () => {
  const IST = "Asia/Kolkata";
  const firstOfDecemberIst = new Date("2026-11-30T18:30:00.000Z");
  const lastMomentOfDecemberIst = new Date("2026-12-31T18:29:59.999Z");
  const firstOfJanuaryIst = new Date("2026-12-31T18:30:00.000Z");

  const inRange = (range, date) =>
    (!range.$gte || date >= range.$gte) && (!range.$lt || date < range.$lt);

  it("includes an expense dated the 1st at local midnight", () => {
    const range = dayRange({ from: "2026-12-01", to: "2026-12-31" }, IST);
    assert.equal(inRange(range, firstOfDecemberIst), true);
  });

  it("covers the whole last day and stops at the next local midnight", () => {
    const range = dayRange({ from: "2026-12-01", to: "2026-12-31" }, IST);
    assert.equal(inRange(range, lastMomentOfDecemberIst), true);
    assert.equal(inRange(range, firstOfJanuaryIst), false);
    assert.equal(inRange(range, new Date("2026-11-30T18:29:59.999Z")), false);
  });

  it("reads a timestamp bound as the local day it falls on", () => {
    // 1 Dec, 09:00 IST sent as an ISO timestamp by a date picker.
    const range = dayRange({ from: "2026-12-01T03:30:00.000Z" }, IST);
    assert.equal(range.$gte.toISOString(), "2026-11-30T18:30:00.000Z");
  });

  it("keeps a bare date as that day west of UTC too", () => {
    const range = dayRange({ from: "2026-12-01", to: "2026-12-01" }, "America/New_York");
    assert.equal(range.$gte.toISOString(), "2026-12-01T05:00:00.000Z");
    assert.equal(range.$lt.toISOString(), "2026-12-02T05:00:00.000Z");
  });

  it("is null without bounds and ignores garbage", () => {
    assert.equal(dayRange({}, IST), null);
    assert.equal(dayRange({ from: "not a date" }, IST), null);
  });
});
