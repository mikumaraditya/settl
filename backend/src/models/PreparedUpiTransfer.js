import mongoose from "mongoose";

const preparedUpiTransferSchema = new mongoose.Schema({
  group: { type: mongoose.Schema.Types.ObjectId, required: true },
  payer: { type: mongoose.Schema.Types.ObjectId, required: true },
  recipient: { type: mongoose.Schema.Types.ObjectId, required: true },
  recipientName: { type: String, required: true },
  upiId: { type: String, required: true },
  amount: { type: Number, required: true },
  scheduleId: { type: mongoose.Schema.Types.ObjectId, default: null },
  intentKey: { type: String, required: true },
  upiIntent: { type: String, required: true },
  expiresAt: { type: Date, required: true },
});

preparedUpiTransferSchema.index({ group: 1, payer: 1 }, { unique: true });

const PreparedUpiTransfer = mongoose.model("PreparedUpiTransfer", preparedUpiTransferSchema);

// Expiry disables the UPI payment link. It must not erase an unresolved transfer.
export async function removeLegacyPreparedTransferTtl() {
  try {
    const indexes = await PreparedUpiTransfer.collection.listIndexes().toArray();
    const ttl = indexes.find(index => index.key.expiresAt === 1 && typeof index.expireAfterSeconds === "number");
    if (ttl) await PreparedUpiTransfer.collection.dropIndex(ttl.name);
  } catch (error) {
    if (error.code !== 26 && error.code !== 27) throw error;
  }
}

export default PreparedUpiTransfer;
