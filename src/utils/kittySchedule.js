/**
 * Month arithmetic for a kitty (models/kitty.js). Pure, so it is tested alone.
 */
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

const isMonth = (value) => typeof value === "string" && MONTH.test(value);

/** "2026-11" + 3 -> "2027-02". */
const addMonths = (month, n) => {
  const [, y, m] = MONTH.exec(month);
  const index = Number(y) * 12 + Number(m) - 1 + n;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
};

/**
 * One row per month of the cycle: whose turn it is and who has paid.
 * The cycle is as long as the payout order — everyone receives exactly once.
 */
const schedule = ({ startMonth, members = [], payoutOrder = [], payments = [], claims = [] }) => {
  const names = new Map(members.map((m) => [String(m._id), m.name]));
  const order = payoutOrder.map(String).filter((id) => names.has(id));
  const paid = new Set(payments.map((p) => `${p.month}:${String(p.memberId)}`));
  const claimed = new Set(claims.map((c) => `${c.month}:${String(c.memberId)}`));

  return order.map((recipientId, i) => {
    const month = addMonths(startMonth, i);
    const paidBy = members.filter((m) => paid.has(`${month}:${String(m._id)}`)).map((m) => String(m._id));
    const claimedBy = members
      .filter((m) => claimed.has(`${month}:${String(m._id)}`) && !paid.has(`${month}:${String(m._id)}`))
      .map((m) => String(m._id));
    return {
      month,
      recipientId,
      recipientName: names.get(recipientId),
      paidBy,
      paidCount: paidBy.length,
      /** Said "I've paid", not yet ticked by the organiser. */
      claimedBy,
      memberCount: members.length,
    };
  });
};

const endMonth = (startMonth, memberCount) => addMonths(startMonth, Math.max(0, memberCount - 1));

module.exports = { isMonth, addMonths, schedule, endMonth };
