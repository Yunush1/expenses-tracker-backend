const mongoose = require("mongoose");
const { GROUP_STATUS, BALANCE_CYCLES, LIMITS, DEFAULT_CURRENCY } = require("../constants");
const { CREATION_SOURCES } = require("../utils/groupCreationSource");

const groupSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: LIMITS.GROUP_NAME_MAX,
    },
    description: {
      type: String,
      trim: true,
      maxlength: LIMITS.GROUP_DESC_MAX,
      default: "",
    },
    /** Public capability handle used in invite links — see docs/02-HLD.md §3. */
    inviteCode: {
      type: String,
      required: true,
      unique: true,
    },
    /**
     * Optional short code for joining without the link — typed in, or read aloud.
     *
     * Weaker than `inviteCode` by design (~37 bits against 96), so it is nullable,
     * revocable by the creator, and its lookup is the one route behind the strict
     * limiter. A group with no join code is reachable only by its link.
     */
    joinCode: {
      type: String,
      default: null,
      uppercase: true,
    },
    /**
     * The short code this group had when it was deleted.
     *
     * Deleting hands the live `joinCode` back so somebody can reuse `ROOM405`
     * immediately (see `groupService.deleteGroup`) — but the creator can restore a
     * deleted group, and a restore that silently dropped the code would be a
     * restore that did not restore it. Kept here, outside the unique index, so it
     * reserves nothing while it waits.
     *
     * Re-claimed on restore **only if still free**: releasing it means somebody
     * else may have taken it in the meantime, and their live group outranks a
     * deleted one's memory of it.
     */
    releasedJoinCode: {
      type: String,
      default: null,
      uppercase: true,
    },
    currency: {
      type: String,
      default: DEFAULT_CURRENCY,
      uppercase: true,
    },
    /** Optional fixed entry point for aggregate creation cohorts. Not a credential or visitor ID. */
    creationSource: { type: String, enum: [...CREATION_SOURCES, null], default: null },
    /** The device that created the group; grants creator-only privileges. */
    createdByDeviceId: {
      type: String,
      default: null,
    },
    /**
     * Denormalised for display only. Safe because it is maintained with atomic
     * $inc and no financial calculation ever reads it.
     */
    memberCount: {
      type: Number,
      default: 0,
      min: 0,
    },
    /**
     * Private: nobody joins until a member says yes (docs/13-JOIN-APPROVAL.md).
     *
     * Off by default, because the product's promise is a link you share and
     * everyone is in — a group that asks permission by default is a different,
     * slower product, and most groups are four friends who all know each other.
     *
     * Turning it on gates **both** ways in, the invite link included. That is the
     * point: a link forwarded into the wrong group chat is the exact situation
     * someone reaches for this switch to fix, and gating only the typed code
     * would leave the bigger hole open.
     *
     * `default: false` is written to every new group rather than left undefined,
     * so a query for public groups does not have to know about `$exists`. Groups
     * created before this field existed read as `undefined`, which is falsy —
     * they stay public, which is what they already were.
     */
    isPrivate: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: Object.values(GROUP_STATUS),
      default: GROUP_STATUS.ACTIVE,
    },
    /**
     * The last month (`YYYY-MM`) whose recap push was sent for this group.
     * Claimed before sending so a month is recapped at most once
     * (services/monthlyRecapService.js).
     */
    recapSentFor: {
      type: String,
      default: "",
    },
    lastActivityAt: {
      type: Date,
      default: Date.now,
    },
    /**
     * Monthly or continuous (docs/29-BALANCE-CYCLES.md).
     *
     * **No `default`, on purpose.** Mongoose applies defaults when it hydrates an
     * old document, so a default here would make every group created before this
     * field existed claim a cycle it never chose. Absent means "created before
     * cycles": it reads as CONTINUOUS (its balance is unchanged) and keeps the
     * month edit lock it always had — see utils/periodDues.js. New groups always
     * have it written explicitly by groupService.createGroup.
     */
    balanceCycle: {
      type: String,
      enum: Object.values(BALANCE_CYCLES),
    },
    /**
     * A continuous group's span, as calendar days — stored as UTC midnight of
     * that day and compared as `YYYY-MM-DD`, never as an instant, so "ends on
     * 5 October" means the whole of the 5th wherever the group is.
     *
     * `startDate` is a label, not a gate: flights booked a month before a trip
     * are part of the trip. `endDate` is a gate — nothing may be dated after it,
     * and the group closes itself a grace period later.
     */
    startDate: { type: Date, default: null },
    /**
     * A monthly group that switched over after it already had expenses: the
     * first month run as a month (`YYYY-MM`). Everything before it is folded into
     * one opening due per person (utils/periodDues.js `foldOpening`). Null for a
     * group that was monthly from its first expense.
     */
    monthlyFrom: { type: String, default: null },
    endDate: { type: Date, default: null },
    /**
     * Set when a continuous group is closed, by the creator or by passing its end
     * date. A closed group still reads, still accepts settlements — the whole
     * point of closing is that people then pay — and refuses new expenses.
     *
     * Separate from `status` rather than a fourth value of it, because ARCHIVED
     * refuses *every* write, settlements included, and the many `status ===
     * ACTIVE` checks across the codebase must keep meaning what they mean.
     */
    closedAt: { type: Date, default: null },
    closedByMemberId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Member",
      default: null,
    },
  },
  { timestamps: true }
);

groupSchema.index({ status: 1, lastActivityAt: -1 });
/** The auto-close sweep: open continuous groups whose end date has passed. */
groupSchema.index({ balanceCycle: 1, closedAt: 1, endDate: 1 });
// Partial, not sparse — same reasoning as the expense clientRequestId index: the
// field defaults to null, and a sparse unique index would reject every group after
// the first one created without a join code.
groupSchema.index(
  { joinCode: 1 },
  { unique: true, partialFilterExpression: { joinCode: { $type: "string" } } }
);

module.exports = mongoose.model("Group", groupSchema);
