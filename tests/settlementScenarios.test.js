process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");

const { BALANCE_CYCLES } = require("../src/constants");
const expenseRepository = require("../src/repositories/expenseRepository");
const memberRepository = require("../src/repositories/memberRepository");
const settlementRepository = require("../src/repositories/settlementRepository");
const settlementRoutes = require("../src/routes/settlementRoutes");
const { splitEqually } = require("../src/utils/splitCalculator");

const MEMBERS = ["U1", "U2", "U3"].map((name) => ({ _id: name, name }));
const GROUP_ID = "settlement-regression";
const AMOUNT_MINOR = 300_000; // ₹3,000 per expense
const PERIOD = "2026-12";
const BASE = "/groups/demo/settlements";

const unequalShares = [
  ["U1", ["U1", "U3"]],
  ["U2", ["U2", "U3"]],
  ["U3", ["U3", "U1"]],
];
const circularShares = [
  ["U1", ["U1", "U2"]],
  ["U2", ["U2", "U3"]],
  ["U3", ["U3", "U1"]],
];

/** Stub persistence only. The route, balance computation and settle-up code are real. */
async function getSuggestions(t, fixtures, balanceCycle) {
  const shares = new Map(MEMBERS.map(({ _id }) => [_id, 0]));
  const debts = [];

  for (const [paidBy, participants] of fixtures) {
    for (const { memberId, amountMinor } of splitEqually(AMOUNT_MINOR, participants)) {
      shares.set(memberId, shares.get(memberId) + amountMinor);
      if (memberId !== paidBy) {
        debts.push({ periodKey: PERIOD, fromMemberId: memberId, toMemberId: paidBy, amountMinor });
      }
    }
  }

  t.mock.method(memberRepository, "findByGroup", async () => MEMBERS);
  t.mock.method(expenseRepository, "aggregateTotals", async () => [
    {
      paid: fixtures.map(([payer]) => ({ _id: payer, total: AMOUNT_MINOR, count: 1 })),
      shared: [...shares].map(([_id, total]) => ({ _id, total })),
      overall: [{ totalSpentMinor: AMOUNT_MINOR * fixtures.length, count: fixtures.length }],
    },
  ]);
  t.mock.method(expenseRepository, "pairDebtsByMonth", async () => debts);
  t.mock.method(settlementRepository, "aggregateTotals", async () => []);
  t.mock.method(settlementRepository, "listAllByGroup", async () => []);

  const app = express();
  app.use(
    BASE,
    (req, res, next) => {
      req.group = { _id: GROUP_ID, currency: "INR", balanceCycle };
      req.member = MEMBERS[2];
      next();
    },
    settlementRoutes
  );

  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  const response = await fetch(`http://127.0.0.1:${server.address().port}${BASE}/suggestions`);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.success, true);
  return result.data;
}

const transfer = (fromMemberId, toMemberId) => ({
  fromMemberId,
  fromName: fromMemberId,
  toMemberId,
  toName: toMemberId,
  amountMinor: 150_000,
  amount: 1500,
});

test("continuous: equal amounts paid but unequal shares produce one ₹1,500 transfer", async (t) => {
  const result = await getSuggestions(t, unequalShares, BALANCE_CYCLES.CONTINUOUS);
  const expected = transfer("U3", "U2");
  assert.equal(result.transactionCount, 1);
  assert.equal(result.isSettled, false);
  assert.deepEqual(result.transfers, [expected]);
  assert.deepEqual(result.myTransfers, { toPay: [expected], toReceive: [] });
});

test("continuous: the circular split settles to zero transfers", async (t) => {
  const result = await getSuggestions(t, circularShares, BALANCE_CYCLES.CONTINUOUS);
  assert.equal(result.transactionCount, 0);
  assert.equal(result.isSettled, true);
  assert.deepEqual(result.transfers, []);
  assert.deepEqual(result.myTransfers, { toPay: [], toReceive: [] });
});

test("monthly: the circular split retains the three original pairwise dues", async (t) => {
  const result = await getSuggestions(t, circularShares, BALANCE_CYCLES.MONTHLY);
  assert.equal(result.transactionCount, 3);
  assert.equal(result.isSettled, false);
  assert.deepEqual(
    result.transfers.map(({ periods, ...item }) => item),
    [transfer("U1", "U3"), transfer("U2", "U1"), transfer("U3", "U2")]
  );
  for (const item of result.transfers) {
    assert.deepEqual(
      item.periods.map(({ periodKey, amountMinor }) => ({ periodKey, amountMinor })),
      [{ periodKey: PERIOD, amountMinor: 150_000 }]
    );
  }
});
