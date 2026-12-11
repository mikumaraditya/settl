import { createHash } from "node:crypto";
import Settlement from "../models/Settlement.js";

export const fingerprintUpiCredit = (from, to, reference) => createHash("sha256")
  .update(`settl:upi-credit:${from}:${to}:${reference.trim().toLowerCase()}`)
  .digest("hex");

export const isDuplicateUpiCredit = error => error?.code === 11000 && error.keyPattern?.upiCreditFingerprint === 1;

export async function findRecordedUpiReference({ from, to, upiReference, status, exclude }) {
  const active = await Settlement.exists({
    from, to, upiReference,
    ...(exclude && { _id: { $ne: exclude } }),
    $or: [{ status }, { status: null }],
  }).collation({ locale: "en", strength: 2 });
  if (active) return active;

  // Check after the live records so a concurrent deletion cannot hide an older credit.
  return Settlement.exists({
    upiCreditFingerprint: fingerprintUpiCredit(from, to, upiReference),
    upiCreditArchived: true,
  });
}

export async function archiveGroupUpiCredits(group) {
  const payments = Settlement.find({
    group,
    status: { $in: ["confirmed", null] },
    upiReference: { $type: "string", $ne: "" },
  }).select("from to upiReference +upiCreditFingerprint").lean().cursor();

  for await (const payment of payments) {
    const { _id, from, to, upiReference, upiCreditFingerprint } = payment;
    if (!from || !to || !upiReference.trim()) continue;
    const fingerprint = upiCreditFingerprint || fingerprintUpiCredit(from, to, upiReference);
    try {
      // Keep the same unique index entry while stripping group and payment data.
      // Use the collection so settlement defaults and timestamps are not added.
      await Settlement.collection.replaceOne({ _id, group }, {
        _id, upiCreditFingerprint: fingerprint, upiCreditArchived: true,
      }, { writeConcern: { w: "majority" } });
    } catch (error) {
      // Older databases can already contain duplicates. The other row holds
      // the guard and will in turn retain it when its group is deleted.
      if (!isDuplicateUpiCredit(error) || !await Settlement.exists({ upiCreditFingerprint: fingerprint })) throw error;
    }
  }
}
