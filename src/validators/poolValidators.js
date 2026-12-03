const { z } = require("zod");
const { SHARE_CODE_PATTERN } = require("../utils/shareCode");
const { isValidUpiId, normalizeUpiId } = require("../utils/upi");
const { isMonth } = require("../utils/kittySchedule");

/**
 * Requests for money collections and kitties (routes/poolRoutes.js).
 * Every string is something a person typed: hard caps, no markup anywhere.
 */
const name = z.string().trim().min(1, "Name is required").max(60);
const money = z.number().int().min(0).max(100_000_000_00);
const upiIdValue = z
  .string()
  .trim()
  .max(100)
  .transform((v) => (v ? normalizeUpiId(v) : ""))
  .refine((v) => !v || isValidUpiId(v), "That UPI ID doesn't look right (like name@okbank)");
/**
 * Creation defaults a missing UPI id to "". The update schemas use
 * `upiIdValue.optional()` instead, with no default anywhere inside it: zod 4
 * applies a default nested under `.optional()` even when the key is absent, so
 * an edit that did not mention the UPI id would have blanked it.
 */
const upiId = upiIdValue.default("");
const objectId = z.string().regex(/^[0-9a-f]{24}$/i, "Unknown id");
const ownerToken = z.string().min(20).max(64);
const month = z.string().refine(isMonth, "Month must look like 2026-12");
/** The 12-digit UPI reference (UTR / RRN) a bank SMS carries; loose, since banks differ. */
const upiRef = z.string().trim().regex(/^[0-9A-Za-z]{6,35}$/, "That UPI reference doesn't look right");

const codeParams = z.object({ code: z.string().regex(SHARE_CODE_PATTERN, "Unknown link") });
const personParams = codeParams.extend({ personId: objectId });

const createCollection = z.object({
  title: z.string().trim().min(1, "Give it a title").max(80),
  note: z.string().trim().max(300).optional().default(""),
  organizerName: name,
  upiId,
  amountMinor: money.optional().default(0),
  dueDate: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/).optional().default(""),
  allowJoin: z.boolean().optional().default(true),
  people: z.array(z.string().max(60)).max(100).optional().default([]),
});

const joinCollection = z.object({ name });
const claimPayment = z.object({ paidMinor: money.optional().default(0) });

const updateCollection = z.object({
  ownerToken,
  title: z.string().trim().min(1).max(80).optional(),
  note: z.string().trim().max(300).optional(),
  organizerName: name.optional(),
  upiId: upiIdValue.optional(),
  amountMinor: money.optional(),
  dueDate: z.string().regex(/^(\d{4}-\d{2}-\d{2})?$/).optional(),
  allowJoin: z.boolean().optional(),
  closed: z.boolean().optional(),
  addPeople: z.array(z.string().max(60)).max(100).optional(),
  removePeople: z.array(objectId).max(100).optional(),
  setStatus: z
    .array(
      z.object({
        personId: objectId,
        status: z.enum(["PENDING", "CLAIMED", "CONFIRMED"]),
        paidMinor: money.optional(),
        upiRef: upiRef.optional(),
      })
    )
    .max(100)
    .optional(),
});

const createKitty = z.object({
  name: z.string().trim().min(1, "Give the kitty a name").max(80),
  organizerName: name,
  upiId,
  contributionMinor: money.refine((v) => v > 0, "Enter the monthly amount"),
  startMonth: month,
  members: z.array(z.string().max(60)).min(2, "Add at least two members").max(50),
});

const updateKitty = z.object({
  ownerToken,
  name: z.string().trim().min(1).max(80).optional(),
  organizerName: name.optional(),
  upiId: upiIdValue.optional(),
  contributionMinor: money.refine((v) => v > 0).optional(),
  startMonth: month.optional(),
  addMembers: z.array(z.string().max(60)).max(50).optional(),
  removeMembers: z.array(objectId).max(50).optional(),
  payoutOrder: z.array(objectId).max(50).optional(),
  payments: z
    .array(z.object({ month, memberId: objectId, paid: z.boolean(), upiRef: upiRef.optional() }))
    .max(200)
    .optional(),
});

const claimKitty = z.object({ month, memberId: objectId });

const ownerOnly = z.object({ ownerToken });

module.exports = {
  codeParams,
  personParams,
  createCollection,
  joinCollection,
  claimPayment,
  updateCollection,
  createKitty,
  updateKitty,
  claimKitty,
  ownerOnly,
};
