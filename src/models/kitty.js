const mongoose = require("mongoose");
const { generateShareCode } = require("../utils/shareCode");

/**
 * A kitty / committee (BC): N people each put in the same amount every month,
 * and each month one of them takes the whole pot, in an agreed order, until
 * everyone has had a turn.
 *
 * Splitly only keeps the book: who has paid for which month, and whose turn it
 * is. No money passes through it. The organiser edits (owner token); everyone
 * with the link can see the sheet, which is the transparency these groups run on.
 *
 * Kept for a year after the cycle's last month (TTL on `expireAt`).
 */
const memberSchema = new mongoose.Schema({
  name: { type: String, required: true, trim: true, maxlength: 60 },
});

const paymentSchema = new mongoose.Schema(
  {
    /** "YYYY-MM" */
    month: { type: String, required: true },
    memberId: { type: mongoose.Schema.Types.ObjectId, required: true },
    paidAt: { type: Date, default: Date.now },
    /** UPI reference (UTR) from the bank SMS the organiser matched, if any. Never serialised. */
    upiRef: { type: String, default: "" },
  },
  { _id: false }
);

/**
 * A member saying "I've paid" for a month. Only the organiser turns it into a
 * payment; a claim on its own moves no number on the sheet.
 */
const claimSchema = new mongoose.Schema(
  {
    month: { type: String, required: true },
    memberId: { type: mongoose.Schema.Types.ObjectId, required: true },
    claimedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const kittySchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, default: () => generateShareCode(10) },
    ownerTokenHash: { type: String, required: true, select: false },
    name: { type: String, required: true, trim: true, maxlength: 80 },
    organizerName: { type: String, required: true, trim: true, maxlength: 60 },
    upiId: { type: String, default: "", trim: true, lowercase: true, maxlength: 100 },
    currency: { type: String, default: "INR" },
    contributionMinor: { type: Number, required: true, min: 1 },
    /** First month of the cycle, "YYYY-MM". */
    startMonth: { type: String, required: true },
    members: { type: [memberSchema], default: [] },
    /** Payout order as member ids; month i goes to payoutOrder[i]. */
    payoutOrder: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    payments: { type: [paymentSchema], default: [] },
    claims: { type: [claimSchema], default: [] },
    expireAt: { type: Date, default: () => new Date(Date.now() + 3 * 365 * 86400000) },
  },
  { timestamps: true }
);

kittySchema.index({ expireAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("Kitty", kittySchema);
