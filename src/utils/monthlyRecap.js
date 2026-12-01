/**
 * Pure rules for the month-end recap push (services/monthlyRecapService.js).
 *
 * Kept free of Mongo and Firebase so the two things that are easy to get wrong
 * — *when* a month's recap is due, and what the sentence says about money — are
 * tested on their own (tests/monthlyRecap.test.js).
 */
const { formatMinor } = require("./money");
const { localDateString, localMinutesSinceMidnight } = require("./localTime");

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** How many days after the grace window the recap may still go out. */
const SEND_DAYS = 3;
const SEND_START_HOUR = 10;
const SEND_END_HOUR = 21;

/**
 * Which month's recap is due right now, or null.
 *
 * Not on the 1st. The previous month stays open for `graceDays` so a forgotten
 * expense from the 30th can still be added (config.expensePeriod), and a recap
 * sent before that closes would quote a number that then changes. So the recap
 * waits for the books to close: from day `graceDays + 1`, for `SEND_DAYS` days,
 * between 10:00 and 21:00 in the app's period zone, never at night.
 */
const dueRecapMonth = (now, { timeZone, graceDays }) => {
  const localDate = localDateString(now, timeZone);
  const [year, month, day] = localDate.split("-").map(Number);
  const firstDay = graceDays + 1;
  if (day < firstDay || day >= firstDay + SEND_DAYS) return null;

  const minutes = localMinutesSinceMidnight(now, timeZone);
  if (minutes < SEND_START_HOUR * 60 || minutes >= SEND_END_HOUR * 60) return null;

  const prevYear = month === 1 ? year - 1 : year;
  const prevMonth = month === 1 ? 12 : month - 1;
  const lastDay = new Date(Date.UTC(prevYear, prevMonth, 0)).getUTCDate();
  const mm = String(prevMonth).padStart(2, "0");

  return {
    key: `${prevYear}-${mm}`,
    label: MONTH_NAMES[prevMonth - 1],
    // Same YYYY-MM-DD bounds the app's month view passes to computeBalances.
    from: `${prevYear}-${mm}-01`,
    to: `${prevYear}-${mm}-${String(lastDay).padStart(2, "0")}`,
  };
};

/**
 * The notification body for one member.
 *
 * Leads with the group's month, which is the news, then the one number that is
 * theirs. `netMinor` is all-time (docs/14-PERIODS.md §3): what they owe *now*,
 * not what November alone would say, because that is the number they can act on.
 * Positive means the group owes them.
 */
const recapLine = ({ monthLabel, spentMinor, expenseCount, netMinor, currency }) => {
  const spent = formatMinor(spentMinor, currency);
  const items = `${expenseCount} expense${expenseCount === 1 ? "" : "s"}`;
  const head = `${monthLabel}: ${spent} spent across ${items}.`;

  if (netMinor < 0) return `${head} You owe ${formatMinor(-netMinor, currency)} — settle up in one tap.`;
  if (netMinor > 0) return `${head} You're owed ${formatMinor(netMinor, currency)}.`;
  return `${head} You're all settled up.`;
};

module.exports = { dueRecapMonth, recapLine, SEND_DAYS, SEND_START_HOUR, SEND_END_HOUR, MONTH_NAMES };
