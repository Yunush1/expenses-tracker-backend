const config = require("../config/env");
const { withTransaction } = require("../config/db");
const groupRepository = require("../repositories/groupRepository");
const memberRepository = require("../repositories/memberRepository");
const activityService = require("./activityService");
const balanceService = require("./balanceService");
const entitlementService = require("./entitlementService");
const cycleService = require("./cycleService");
const expenseRepository = require("../repositories/expenseRepository");
const { cycleOf, canRestoreMonthLock, periodKeyOf } = require("../utils/periodDues");
const { localDateString } = require("../utils/localTime");
const { generateInviteCode } = require("../utils/inviteCode");
const { generateJoinCode, normalizeJoinCode, isValidJoinCode } = require("../utils/joinCode");
const { isCreationSource } = require("../utils/groupCreationSource");
const {
  toGroupDTO,
  toEntitlementDTO,
  toMemberDTO,
  toPublicMemberDTO,
  toBalanceDTO,
} = require("../serializers");
const {
  ACTIVITY_TYPES,
  GROUP_STATUS,
  BALANCE_CYCLES,
  DEFAULT_CURRENCY,
  ERROR_CODES,
  LIMITS,
} = require("../constants");
const { ApiError, ConflictError, BadRequestError, NotFoundError } = require("../errors");
const logger = require("../utils/logger");

const buildInviteUrl = (inviteCode) => `${config.appBaseUrl}/join/${inviteCode}`;

/** Retries on the astronomically unlikely 96-bit collision rather than 500ing. */
const allocateInviteCode = async (attempts = 3) => {
  for (let i = 0; i < attempts; i += 1) {
    const code = generateInviteCode();
    // eslint-disable-next-line no-await-in-loop -- sequential by nature; runs once in practice
    if (!(await groupRepository.existsByInviteCode(code))) return code;
    logger.warn("[groupService] Invite code collision, retrying");
  }
  throw new ApiError("Could not allocate an invite code", 500, ERROR_CODES.INTERNAL_ERROR);
};

/**
 * Resolves the join code a group should be created with.
 *
 * `null` means the caller explicitly wants none — link only. A supplied code is
 * validated and checked for collisions; anything else gets a generated one, which
 * is the default because a group nobody can type their way into is the very thing
 * this was added to fix.
 */
const resolveJoinCode = async (requested, { allowNull = true } = {}) => {
  if (requested === null && allowNull) return null;

  if (requested !== undefined && requested !== null && String(requested).trim() !== "") {
    const normalized = normalizeJoinCode(requested);

    if (!isValidJoinCode(normalized)) {
      throw new BadRequestError(
        `A code needs ${LIMITS.JOIN_CODE_MIN}–${LIMITS.JOIN_CODE_MAX} letters or numbers. ` +
          "Spaces and dashes are fine — they are ignored.",
        ERROR_CODES.INVALID_JOIN_CODE
      );
    }

    if (await groupRepository.existsByJoinCode(normalized)) {
      throw new ConflictError(
        `The code ${normalized} is already taken. Try another.`,
        ERROR_CODES.JOIN_CODE_TAKEN
      );
    }

    return normalized;
  }

  return allocateJoinCode();
};

/** Same retry-on-collision shape as the invite code, but far likelier to collide. */
const allocateJoinCode = async (attempts = 5) => {
  for (let i = 0; i < attempts; i += 1) {
    const code = generateJoinCode();
    // eslint-disable-next-line no-await-in-loop -- sequential by nature
    if (!(await groupRepository.existsByJoinCode(code))) return code;
    logger.warn("[groupService] Join code collision, retrying");
  }
  throw new ApiError("Could not allocate a join code", 500, ERROR_CODES.INTERNAL_ERROR);
};

/**
 * Short code → the group's *name*, and nothing else.
 *
 * ## This used to return the invite code, and that was the bug
 *
 * The short code is 8 characters from a 25-letter alphabet — about 37 bits, typed
 * by hand, sometimes read aloud across a table. The strict rate limiter on this
 * route slows enumeration; it does not prevent it. So returning the invite code
 * here meant a guessed code was **full access**: every expense, every name, every
 * balance, no further step.
 *
 * Now it returns only enough to show "Is this the group you meant?" and the caller
 * has to ask a member to be let in (docs/13-JOIN-APPROVAL.md). Guessing a code now
 * buys the chance to appear in somebody's notification tray and be declined.
 *
 * A wrong code and a deleted group are still reported identically: neither should
 * confirm that some other group exists.
 */
const lookupByJoinCode = async (code, deviceId) => {
  const normalized = normalizeJoinCode(code);

  if (!isValidJoinCode(normalized)) {
    throw new NotFoundError("No group found with that code", ERROR_CODES.GROUP_NOT_FOUND);
  }

  const group = await groupRepository.findByJoinCode(normalized);

  if (!group || group.status !== GROUP_STATUS.ACTIVE) {
    throw new NotFoundError("No group found with that code", ERROR_CODES.GROUP_NOT_FOUND);
  }

  /**
   * Already a member on this browser — approval would be theatre. Requires the
   * device to already be in the group, which a guesser's is not.
   */
  if (deviceId) {
    const existing = await memberRepository.findByDevice(group._id, deviceId);
    if (existing) {
      return { groupName: group.name, memberCount: group.memberCount, inviteCode: group.inviteCode };
    }
  }

  /**
   * A public group behaves as it always has: the code resolves to the link and
   * the normal join screen takes over.
   *
   * Stated plainly, because it is the residual risk the privacy switch exists to
   * manage: for a public group, a guessed short code still reaches the group. The
   * code is ~37 bits behind the strictest limiter in the API, which makes that
   * expensive rather than impossible. A group that wants the guarantee rather
   * than the odds turns on `isPrivate`, and then nothing — not the code, not the
   * link — admits anyone without a member agreeing.
   */
  if (!group.isPrivate) {
    return { groupName: group.name, memberCount: group.memberCount, inviteCode: group.inviteCode };
  }

  return {
    groupName: group.name,
    memberCount: group.memberCount,
    /** Tells the client to collect a name and ask, rather than navigate. */
    requiresApproval: true,
  };
};

const createGroup = async ({
  name,
  description,
  creatorName,
  initialMemberNames = [],
  deviceId,
  creationSource,
  currency,
  joinCode,
  balanceCycle,
  startDate,
  endDate,
}) => {
  const inviteCode = await allocateInviteCode();
  const resolvedJoinCode = await resolveJoinCode(joinCode);

  /**
   * Always written explicitly — the model has no default on purpose, so that a
   * missing value keeps meaning "created before cycles" (models/group.js).
   * Monthly unless the client asked for continuous (PRD §5.1).
   */
  const cycle = balanceCycle || BALANCE_CYCLES.MONTHLY;
  const continuous = cycle === BALANCE_CYCLES.CONTINUOUS;
  const today = new Date(`${localDateString(new Date(), config.expensePeriod.timeZone)}T00:00:00Z`);

  const result = await withTransaction(async (session) => {
    const group = await groupRepository.create(
      {
        name,
        description: description || "",
        inviteCode,
        joinCode: resolvedJoinCode,
        currency: currency || DEFAULT_CURRENCY,
        createdByDeviceId: deviceId || null,
        creationSource: isCreationSource(creationSource) ? creationSource : null,
        memberCount: 1 + initialMemberNames.length,
        status: GROUP_STATUS.ACTIVE,
        lastActivityAt: new Date(),
        balanceCycle: cycle,
        startDate: continuous ? startDate || today : null,
        endDate: continuous ? endDate || null : null,
      },
      session
    );

    try {
      const member = await memberRepository.create(
        {
          groupId: group._id,
          name: creatorName,
          deviceIds: deviceId ? [deviceId] : [],
          isCreator: true,
          isActive: true,
        },
        session
      );

      // These are unclaimed participants, just like names added in MembersPanel.
      // Keep writes sequential: parallel operations inside Mongo transactions are unsupported.
      const initialMembers = [];
      for (const name of initialMemberNames) {
        initialMembers.push(await memberRepository.create({
          groupId: group._id, name, deviceIds: [], isCreator: false, isActive: true,
        }, session));
      }
      return { group, member, initialMembers };
    } catch (err) {
      // A standalone Mongo server has no transaction. Remove any partial members
      // before removing the unpublished group, including the creator's record.
      if (!session) {
        await memberRepository.deleteByGroup(group._id).catch((cleanupErr) =>
          logger.error(`[groupService] Member cleanup failed for group ${group._id}: ${cleanupErr.message}`));
        await groupRepository.deleteHard(group._id).catch((cleanupErr) =>
          logger.error(`[groupService] Group cleanup failed for ${group._id}: ${cleanupErr.message}`));
      }
      throw err;
    }
  });

  const { group, member, initialMembers } = result;

  await activityService.record({
    groupId: group._id,
    type: ACTIVITY_TYPES.GROUP_CREATED,
    actor: member,
    message: `${member.name} created "${group.name}"`,
    metadata: { groupName: group.name },
  });

  await activityService.record({
    groupId: group._id,
    type: ACTIVITY_TYPES.MEMBER_JOINED,
    actor: member,
    message: `${member.name} joined the group`,
    metadata: { memberId: String(member._id) },
  });

  for (const initialMember of initialMembers) {
    await activityService.record({
      groupId: group._id,
      type: ACTIVITY_TYPES.MEMBER_ADDED,
      actor: member,
      message: `${member.name} added ${initialMember.name}`,
      metadata: { memberId: String(initialMember._id), memberName: initialMember.name },
    });
  }

  /**
   * The id, never the invite code.
   *
   * The code is a capability: possession of it *is* member-level access to this
   * group (docs/02-HLD.md §3.4). Writing it here would put a working credential
   * for every group ever created into a log file — one that gets tailed on a
   * shared box, shipped to an aggregator, and kept far longer than any group is
   * interesting for. The `_id` identifies the row for anyone debugging and grants
   * nothing on its own, which is the whole difference.
   */
  logger.info(`[groupService] Created group ${group._id}`);

  return {
    group: toGroupDTO(group),
    member: toMemberDTO(member, member._id),
    inviteUrl: buildInviteUrl(group.inviteCode),
  };
};

/**
 * The pre-join screen: enough to recognise the group and pick your identity,
 * deliberately without any financial data.
 */
const getPreview = async (group, currentMember) => {
  const members = await memberRepository.findByGroup(group._id);

  return {
    group: {
      name: group.name,
      description: group.description || "",
      memberCount: group.memberCount,
      status: group.status,
      currency: group.currency,
    },
    members: members.map(toPublicMemberDTO),
    isMember: Boolean(currentMember),
    currentMember: currentMember ? toMemberDTO(currentMember, currentMember._id) : null,
    inviteUrl: buildInviteUrl(group.inviteCode),
  };
};

/** One call for the whole dashboard header, so first paint needs one round trip. */
const getSummary = async (group, currentMember) => {
  const currentMemberId = currentMember?._id ?? null;

  // Same order as the array below — cycle third, entitlement fourth.
  const [members, balanceResult, cycle, entitlement] = await Promise.all([
    memberRepository.findByGroup(group._id),
    balanceService.computeBalances(group._id),
    /**
     * Monthly or continuous, and for a monthly group the viewer's current-month
     * position and previous dues (docs/29-BALANCE-CYCLES.md) — the two numbers
     * the PRD's dashboard keeps apart.
     */
    cycleService.summaryFor(group, currentMember),
    /**
     * The plan rides along here rather than on an endpoint of its own
     * (docs/22-MONETIZATION.md §6). It is read by every screen that could show a
     * locked feature, and a second round trip for a boolean is a second thing to
     * be stale — the version where the header says "Pro" and the button beside it
     * says "upgrade".
     */
    entitlementService.forGroup(group._id),
  ]);

  const myBalance = balanceService.getMemberBalance(balanceResult, currentMemberId);

  return {
    group: toGroupDTO(group),
    entitlement: toEntitlementDTO(entitlement),
    members: members.map((member) => toMemberDTO(member, currentMemberId)),
    totals: balanceResult.totals,
    currentMember: currentMember ? toMemberDTO(currentMember, currentMemberId) : null,
    myBalance: myBalance ? toBalanceDTO(myBalance, currentMemberId, group.currency) : null,
    isMember: Boolean(currentMember),
    /**
     * In a monthly group, settled means no open dues in any month. The all-time
     * figure can be zero while two people each owe the other for different
     * months — and those are two dues, not none.
     */
    isSettled: cycle.hasOpenDues === null ? balanceResult.isSettled : !cycle.hasOpenDues,
    cycle,
    inviteUrl: buildInviteUrl(group.inviteCode),
  };
};

/**
 * Cycle and date changes, folded into `updateGroup`'s patch.
 *
 * ## The cycle is fixed once money is in the group
 *
 * Turning a group with history into a monthly one would have to say which month
 * every past payment paid for, and nothing recorded that — so the dues it
 * produced would show debts people have already paid (docs/29 §9). Switching
 * the other way would silently merge months people had treated as separate.
 * Both are allowed only while there is nothing to reinterpret.
 *
 * The one exception is a group created before cycles choosing CONTINUOUS
 * explicitly: its balance already is continuous, so only the month edit lock
 * changes, and that is the creator's call to make.
 */
const applyCycleChanges = async (group, { balanceCycle, startDate, endDate, restoreMonthLock }, update) => {
  if (restoreMonthLock) {
    if (balanceCycle !== undefined || startDate !== undefined || endDate !== undefined) {
      throw new BadRequestError(
        "Switching back to the month lock can't be combined with a cycle or date change.",
        ERROR_CODES.VALIDATION_ERROR
      );
    }
    if (!canRestoreMonthLock(group)) {
      throw new BadRequestError(
        "Only a continuous split, or one that turned monthly after it had expenses, can switch back to the month lock.",
        ERROR_CODES.NOT_CONTINUOUS
      );
    }
    /*
     * Back to how groups ran before cycles: one running balance, past months
     * locked. Safe with any history, for the same reason the move the other way
     * is — the balance is the same continuous balance either way; only the edit
     * lock comes back. Dates and any close go with it: they belong to Continuous.
     */
    update.balanceCycle = null;
    update.monthlyFrom = null;
    update.startDate = null;
    update.endDate = null;
    update.closedAt = null;
    update.closedByMemberId = null;
    return;
  }

  const currentCycle = cycleOf(group);
  const nextCycle = balanceCycle || currentCycle;

  if (balanceCycle && balanceCycle !== group.balanceCycle) {
    const legacyToContinuous = !group.balanceCycle && balanceCycle === BALANCE_CYCLES.CONTINUOUS;
    /*
     * Turning monthly is allowed with history: it starts *this* month, and
     * everything before becomes one opening due per person — what the running
     * balance already says people owe (utils/periodDues.js `foldOpening`). Going
     * the other way with history stays locked: monthly dues, requests and
     * carry-forwards would have nothing to mean in a running balance.
     */
    const toMonthly = balanceCycle === BALANCE_CYCLES.MONTHLY;
    const hasHistory = await expenseRepository.existsInGroup(group._id);
    if (!legacyToContinuous && !toMonthly && hasHistory) {
      throw new ConflictError(
        "The balance cycle can only be changed before the first expense is added.",
        ERROR_CODES.CYCLE_LOCKED
      );
    }
    update.balanceCycle = balanceCycle;
    if (toMonthly) {
      update.monthlyFrom = hasHistory
        ? periodKeyOf(new Date(), config.expensePeriod.timeZone)
        : null;
      update.startDate = null;
      update.endDate = null;
      update.closedAt = null;
      update.closedByMemberId = null;
    } else if (!group.startDate) {
      // The day the group began, not today: a legacy group's history predates this.
      const began = localDateString(new Date(group.createdAt || Date.now()), config.expensePeriod.timeZone);
      update.startDate = new Date(`${began}T00:00:00Z`);
    }
  }

  if (startDate !== undefined || endDate !== undefined) {
    if (nextCycle !== BALANCE_CYCLES.CONTINUOUS) {
      throw new BadRequestError(
        "Start and end dates are for continuous groups — a monthly group follows the calendar.",
        ERROR_CODES.NOT_CONTINUOUS
      );
    }
    if (startDate !== undefined) update.startDate = startDate;
    if (endDate !== undefined) update.endDate = endDate;

    const start = update.startDate !== undefined ? update.startDate : group.startDate;
    const end = update.endDate !== undefined ? update.endDate : group.endDate;
    if (start && end && end < start) {
      throw new BadRequestError("The end date is before the start date", ERROR_CODES.VALIDATION_ERROR);
    }
  }
};

const updateGroup = async ({
  group,
  actor,
  name,
  description,
  joinCode,
  isPrivate,
  balanceCycle,
  startDate,
  endDate,
  restoreMonthLock,
}) => {
  const update = {};
  if (name !== undefined) update.name = name;
  if (description !== undefined) update.description = description;

  await applyCycleChanges(group, { balanceCycle, startDate, endDate, restoreMonthLock }, update);
  const cycleChanged = update.balanceCycle !== undefined;
  const monthLockRestored = cycleChanged && update.balanceCycle === null;

  /**
   * Turning approval on or off.
   *
   * It changes only who may join *next*. Existing members are untouched — locking
   * a door does not evict the people already inside, and a switch that removed
   * members would be a far more dangerous control than it looks.
   */
  let privacyChange = null;
  if (isPrivate !== undefined && Boolean(isPrivate) !== Boolean(group.isPrivate)) {
    update.isPrivate = Boolean(isPrivate);
    privacyChange = update.isPrivate ? "private" : "open";
  }

  /**
   * `joinCode` is three requests in one field, which is what makes it revocable:
   *   null / ""  → turn the short code off; the link becomes the only way in
   *   "REGENERATE" → replace it, invalidating whatever was shared before
   *   anything else → set that exact code, if it is free
   */
  let joinCodeChange = null;

  if (joinCode !== undefined) {
    if (joinCode === null || String(joinCode).trim() === "") {
      update.joinCode = null;
      joinCodeChange = "removed";
    } else if (String(joinCode).trim().toUpperCase() === "REGENERATE") {
      update.joinCode = await allocateJoinCode();
      joinCodeChange = "regenerated";
    } else if (normalizeJoinCode(joinCode) !== group.joinCode) {
      update.joinCode = await resolveJoinCode(joinCode, { allowNull: false });
      joinCodeChange = "changed";
    }
  }

  if (Object.keys(update).length === 0) {
    return toGroupDTO(group);
  }

  update.lastActivityAt = new Date();
  const updated = await groupRepository.updateById(group._id, { $set: update });

  await activityService.record({
    groupId: group._id,
    type: ACTIVITY_TYPES.GROUP_UPDATED,
    actor,
    message: privacyChange
      ? privacyChange === "private"
        ? `${actor.name} made the group private — new people need approval`
        : `${actor.name} opened the group — anyone with the link can join`
      : joinCodeChange
        ? `${actor.name} ${joinCodeChange} the group's join code`
        : monthLockRestored
          ? `${actor.name} switched this split back to one running balance with past months locked`
          : cycleChanged && update.monthlyFrom
            ? `${actor.name} made this a monthly split from this month — earlier months are now one due per person`
          : cycleChanged
          ? `${actor.name} made this a ${update.balanceCycle === BALANCE_CYCLES.MONTHLY ? "monthly" : "continuous"} split`
          : `${actor.name} updated the group details`,
    // Never the code itself — the activity feed is readable by every member and a
    // retired code should not stay legible in it.
    metadata: {
      name: updated.name,
      joinCodeChange,
      privacyChange,
      balanceCycle: cycleChanged ? update.balanceCycle : undefined,
      monthLockRestored: monthLockRestored || undefined,
    },
  });

  return toGroupDTO(updated);
};

const archiveGroup = async ({ group, actor }) => {
  if (group.status === GROUP_STATUS.ARCHIVED) {
    throw new ConflictError("Group is already archived", ERROR_CODES.GROUP_ARCHIVED);
  }

  const updated = await groupRepository.setStatus(group._id, GROUP_STATUS.ARCHIVED);

  await activityService.record({
    groupId: group._id,
    type: ACTIVITY_TYPES.GROUP_ARCHIVED,
    actor,
    message: `${actor.name} archived the group`,
    metadata: {},
  });

  return toGroupDTO(updated);
};

/**
 * The undo for `archiveGroup` — creator only.
 *
 * Archiving is one tap behind a confirm, and before this it had no way back:
 * a group archived by mistake stayed read-only for good. Nothing is lost while
 * archived, so returning it to ACTIVE is all an undo needs.
 */
const unarchiveGroup = async ({ group, actor }) => {
  if (group.status !== GROUP_STATUS.ARCHIVED) {
    throw new ConflictError("This group is not archived", ERROR_CODES.GROUP_NOT_ARCHIVED);
  }

  const updated = await groupRepository.setStatus(group._id, GROUP_STATUS.ACTIVE);

  await activityService.record({
    groupId: group._id,
    type: ACTIVITY_TYPES.GROUP_UNARCHIVED,
    actor,
    message: `${actor.name} unarchived the group — it's open for expenses again`,
    metadata: {},
  });

  return toGroupDTO(updated);
};

/**
 * Soft delete — data is retained, every route thereafter returns 410.
 *
 * ## Why the join code is handed back and the invite code is not
 *
 * They look alike and are opposite kinds of thing.
 *
 * The **join code** is scarce and human-chosen: `ROOM405`, `GOA2026`, the flat
 * number. Somebody picks it because it is the obvious name for that group, which
 * means the next group they make usually wants the same one. Keeping it reserved
 * after deletion makes it *invisible and unusable at once* — `lookupByJoinCode`
 * refuses a deleted group, so the code finds nothing, while the unique index in
 * `models/group.js` still holds it, so it cannot be taken either. The code is
 * simply dead, and nothing in the product can ever bring it back: recovery only
 * finds ACTIVE groups (`groupRecoveryService`) and there is no un-delete. Holding
 * it protects nobody and costs the one person who wants it most.
 *
 * The **invite code** stays. It is this row's identity — every route resolves a
 * group by it, including the ones that answer 410 Gone, and clearing it would turn
 * a deleted group into a 404 that says nothing rather than a "this group was
 * deleted" that says what happened. It is also 16 random characters, so reserving
 * it forever denies no one anything they wanted.
 *
 * Archived groups keep both. An archived group still exists and is still readable;
 * only a deleted one is past tense.
 */
const deleteGroup = async ({ group }) => {
  await groupRepository.updateById(group._id, {
    $set: {
      status: GROUP_STATUS.DELETED,
      joinCode: null,
      // Handed back, but not forgotten — `restoreGroup` re-claims it if it is
      // still free. Outside the unique index, so remembering costs nobody.
      releasedJoinCode: group.joinCode || null,
    },
  });
  logger.info(`[groupService] Deleted group ${group._id}`);
  return true;
};

/**
 * Un-delete a group. Creator only.
 *
 * ## Why this exists
 *
 * Deleting is a soft delete and always has been — the rows survive and every
 * route answers 410 Gone. But nothing could turn it back on, so "soft" described
 * only what the database did, not anything a person could reach: the group
 * recovery flow (`groupRecoveryService`) re-links a device to groups it is still
 * a member of and looks exclusively at ACTIVE ones, so a deleted group was as
 * gone to its own creator as a hard-deleted one, while still occupying storage
 * and — until this change — its short code.
 *
 * A group is a shared record of who owes whom. Deleting one is the single most
 * destructive act the API offers and the one most likely to be a misclick, and it
 * takes the history away from *every* member, not only the person who pressed it.
 * An undo is the proportionate answer.
 *
 * ## Creator only, and why membership is not enough
 *
 * Only the creator may delete, so only the creator may undo. Letting any member
 * restore would let a leaked invite link resurrect a group the creator
 * deliberately removed, which inverts the point of deleting it —
 * `docs/02-HLD.md §3.4` keeps destructive operations creator-scoped for exactly
 * this reason.
 *
 * ## The join code comes back only if nobody took it
 *
 * Deletion releases the short code immediately, on purpose: `ROOM405` is the
 * obvious name for the flat and holding it hostage against a restore that may
 * never come is the wrong trade. The consequence is that a restore may find it
 * gone, and when it does the live group keeps it — a group that exists outranks a
 * deleted one's memory. The restore still succeeds and the caller is told
 * plainly, because the invite link is unaffected and the link is how people
 * actually get in.
 */
const restoreGroup = async ({ group, actor }) => {
  if (group.status !== GROUP_STATUS.DELETED) {
    throw new ConflictError("This group is not deleted", ERROR_CODES.GROUP_NOT_DELETED);
  }

  const wanted = group.releasedJoinCode || null;
  // Free only if no *other* group holds it — this row's own code is already null.
  const joinCode = wanted && !(await groupRepository.existsByJoinCode(wanted)) ? wanted : null;

  const updated = await groupRepository.updateById(group._id, {
    $set: {
      status: GROUP_STATUS.ACTIVE,
      joinCode,
      releasedJoinCode: null,
      // So a restored group sorts as recently touched rather than sinking to
      // wherever it was when it was deleted.
      lastActivityAt: new Date(),
    },
  });

  await activityService.record({
    groupId: group._id,
    type: ACTIVITY_TYPES.GROUP_RESTORED,
    actor,
    message: `${actor.name} restored the group`,
    metadata: {},
  });

  logger.info(`[groupService] Restored group ${group._id}`);

  return {
    group: toGroupDTO(updated),
    /**
     * Said out loud rather than left for someone to discover. A creator who
     * restores "Flat 4B" and finds the code they read out to everybody now
     * belongs to a stranger's group should hear it from us, at the moment it
     * happens, not from a flatmate who ended up somewhere else.
     */
    joinCodeRestored: Boolean(joinCode),
    joinCodeLost: Boolean(wanted && !joinCode) ? wanted : null,
  };
};

module.exports = {
  createGroup,
  getPreview,
  getSummary,
  lookupByJoinCode,
  updateGroup,
  archiveGroup,
  unarchiveGroup,
  deleteGroup,
  restoreGroup,
  buildInviteUrl,
};
