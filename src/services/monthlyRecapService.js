const Group = require("../models/group");
const balanceService = require("./balanceService");
const memberRepository = require("../repositories/memberRepository");
const pushTokenRepository = require("../repositories/pushTokenRepository");
const { getMessaging, isPushEnabled } = require("../config/firebase");
const config = require("../config/env");
const { GROUP_STATUS } = require("../constants");
const logger = require("../utils/logger");
const { dueRecapMonth, recapLine } = require("../utils/monthlyRecap");

/**
 * The month-end recap: one push per member, once a month, per group.
 *
 *   "Flat 302 · November
 *    November: ₹18,400 spent across 23 expenses. You owe ₹1,200 — settle up in one tap."
 *
 * ## Why this is worth a notification
 *
 * docs/16-TODO.md §3 puts it first for retention: the push, periods and
 * categories already exist, and a recap is the one message people want rather
 * than tolerate. It also lands on the day money moves — the "you owe" line
 * links straight to settle-up.
 *
 * ## Rules
 *
 *  - Only ACTIVE groups with expenses dated in that month. A quiet month gets no
 *    message; "you spent ₹0" is not news.
 *  - Exactly once per group per month: the group row is claimed
 *    (`recapSentFor`) *before* anything is sent, with a conditional update, so
 *    overlapping ticks or a restart cannot double-send. A crash after the claim
 *    loses that group's recap for the month, which is the right way to fail for
 *    a nice-to-have message.
 *  - Sent after the month's grace window closes (utils/monthlyRecap.js), so the
 *    numbers are final.
 *  - `MONTHLY_RECAP_ENABLED=false` turns it off without a deploy.
 */

/** Groups handled per tick; the 15-minute tick over three days drains any backlog. */
const BATCH = 200;
const DEAD_TOKEN_CODES = new Set([
  "messaging/registration-token-not-registered",
  "messaging/invalid-registration-token",
  "messaging/invalid-argument",
]);

const isEnabled = () =>
  (process.env.MONTHLY_RECAP_ENABLED || "true").trim().toLowerCase() !== "false";

const sendToMember = async ({ messaging, group, month, member, body, owes }) => {
  const deviceIds = [...new Set([...(member.deviceIds || []), member.deviceId].filter(Boolean))];
  if (deviceIds.length === 0) return { sent: 0, dead: [] };

  const rows = await pushTokenRepository.findByDeviceIds(deviceIds);
  const tokens = rows.map((row) => row.token).filter(Boolean);
  if (tokens.length === 0) return { sent: 0, dead: [] };

  const response = await messaging.sendEachForMulticast({
    tokens,
    data: {
      title: `${group.name} · ${month.label}`,
      body,
      type: "MONTHLY_RECAP",
      groupName: group.name,
      inviteCode: group.inviteCode || "",
      // Someone who owes lands on settle-up, where the UPI button is.
      url: `${config.appBaseUrl}/g/${group.inviteCode}${owes ? "?tab=settle" : ""}`,
      tag: `${group.inviteCode}:MONTHLY_RECAP:${month.key}`,
      activityId: "",
    },
    webpush: { headers: { TTL: String(3 * 86400), Urgency: "low" } },
  });

  const dead = [];
  response.responses.forEach((result, index) => {
    if (!result.success && DEAD_TOKEN_CODES.has(result.error?.code)) dead.push(tokens[index]);
  });
  return { sent: response.successCount, dead };
};

const recapGroup = async ({ messaging, group, month }) => {
  const result = await balanceService.computeBalances(group._id, { from: month.from, to: month.to });
  const spentMinor = result.balances.reduce((sum, b) => sum + (b.periodPaidMinor || 0), 0);
  const expenseCount = result.balances.reduce((sum, b) => sum + (b.periodPaidCount || 0), 0);
  if (spentMinor <= 0 || expenseCount === 0) return { sent: 0, dead: [], skipped: true };

  const netById = new Map(result.balances.map((b) => [b.memberId, b.netMinor]));
  const members = await memberRepository.findByGroup(group._id);

  let sent = 0;
  const dead = [];
  for (const member of members) {
    const netMinor = netById.get(String(member._id)) || 0;
    const body = recapLine({
      monthLabel: month.label,
      spentMinor,
      expenseCount,
      netMinor,
      currency: group.currency || undefined,
    });
    // eslint-disable-next-line no-await-in-loop -- one small multicast per member
    const outcome = await sendToMember({ messaging, group, month, member, body, owes: netMinor < 0 });
    sent += outcome.sent;
    dead.push(...outcome.dead);
  }
  return { sent, dead, skipped: false };
};

/** One pass; safe to call on every tick. */
const run = async (now = new Date()) => {
  if (!isEnabled() || !isPushEnabled()) return { skipped: true };

  const month = dueRecapMonth(now, {
    timeZone: config.expensePeriod.timeZone,
    graceDays: config.expensePeriod.graceDays,
  });
  if (!month) return { skipped: "not in the send window" };

  // Groups touched since the month began; anything quieter cannot have expenses in it.
  const since = new Date(`${month.from}T00:00:00Z`);
  const candidates = await Group.find({
    status: GROUP_STATUS.ACTIVE,
    lastActivityAt: { $gte: since },
    recapSentFor: { $ne: month.key },
  })
    .select("_id")
    .limit(BATCH)
    .lean();

  if (candidates.length === 0) return { month: month.key, groups: 0, sent: 0 };

  const messaging = getMessaging();
  let groups = 0;
  let sent = 0;
  let quiet = 0;
  const dead = [];

  for (const { _id } of candidates) {
    // eslint-disable-next-line no-await-in-loop -- claim then send, one group at a time
    const group = await Group.findOneAndUpdate(
      { _id, recapSentFor: { $ne: month.key } },
      { $set: { recapSentFor: month.key } },
      { new: true }
    )
      .select("_id name inviteCode currency")
      .lean();
    if (!group) continue;

    try {
      // eslint-disable-next-line no-await-in-loop
      const outcome = await recapGroup({ messaging, group, month });
      if (outcome.skipped) quiet += 1;
      else groups += 1;
      sent += outcome.sent;
      dead.push(...outcome.dead);
    } catch (err) {
      logger.warn(`[recap] Group ${_id} failed: ${err.message}`);
    }
  }

  if (dead.length > 0) await pushTokenRepository.removeByTokens(dead);

  const summary = { month: month.key, groups, quiet, sent, pruned: dead.length };
  if (groups > 0) logger.info(`[recap] ${JSON.stringify(summary)}`);
  return summary;
};

module.exports = { run, isEnabled, BATCH };
