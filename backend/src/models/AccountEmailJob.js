import mongoose from "mongoose";

const accountEmailJobSchema = new mongoose.Schema({
  kind: { type: String, enum: ["setup", "reset"], required: true },
  email: { type: String, required: true },
  accountId: mongoose.Schema.Types.ObjectId,
  sessionVersion: Number,
  requestedAt: { type: Date, required: true },
  availableAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, default: 0 },
  lease: String,
});

accountEmailJobSchema.index({ kind: 1, email: 1 }, { unique: true });
accountEmailJobSchema.index({ availableAt: 1 });
accountEmailJobSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model("AccountEmailJob", accountEmailJobSchema);
