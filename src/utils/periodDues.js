/**
 * Per-month dues for monthly groups — pure arithmetic, no I/O
 * (docs/29-BALANCE-CYCLES.md).
 *
 * ## What is derived, and why nothing here is stored
 *
 * A month's dues are not a table that a job writes when the month ends. They are
 * a function of two things that already exist:
 *
 *   • the month's expenses — every share is a debt from its participant to the
 *     expense's payer, in the month the expense is dated
 *   • settlements, each tagged (via `allocations`) with the months it pays down
 *
 * Deriving them keeps the rule this codebase has held since the start — balances
 * are derived, never stored (docs/05-ALGORITHMS.md §3) — and it disposes of most
 * of what a stored design has to get right: there is no month-end job to run
 * twice, no PAID flag to drift from the rows beneath it, and a late expense added
 * during the grace window simply changes last month's dues, which is true.
 *
 * ## Net within a month, never across months
 *
 * Older pairwise dues retain their original counterparties. From the
 * rollout period onward we simplify each month independently, after applying
 * recorded payments; expenses, payment history and member balances are unchanged.
 *
 * ## Invariants, asserted in tests/periodDues.test.js
 *
 *   • within any month, Σ over members of (owed to them − owed by them) = 0
 *   • across all months, each member's sum equals their all-time `netMinor`
 *   • OFFSET and CARRY_FORWARD pairs leave every all-time balance unchanged
 */

const { localParts } = require("./expensePeriod");
const { localDateString } = require("./localTime");
const { BALANCE_CYCLES } = require("../constants");
const { minimizeTransactions } = require("./settlementOptimizer");

// Fixed ledger cutover, not a rolling "current month": once a month is
// simplified, its debts must not reappear in their old form at rollover.
const MONTHLY_NETTING_FROM = "2026-12";

const PERIOD_KEY = /^\d{4}-(0[1-9]|1[0-2])$/;

const isPeriodKey = (value) => typeof value === "string" && PERIOD_KEY.test(value);

/** `2026-09` in the configured zone — the same boundary the edit lock uses. */
const periodKeyOf = (date, timeZone) => localParts(new Date(date), timeZone).monthKey;

/** `2026-09` → `{ start: "2026-09-01", end: "2026-09-30" }`, as calendar days. */
const periodBounds = (periodKey) => {
  const [year, month] = periodKey.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return { start: `${periodKey}-01`, end: `${periodKey}-${String(lastDay).padStart(2, "0")}` };
};

/* ------------------------------ Cycle rules ------------------------------ */

/** A group with no stored cycle predates cycles and has always run continuously. */
const cycleOf = (group) => group?.balanceCycle || BALANCE_CYCLES.CONTINUOUS;

const isMonthly = (group) => cycleOf(group) === BALANCE_CYCLES.MONTHLY;

/**
 * Does the month edit lock (utils/expensePeriod.js) apply to this group?
 *
 * Monthly groups: yes — and it is what makes a month's dues settle down once its
 * grace window has passed, without anything having to "close" it.
 *
 * Groups created before cycles: yes — they have always had it, and turning it
 * off on deploy would be a behaviour change nobody asked for.
 *
 * Continuous groups created as such: **no**. A trip from September to December is
 * one ledger, and refusing to correct a September dinner in November because the
 * calendar turned over is exactly what Continuous exists to avoid. Their gate is
 * the end date and closing instead.
 */
const usesMonthLock = (group) => !group?.balanceCycle || isMonthly(group);

/**
 * May this group go back to the pre-cycle behaviour — one running balance with
 * the month edit lock — even though it has expenses?
 *
 * Any group stored as CONTINUOUS may: the balance doesn't change, only the lock
 * on past months returns. It is the undo for a legacy group choosing Continuous.
 * A monthly group may not, unless it turned monthly with history
 * (`monthlyFrom`), which is the undo for that.
 */
const canRestoreMonthLock = (group) =>
  group?.balanceCycle === BALANCE_CYCLES.CONTINUOUS ||
  // A group that turned monthly *with history* can go back: its expenses were
  // never split into months, so the running balance is still the true picture.
  (group?.balanceCycle === BALANCE_CYCLES.MONTHLY && Boolean(group?.monthlyFrom));

/** A stored calendar date (UTC midnight) → `YYYY-MM-DD`. */
const dayString = (date) => (date ? new Date(date).toISOString().slice(0, 10) : null);

const addDays = (dayStr, days) =>
  new Date(Date.parse(`${dayStr}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * Is this continuous group closed — by hand, or by being past its end date plus
 * the grace period?
 *
 * Read on every write rather than trusting the sweep that sets `closedAt`, so a
 * group whose end date passed an hour before the sweep runs is already closed.
 * The grace is the same one the month lock gives: people add the last taxi the
 * morning after a trip ends, and refusing that is the one thing a close date must
 * not do.
 */
const isClosed = (group, now, { graceDays, timeZone }) => {
  if (cycleOf(group) !== BALANCE_CYCLES.CONTINUOUS) return false;
  if (group.closedAt) return true;
  if (!group.endDate) return false;
  return localDateString(now, timeZone) > addDays(dayString(group.endDate), graceDays);
};

/* ------------------------------- Dues maths ------------------------------ */

const pairKey = (a, b) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Every open due, in every month: `[{ periodKey, fromMemberId, toMemberId, amountMinor }]`,
 * each meaning "from owes to this much for that month". Oldest month first.
 *
 * @param {object}   input
 * @param {object[]} input.debts        `{ periodKey, fromMemberId, toMemberId, amountMinor }`
 *                                       — expense shares, already grouped by month
 *                                       (expenseRepository.pairDebtsByMonth)
 * @param {object[]} input.settlements  settlement rows as stored
 * @param {string}   input.timeZone     for settlements with no allocations
 */
const buildDues = ({ debts = [], settlements = [], timeZone, openingBefore = null, netFrom = null }) => {
  /** periodKey → (pairKey → signed amount; positive means the lower id owes the higher). */
  const periods = new Map();

  const add = (periodKey, debtor, creditor, amountMinor) => {
    const from = String(debtor);
    const to = String(creditor);
    if (!amountMinor || from === to) return;

    let pairs = periods.get(periodKey);
    if (!pairs) {
      pairs = new Map();
      periods.set(periodKey, pairs);
    }

    const key = pairKey(from, to);
    const sign = from < to ? 1 : -1;
    pairs.set(key, (pairs.get(key) || 0) + sign * amountMinor);
  };

  for (const debt of debts) add(debt.periodKey, debt.fromMemberId, debt.toMemberId, debt.amountMinor);

  for (const settlement of settlements) {
    const allocations =
      settlement.allocations && settlement.allocations.length > 0
        ? settlement.allocations
        : [
            {
              periodKey: periodKeyOf(settlement.settledAt || settlement.createdAt || new Date(), timeZone),
              amountMinor: settlement.amountMinor,
            },
          ];

    // A payment from → to is the mirror of a debt: it is what `to` now owes back.
    for (const allocation of allocations) {
      add(allocation.periodKey, settlement.toMemberId, settlement.fromMemberId, allocation.amountMinor);
    }
  }

  const dues = [];
  for (const [periodKey, pairs] of periods) {
    for (const [key, signed] of pairs) {
      if (signed === 0) continue;
      const [low, high] = key.split("|");
      dues.push(
        signed > 0
          ? { periodKey, fromMemberId: low, toMemberId: high, amountMinor: signed }
          : { periodKey, fromMemberId: high, toMemberId: low, amountMinor: -signed }
      );
    }
  }

  const sorted = (rows) =>
    rows.sort(
      (a, b) =>
        a.periodKey.localeCompare(b.periodKey) ||
        a.fromMemberId.localeCompare(b.fromMemberId) ||
        a.toMemberId.localeCompare(b.toMemberId)
    );

  const rows = openingBefore ? foldOpening(dues, openingBefore) : dues;
  if (!netFrom) return sorted(rows);
  const kept = [];
  const byMonth = new Map();
  for (const row of rows) {
    if (row.isOpening || row.periodKey < netFrom) {
      kept.push(row);
      continue;
    }
    if (!byMonth.has(row.periodKey)) byMonth.set(row.periodKey, []);
    byMonth.get(row.periodKey).push(row);
  }
  for (const [periodKey, month] of byMonth) {
    const balances = [...netsForPeriod(month, periodKey)].map(([memberId, netMinor]) => ({ memberId, netMinor }));
    for (const transfer of minimizeTransactions(balances)) kept.push({ periodKey, ...transfer });
  }
  return sorted(kept);
};

/** `2026-12` → `2026-11`. */
const previousPeriodKey = (periodKey) => {
  const [year, month] = periodKey.split("-").map(Number);
  return month === 1 ? `${year - 1}-12` : `${year}-${String(month - 1).padStart(2, "0")}`;
};

/**
 * A group that turned monthly after it already had history
 * (`group.monthlyFrom`): everything before that month becomes **one opening
 * due per person** instead of a line per pair per month.
 *
 * Splitting months that were never run as months would show people a dozen
 * back-and-forth dues ("Abhijeet owes Debabrat ₹3,648 for October", "Debabrat
 * owes Abhijeet ₹2,472 for September"…) for periods that were already half
 * settled against one running balance. What they actually owe at the switch is
 * that running balance, so that is what the opening carries: each member's net
 * over the old months, turned into the fewest transfers that settle it.
 *
 * The opening sits in the month just before `openingBefore`, so every rule
 * that reads "earlier months" — paying, requesting, carrying forward,
 * offsetting — treats it as last month's due. Rows are marked `isOpening` so the
 * screens can label it "Up to November" rather than "November". A payment later
 * allocated to that month lands back in the fold and reduces it.
 */
const foldOpening = (dues, openingBefore) => {
  const openingKey = previousPeriodKey(openingBefore);
  const nets = new Map();
  const kept = [];

  for (const due of dues) {
    if (due.periodKey >= openingBefore) {
      kept.push(due);
      continue;
    }
    nets.set(due.toMemberId, (nets.get(due.toMemberId) || 0) + due.amountMinor);
    nets.set(due.fromMemberId, (nets.get(due.fromMemberId) || 0) - due.amountMinor);
  }

  const balances = [...nets.entries()].map(([memberId, netMinor]) => ({ memberId, netMinor }));
  const opening = minimizeTransactions(balances).map((transfer) => ({
    periodKey: openingKey,
    fromMemberId: String(transfer.fromMemberId),
    toMemberId: String(transfer.toMemberId),
    amountMinor: transfer.amountMinor,
    isOpening: true,
  }));

  return [...opening, ...kept];
};

/** Member → net for one month (positive: owed to them). Every month sums to zero. */
const netsForPeriod = (dues, periodKey) => {
  const nets = new Map();
  for (const due of dues) {
    if (due.periodKey !== periodKey) continue;
    nets.set(due.toMemberId, (nets.get(due.toMemberId) || 0) + due.amountMinor);
    nets.set(due.fromMemberId, (nets.get(due.fromMemberId) || 0) - due.amountMinor);
  }
  return nets;
};

/** What `from` owes `to`, oldest month first, optionally only before a month. */
const owedBetween = (dues, fromMemberId, toMemberId, { before } = {}) =>
  dues.filter(
    (due) =>
      due.fromMemberId === String(fromMemberId) &&
      due.toMemberId === String(toMemberId) &&
      (!before || due.periodKey < before)
  );

const sumMinor = (rows) => rows.reduce((sum, row) => sum + row.amountMinor, 0);

/** Take up to `amountMinor` from `rows` in order. Returns the allocations and what is left. */
const takeInOrder = (rows, amountMinor) => {
  const allocations = [];
  let remaining = amountMinor;
  for (const row of rows) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, row.amountMinor);
    allocations.push({ periodKey: row.periodKey, amountMinor: take });
    remaining -= take;
  }
  return { allocations, remaining };
};

const pushInto = (allocations, periodKey, amountMinor) => {
  if (amountMinor <= 0) return allocations;
  const existing = allocations.find((entry) => entry.periodKey === periodKey);
  if (existing) existing.amountMinor += amountMinor;
  else allocations.push({ periodKey, amountMinor });
  return allocations;
};

/**
 * Which months a payment from → to pays down.
 *
 * Named month: all of it goes there — the person said which due they were paying
 * (PRD §14), and an overpayment then means that month is owed back, which is what
 * happened.
 *
 * No month: oldest first across every month `from` owes `to` in, the current one
 * last. Anything beyond what is owed lands in the current month, where it simply
 * makes `to` owe `from` — an overpayment is recorded as one, not refused.
 */
const allocatePayment = ({ dues, fromMemberId, toMemberId, amountMinor, currentPeriodKey, periodKey }) => {
  if (periodKey) return [{ periodKey, amountMinor }];

  const owed = owedBetween(dues, fromMemberId, toMemberId);
  const { allocations, remaining } = takeInOrder(owed, amountMinor);
  return pushInto(allocations, currentPeriodKey, remaining);
};

/**
 * Plan a CARRY_FORWARD: move up to `amountMinor` of what `from` owes `to` from
 * earlier months into the current one.
 *
 * Two rows result (see cycleService): from → to allocated to the source months,
 * which clears them; and to → from allocated to the current month, which makes
 * `from` owe the same amount there. Net cash zero, every all-time balance
 * unchanged.
 *
 * Clamped to what is actually owed — a merge request for ₹1,000 accepted after
 * ₹400 was paid moves ₹600, not ₹1,000.
 */
const planMerge = ({ dues, fromMemberId, toMemberId, amountMinor, currentPeriodKey }) => {
  const previous = owedBetween(dues, fromMemberId, toMemberId, { before: currentPeriodKey });
  const available = sumMinor(previous);
  const amount = Math.min(amountMinor ?? available, available);
  if (amount <= 0) return null;

  const { allocations } = takeInOrder(previous, amount);
  return {
    amountMinor: amount,
    /** from → to: clears the earlier months. */
    clearing: allocations,
    /** to → from: re-creates the debt in the current month. */
    carrying: [{ periodKey: currentPeriodKey, amountMinor: amount }],
  };
};

/**
 * Plan an OFFSET: cancel what `a` owes `b` against what `b` owes `a`.
 *
 * Within one month a pair cannot owe in both directions, so opposite debts only exist in
 * *different* months — "A3 owes A2 ₹1,000 for September, A2 owes A3 ₹100 for
 * October". The offset is min(the two totals), taken oldest first on each side.
 *
 * Two rows result: a → b allocated to a's months, b → a allocated to b's. Each
 * clears that much on its side; together they move no money.
 */
const planOffset = ({ dues, aMemberId, bMemberId, amountMinor }) => {
  const aOwes = owedBetween(dues, aMemberId, bMemberId);
  const bOwes = owedBetween(dues, bMemberId, aMemberId);
  const available = Math.min(sumMinor(aOwes), sumMinor(bOwes));
  const amount = Math.min(amountMinor ?? available, available);
  if (amount <= 0) return null;

  return {
    amountMinor: amount,
    aToB: takeInOrder(aOwes, amount).allocations,
    bToA: takeInOrder(bOwes, amount).allocations,
  };
};

/**
 * One member's dues, grouped by the person on the other side (PRD "settle by
 * person"): `[{ memberId, iOweMinor, owedToMeMinor, iOwe: [...], owedToMe: [...] }]`.
 *
 * Both directions are kept, never netted — netting is the OFFSET action, and
 * doing it silently here would be the automatic reduction PRD §13 forbids.
 */
const byCounterparty = (dues, memberId, { before } = {}) => {
  const me = String(memberId);
  const people = new Map();

  const entry = (other) => {
    if (!people.has(other)) {
      people.set(other, { memberId: other, iOweMinor: 0, owedToMeMinor: 0, iOwe: [], owedToMe: [] });
    }
    return people.get(other);
  };

  for (const due of dues) {
    if (before && due.periodKey >= before) continue;
    if (due.fromMemberId === me) {
      const person = entry(due.toMemberId);
      person.iOweMinor += due.amountMinor;
      person.iOwe.push({ periodKey: due.periodKey, amountMinor: due.amountMinor, isOpening: Boolean(due.isOpening) });
    } else if (due.toMemberId === me) {
      const person = entry(due.fromMemberId);
      person.owedToMeMinor += due.amountMinor;
      person.owedToMe.push({ periodKey: due.periodKey, amountMinor: due.amountMinor, isOpening: Boolean(due.isOpening) });
    }
  }

  return [...people.values()].sort(
    (a, b) => b.iOweMinor + b.owedToMeMinor - (a.iOweMinor + a.owedToMeMinor)
  );
};

module.exports = {
  MONTHLY_NETTING_FROM,
  isPeriodKey,
  periodKeyOf,
  periodBounds,
  cycleOf,
  isMonthly,
  usesMonthLock,
  canRestoreMonthLock,
  dayString,
  isClosed,
  buildDues,
  previousPeriodKey,
  netsForPeriod,
  owedBetween,
  sumMinor,
  allocatePayment,
  planMerge,
  planOffset,
  byCounterparty,
};
