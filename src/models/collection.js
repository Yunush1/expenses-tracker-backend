const mongoose = require("mongoose");
const { generateShareCode } = require("../utils/shareCode");

/**
 * A money collection: "₹500 each for Priya's farewell gift", "trip advance".
 *
 * One organiser, a list of people, and one UPI ID to pay. No accounts and no
 * money held: people pay the organiser directly through their own UPI app, tap
 * "I've paid", and the organiser confirms when it shows up in their bank. The
 * link is the only identity, the same posture as a group invite.
 *
 * Kept for a year after the last change (TTL on `expireAt`); a collection is a
 * short-lived thing and has no business being stored for ever.
 */
const STATUS = Object.freeze({ PENDING: "PENDING", CLAIMED: "CLAIMED", CONFIRMED: "CONFIRMED" });

const personSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 60 },
    status: { type: String, enum: Object.values(STATUS), default: STATUS.PENDING },
    /** What they said they paid, when different from the per-person amount. */
    paidMinor: { type: Number, default: 0, min: 0 },
    claimedAt: { type: Date, default: null },
    confirmedAt: { type: Date, default: null },
    /** UPI reference (UTR) from the bank SMS the organiser matched, if any. Never serialised. */
    upiRef: { type: String, default: "" },
  },
  { timestamps: false }
);

const collectionSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, default: () => generateShareCode(10) },
    ownerTokenHash: { type: String, required: true, select: false },
    title: { type: String, required: true, trim: true, maxlength: 80 },
    note: { type: String, default: "", trim: true, maxlength: 300 },
    organizerName: { type: String, required: true, trim: true, maxlength: 60 },
    upiId: { type: String, default: "", trim: true, lowercase: true, maxlength: 100 },
    currency: { type: String, default: "INR" },
    /** Per person; 0 means "any amount" (a gift pool people chip in to). */
    amountMinor: { type: Number, default: 0, min: 0 },
    dueDate: { type: String, default: "" },
    /** Whether someone with the link may add their own name. */
    allowJoin: { type: Boolean, default: true },
    closed: { type: Boolean, default: false },
    people: { type: [personSchema], default: [] },
    expireAt: { type: Date, default: () => new Date(Date.now() + 365 * 86400000) },
  },
  { timestamps: true }
);

collectionSchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("Collection", collectionSchema);
module.exports.STATUS = STATUS;
