import mongoose from "mongoose";

const settlementScheduleSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Group",
      required: true,
      index: true,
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
      min: 0.01,
    },
    // Expense records used when validating this future repayment agreement.
    // Legacy schedules may omit it and use the compatibility deletion guard.
    sourceExpenseIds: {
      type: [{
        type: mongoose.Schema.Types.ObjectId,
        ref: "Expense",
      }],
      default: undefined,
    },
    // Store date-only selections at UTC noon to avoid timezone date shifts
    // in common browser timezones while preserving a Date value in MongoDB.
    dueDate: {
      type: Date,
      required: true,
    },
    timeZone: {
      type: String,
      trim: true,
      maxlength: 64,
      default: "UTC",
    },
    isDefaultDueDate: {
      type: Boolean,
      default: false,
    },
    status: {
      type: String,
      enum: ["proposed", "accepted", "rejected", "cancelled", "payment_pending", "completed"],
      default: "proposed",
      required: true,
    },
    // Active schedules reserve one agreement slot per payer/receiver pair.
    // Proposed, accepted and payment_pending schedules remain active.
    active: {
      type: Boolean,
      default: true,
      required: true,
    },
    respondedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
    // Failed attempts do not prove a missed repayment; retain the audit state
    // so a restored schedule is not automatically treated as overdue.
    lastPaymentAttemptStatus: {
      type: String,
      enum: ["cancelled", "rejected", "expired"],
      default: null,
    },
    lastPaymentAttemptAt: {
      type: Date,
      default: null,
    },
    paymentSettlement: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Settlement",
      default: null,
    },
    responseReason: {
      type: String,
      default: null,
    },
    // A retry-safe identity for the original proposal request. Legacy rows omit it.
    idempotencyKey: {
      type: String,
      trim: true,
      maxlength: 128,
    },
    idempotencyHash: {
      type: String,
      match: /^[a-f0-9]{64}$/,
    },
  },
  { timestamps: true },
);

settlementScheduleSchema.index(
  { group: 1, from: 1, to: 1 },
  { unique: true, partialFilterExpression: { active: true } },
);

// One logical proposal per payer/request key, even after it is accepted or cancelled.
settlementScheduleSchema.index(
  { from: 1, idempotencyKey: 1 },
  {
    unique: true,
    partialFilterExpression: { idempotencyKey: { $type: "string" } },
  },
);

settlementScheduleSchema.index({ group: 1, active: 1, sourceExpenseIds: 1 });
settlementScheduleSchema.index({ group: 1, active: 1, dueDate: 1 });
settlementScheduleSchema.index({ status: 1, active: 1, dueDate: 1 });

export default mongoose.model("SettlementSchedule", settlementScheduleSchema);
