import mongoose from "mongoose";
import { pendingActivitySchema } from "./ActivityLog.js";

export const PENDING_SETTLEMENT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const RESOLVED_PAYMENT_REQUEST_STATUSES = ["cancelled", "confirmed", "rejected"];

const settlementSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
    },
    from: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    to: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    amount: {
      type: Number,
      required: true,
    },
    // Expense records used when this payment amount was validated against
    // the group's simplified debt ledger. Legacy settlements may omit it.
    sourceExpenseIds: {
      type: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Expense",
      }],
      default: undefined,
    },

    // "pending"    → payer marked as paid, waiting for receiver to confirm
    // "confirmed"  → receiver confirmed receipt, balance is cleared
    // "cancelled"  → payer cancelled request before receiver response
    // "expired"    → auto-expired after 7 days without receiver response
    // "rejected"   → receiver rejected payment, preserved for audit trail
    status: {
      type: String,
      enum: ["pending", "confirmed", "cancelled", "expired", "rejected"],
    },
    dueDate: {
      type: Date,
      default: null,
    },
    rejectionReason: {
      type: String,
      default: null,
    },
    // Dates awaiting transfer to the recipient's or payer's Alerts inbox.
    requestAlertPending: { type: Date, select: false },
    requestAlertClearedAt: { type: Date, select: false },
    confirmationAlertPending: { type: Date, select: false },
    pendingActivity: { type: [pendingActivitySchema], default: undefined, select: false },
    // A retry-safe request identity supplied by the payer. Legacy rows omit it.
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
    },
    idempotencyHash: {
      type: String,
      match: /^[a-f0-9]{64}$/,
    },
    preparedUpiTokenHash: { type: String, select: false },
    // Earlier versions stored a normalized reference on confirmed settlements.
    creditedUpiReference: { type: String, select: false },
    upiCreditFingerprint: { type: String, select: false },
    upiCreditArchived: { type: Boolean, select: false },
    // Optional reference supplied by the payer; Settl does not verify it with a bank.
    upiReference: {
      type: String,
      trim: true,
      minlength: 6,
      maxlength: 64,
      default: null,
    },
  },
  { timestamps: true },
);

// Supports protecting the exact ledger rows that a payment was based on.
settlementSchema.index({ group: 1, status: 1, sourceExpenseIds: 1 });
settlementSchema.index({ group: 1, "pendingActivity._id": 1 }, {
  partialFilterExpression: { "pendingActivity._id": { $exists: true } },
});
settlementSchema.index({ to: 1, requestAlertPending: 1 }, {
  partialFilterExpression: { requestAlertPending: { $exists: true } },
});
settlementSchema.index({ to: 1, status: 1, requestAlertClearedAt: 1, group: 1 });
settlementSchema.index({ from: 1, confirmationAlertPending: 1 }, {
  partialFilterExpression: { confirmationAlertPending: { $exists: true } },
});
settlementSchema.index({ from: 1, to: 1, creditedUpiReference: 1 }, {
  unique: true,
  partialFilterExpression: { creditedUpiReference: { $type: "string" } },
});
settlementSchema.index({ upiCreditFingerprint: 1 }, {
  unique: true,
  partialFilterExpression: { upiCreditFingerprint: { $type: "string" } },
});
settlementSchema.index({ from: 1, to: 1, upiReference: 1 }, {
  collation: { locale: "en", strength: 2 },
  partialFilterExpression: { upiReference: { $type: "string" } },
});

// Prevent concurrent duplicate pending settlements at DB level
settlementSchema.index(
  { group: 1, from: 1, to: 1 },
  { unique: true, partialFilterExpression: { status: "pending" } }
);

// Keep one logical payment attempt per payer/request key, including after the
// settlement is confirmed, cancelled, rejected, or expired.
settlementSchema.index(
  { from: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  },
);

export default mongoose.model("Settlement", settlementSchema);
