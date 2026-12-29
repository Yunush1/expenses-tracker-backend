const SiteVisit = require("../models/siteVisit");
const Group = require("../models/group");
const Expense = require("../models/expense");
const Member = require("../models/member");
const User = require("../models/user");
const Settlement = require("../models/settlement");
const config = require("../config/env");
const { localDateString, startOfLocalDay } = require("../utils/localTime");
const { normalizePath, classifySource, dayRange, computeFunnel } = require("../utils/siteStats");
const { GROUP_STATUS, ACTIVITY_TYPES } = require("../constants");
const Activity = require("../models/activity");
const { CREATION_SOURCES, isCreationSource, summarizeCreationSources } = require("../utils/groupCreationSource");

/**
 * Site visits and product usage, for the operator's admin screen.
 *
 * Two halves with different sources:
 *
 *  - **Visits** come from the frontend's own beacon (`POST /api/stats/visit`)
 *    and are stored as daily counters (models/siteVisit.js). This is what
 *    answers "how many people came to the site", including the pre-rendered
 *    marketing and blog pages.
 *  - **Usage** is read from the collections the product already has: groups
 *    created, expenses added, people joining groups, accounts created,
 *    settlements recorded. Source cohorts use an optional coarse label on the
 *    normal group record and anonymous daily form-open counts.
 *
 * Google Analytics keeps running alongside. This exists so the numbers that
 * matter are one admin page away, not a GA4 report away, and so they include
 * visitors whose browsers block Google's tag.
 */

const TIME_ZONE = (process.env.STATS_TZ || config.expensePeriod?.timeZone || "Asia/Kolkata").trim();

/** Hostnames that count as "inside the site" when classifying a referrer. */
const SITE_HOSTS = (() => {
  const hosts = new Set(["splitly.shop", "localhost"]);
  for (const origin of config.clientUrls || []) {
    try {
      hosts.add(new URL(origin).hostname);
    } catch {
      /* not a URL; ignore */
    }
  }
  return [...hosts];
})();

const today = (now = new Date()) => localDateString(now, TIME_ZONE);

/**
 * Count one page view.
 *
 * Three upserted `$inc`s in one round trip: the day's total, the page, and (on
 * the first view of a visit only) where the visit came from. Unordered, so one
 * failing does not stop the others, and the caller never waits on it.
 */
const recordVisit = async ({ path, ref, firstToday, firstEver }, now = new Date()) => {
  const cleanPath = normalizePath(path);
  if (!cleanPath) return false;

  const day = today(now);
  const inc = {
    views: 1,
    visitors: firstToday ? 1 : 0,
    newVisitors: firstEver ? 1 : 0,
  };

  const ops = [
    { filter: { day, dim: "total", key: "all" }, inc },
    { filter: { day, dim: "path", key: cleanPath }, inc },
  ];

  // A source belongs to the arrival, not to every page clicked afterwards.
  if (firstToday) {
    const source = classifySource(ref, SITE_HOSTS);
    if (source) ops.push({ filter: { day, dim: "source", key: source }, inc });
  }

  await SiteVisit.bulkWrite(
    ops.map(({ filter, inc: $inc }) => ({
      updateOne: { filter, update: { $inc }, upsert: true },
    })),
    { ordered: false }
  );

  return true;
};

/** Aggregate one real dialog open into a bounded, fixed-key daily counter. */
const recordCreateOpen = async ({ source }, now = new Date()) => {
  if (!isCreationSource(source)) return false;
  await SiteVisit.updateOne(
    { day: today(now), dim: "create_open", key: source },
    { $inc: { views: 1 } },
    { upsert: true }
  );
  return true;
};

/** `{ "YYYY-MM-DD": count }` of documents created per local day since `since`. */
const countByDay = async (Model, since, extraMatch = {}) => {
  const rows = await Model.aggregate([
    { $match: { createdAt: { $gte: since }, ...extraMatch } },
    {
      $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: TIME_ZONE } },
        n: { $sum: 1 },
      },
    },
  ]);
  return Object.fromEntries(rows.map((row) => [row._id, row.n]));
};

/** Top keys of one visit dimension over the range, by views. */
const topKeys = async (dim, fromDay, limit) => {
  const rows = await SiteVisit.aggregate([
    { $match: { dim, day: { $gte: fromDay } } },
    {
      $group: {
        _id: "$key",
        views: { $sum: "$views" },
        visitors: { $sum: "$visitors" },
        newVisitors: { $sum: "$newVisitors" },
      },
    },
    { $sort: { views: -1, _id: 1 } },
    { $limit: limit },
  ]);
  return rows.map(({ _id, ...rest }) => ({ key: _id, ...rest }));
};

/**
 * Activation funnel for the groups created since `since` (utils/siteStats.js).
 *
 * Three grouped aggregations over the cohort's ids, each returning one small
 * row per group, so the cost scales with the number of new groups rather than
 * with the size of the expense collection. The week-2 check only needs
 * activity from 7 to 14 days after each group was made, so activity older than
 * `since + 7 days` is never read.
 */
const RETURN_TYPES = [ACTIVITY_TYPES.EXPENSE_ADDED, ACTIVITY_TYPES.SETTLEMENT_RECORDED];

const activationFunnel = async (since, now = new Date()) => {
  const groups = await Group.find(
    { createdAt: { $gte: since }, status: { $ne: GROUP_STATUS.DELETED } },
    { _id: 1, createdAt: 1, creationSource: 1 }
  ).lean();
  if (groups.length === 0) return { ...computeFunnel({ groups: [] }, now), creationSources: summarizeCreationSources() };

  const ids = groups.map((g) => g._id);
  const [members, expenses, activity] = await Promise.all([
    Member.aggregate([
      { $match: { groupId: { $in: ids }, isActive: { $ne: false } } },
      {
        $group: {
          _id: "$groupId",
          n: { $sum: 1 },
          // Count presence, not values, of a linked device on a non-creator.
          // A placeholder name alone is not evidence that someone joined.
          connected: { $sum: { $cond: [
            { $and: [
              { $ne: ["$isCreator", true] },
              { $or: [
                { $gt: [{ $size: { $ifNull: ["$deviceIds", []] } }, 0] },
                { $ne: [{ $ifNull: ["$deviceId", ""] }, ""] },
              ] },
            ] },
            1, 0,
          ] } },
        },
      },
    ]),
    Expense.aggregate([
      { $match: { groupId: { $in: ids }, isDeleted: { $ne: true } } },
      { $group: { _id: "$groupId", n: { $sum: 1 } } },
    ]),
    Activity.aggregate([
      {
        $match: {
          groupId: { $in: ids },
          type: { $in: RETURN_TYPES },
          createdAt: { $gte: new Date(since.getTime() + 7 * 86400000) },
        },
      },
      { $group: { _id: "$groupId", at: { $push: "$createdAt" } } },
    ]),
  ]);

  const byId = (rows, field) => Object.fromEntries(rows.map((row) => [String(row._id), row[field]]));

  const cohort = groups.map((g) => ({ id: String(g._id), createdAt: g.createdAt, creationSource: g.creationSource }));
  return {
    ...computeFunnel(
      {
        groups: cohort,
        membersByGroup: byId(members, "n"),
        expensesByGroup: byId(expenses, "n"),
        activityByGroup: byId(activity, "at"),
      },
      now
    ),
    creationSources: summarizeCreationSources(cohort, byId(members, "connected")),
  };
};

const sum = (rows, field) => rows.reduce((total, row) => total + (row[field] || 0), 0);

/**
 * Everything the admin "Visitors & usage" screen shows, for the last `days`
 * days including today.
 */
const overview = async ({ days = 30 } = {}, now = new Date()) => {
  const todayKey = today(now);
  const range = dayRange(todayKey, days);
  const fromDay = range[0];
  const since = startOfLocalDay(new Date(Date.parse(`${fromDay}T12:00:00Z`)), TIME_ZONE);

  const weekAgo = new Date(now.getTime() - 7 * 86400000);
  const monthAgo = new Date(now.getTime() - 30 * 86400000);
  const notDeletedGroup = { status: { $ne: GROUP_STATUS.DELETED } };

  const [
    visitDocs,
    topPages,
    sources,
    createOpens,
    groupsByDay,
    expensesByDay,
    membersByDay,
    signupsByDay,
    settlementsByDay,
    totalGroups,
    totalExpenses,
    totalMembers,
    totalUsers,
    activeGroups7,
    activeGroups30,
    funnel,
  ] = await Promise.all([
    SiteVisit.find({ dim: "total", key: "all", day: { $gte: fromDay } }).lean(),
    topKeys("path", fromDay, 20),
    topKeys("source", fromDay, 10),
    topKeys("create_open", fromDay, CREATION_SOURCES.length),
    countByDay(Group, since),
    countByDay(Expense, since, { isDeleted: { $ne: true } }),
    countByDay(Member, since),
    countByDay(User, since),
    countByDay(Settlement, since),
    Group.countDocuments(notDeletedGroup),
    Expense.countDocuments({ isDeleted: { $ne: true } }),
    Member.estimatedDocumentCount(),
    User.estimatedDocumentCount(),
    Group.countDocuments({ ...notDeletedGroup, lastActivityAt: { $gte: weekAgo } }),
    Group.countDocuments({ ...notDeletedGroup, lastActivityAt: { $gte: monthAgo } }),
    activationFunnel(since, now),
  ]);

  const visitsByDay = Object.fromEntries(visitDocs.map((doc) => [doc.day, doc]));

  const series = range.map((day) => ({
    day,
    views: visitsByDay[day]?.views || 0,
    visitors: visitsByDay[day]?.visitors || 0,
    newVisitors: visitsByDay[day]?.newVisitors || 0,
    groups: groupsByDay[day] || 0,
    expenses: expensesByDay[day] || 0,
    members: membersByDay[day] || 0,
    signups: signupsByDay[day] || 0,
    settlements: settlementsByDay[day] || 0,
  }));

  const pick = (rows) => ({
    views: sum(rows, "views"),
    visitors: sum(rows, "visitors"),
    newVisitors: sum(rows, "newVisitors"),
    groups: sum(rows, "groups"),
    expenses: sum(rows, "expenses"),
    members: sum(rows, "members"),
    signups: sum(rows, "signups"),
    settlements: sum(rows, "settlements"),
  });

  const { creationSources, ...activation } = funnel;
  const opensBySource = new Map(createOpens.filter((row) => isCreationSource(row.key)).map((row) => [row.key, row.views]));

  return {
    timeZone: TIME_ZONE,
    days,
    from: fromDay,
    to: todayKey,
    today: pick(series.slice(-1)),
    last7: pick(series.slice(-7)),
    range: pick(series),
    series,
    topPages,
    sources,
    allTime: {
      groups: totalGroups,
      expenses: totalExpenses,
      members: totalMembers,
      accounts: totalUsers,
    },
    activeGroups: { last7: activeGroups7, last30: activeGroups30 },
    // New visitors are not linked to groups, and must never be a funnel denominator.
    funnel: { newVisitors: sum(series, "newVisitors"), ...activation },
    creationConversion: {
      sources: creationSources.map((row) => ({ ...row, dialogOpens: opensBySource.get(row.source) || 0 })),
    },
  };
};

module.exports = { recordVisit, recordCreateOpen, overview, activationFunnel, TIME_ZONE };
