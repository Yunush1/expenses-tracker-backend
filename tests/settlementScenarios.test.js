process.env.NODE_ENV = process.env.NODE_ENV || "test";
process.env.MONGO_URI = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/splitly-test";

const test = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");

const { BALANCE_CYCLES } = require("../src/constants");
const groupRepository = require("../src/repositories/groupRepository");
const activityService = require("../src/services/activityService");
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
async function setup(t, fixtures, balanceCycle, {
  periodKey = PERIOD, directDebts, members = MEMBERS,
} = {}) {
  const shares = new Map(members.map(({ _id }) => [_id, 0]));
  const debts = [];
  const payments = [];

  for (const [paidBy, participants] of fixtures) {
    for (const { memberId, amountMinor } of splitEqually(AMOUNT_MINOR, participants)) {
      shares.set(memberId, shares.get(memberId) + amountMinor);
      if (memberId !== paidBy) {
        debts.push({ periodKey, fromMemberId: memberId, toMemberId: paidBy, amountMinor });
      }
    }
  }

  t.mock.method(memberRepository, "findByGroup", async () => members);
  t.mock.method(expenseRepository, "aggregateTotals", async () => [
    {
      paid: fixtures.map(([payer]) => ({ _id: payer, total: AMOUNT_MINOR, count: 1 })),
      shared: [...shares].map(([_id, total]) => ({ _id, total })),
      overall: [{ totalSpentMinor: AMOUNT_MINOR * fixtures.length, count: fixtures.length }],
    },
  ]);
  t.mock.method(expenseRepository, "pairDebtsByMonth", async () => directDebts || debts);
  t.mock.method(settlementRepository, "aggregateTotals", async () => []);
  t.mock.method(settlementRepository, "listAllByGroup", async () => payments);
  t.mock.method(memberRepository, "findActiveByIds", async (_, ids) =>
    members.filter(({ _id }) => ids.includes(_id)));
  t.mock.method(settlementRepository, "create", async (row) => {
    const payment = { ...row, _id: `payment-${payments.length + 1}` };
    payments.push(payment);
    return payment;
  });
  t.mock.method(groupRepository, "touchActivity", async () => {});
  t.mock.method(activityService, "record", async () => {});

  const app = express();
  app.use(express.json());
  app.use(
    BASE,
    (req, res, next) => {
      req.group = { _id: GROUP_ID, currency: "INR", balanceCycle, status: "ACTIVE" };
      req.member = members[2];
      next();
    },
    settlementRoutes
  );

  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");

  const call = (path, options) => fetch(`http://127.0.0.1:${server.address().port}${BASE}${path}`, options);
  return {
    suggestions: async () => {
      const response = await call("/suggestions");
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.success, true);
      return result.data;
    },
    pay: async ({ fromMemberId, toMemberId, amount }) => {
      const response = await call("/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ fromMemberId, toMemberId, amount }),
      });
      assert.equal(response.status, 201, await response.clone().text());
      return (await response.json()).data.settlement;
    },
  };
}

async function getSuggestions(t, fixtures, cycle, options) {
  return (await setup(t, fixtures, cycle, options)).suggestions();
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

test("monthly: a pre-rollout circular split retains its original pairwise dues", async (t) => {
  const periodKey = "2026-11";
  const result = await getSuggestions(t, circularShares, BALANCE_CYCLES.MONTHLY, { periodKey });
  assert.equal(result.transactionCount, 3);
  assert.equal(result.isSettled, false);
  assert.deepEqual(
    result.transfers.map(({ periods, ...item }) => item),
    [transfer("U1", "U3"), transfer("U2", "U1"), transfer("U3", "U2")]
  );
  for (const item of result.transfers) {
    assert.deepEqual(
      item.periods.map(({ periodKey, amountMinor }) => ({ periodKey, amountMinor })),
      [{ periodKey, amountMinor: 150_000 }]
    );
  }
});

test("monthly: equal circular balances need no transfers from December onward", async (t) => {
  const result = await getSuggestions(t, circularShares, BALANCE_CYCLES.MONTHLY);
  assert.equal(result.isSettled, true);
  assert.deepEqual(result.transfers, []);
});

test("monthly: rerouted payments settle the month without crossing or reviving months", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2027-01-10T12:00:00Z") });
  const members = MEMBERS.map((m, i) => ({ ...m, _id: String(i + 1).padStart(24, "0") }));
  const [u1, u2, u3] = members.map((m) => m._id);
  const due = (periodKey, fromMemberId, toMemberId, amountMinor) =>
    ({ periodKey, fromMemberId, toMemberId, amountMinor });
  const legacy = due("2026-11", u2, u1, 50_000);
  const api = await setup(t, [], BALANCE_CYCLES.MONTHLY, {
    members,
    directDebts: [
      legacy,
      due(PERIOD, u1, u2, 400_000),
      due(PERIOD, u3, u2, 50_000),
      due(PERIOD, u3, u1, 50_000),
    ],
  });

  const rows = ({ transfers }) => transfers.map(({ fromMemberId, toMemberId, amountMinor, periods }) =>
    due(periods[0].periodKey, fromMemberId, toMemberId, amountMinor));
  const initial = await api.suggestions();
  assert.deepEqual(rows(initial), [
    due(PERIOD, u1, u2, 350_000), due(PERIOD, u3, u2, 100_000), legacy,
  ]);
  assert.equal(initial.transfers[0].periods[0].isCurrent, false);
  for (const payment of initial.transfers.slice(0, 2)) {
    const saved = await api.pay(payment);
    assert.deepEqual(saved.allocations, [{ periodKey: PERIOD, amountMinor: payment.amountMinor, amount: payment.amount }]);
  }
  const remaining = await api.suggestions();
  assert.deepEqual(rows(remaining), [legacy]);
  await api.pay(remaining.transfers[0]);
  assert.equal((await api.suggestions()).isSettled, true);
});
