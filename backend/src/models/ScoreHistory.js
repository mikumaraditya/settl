import mongoose from "mongoose";

const scoreHistorySchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
  // Ineligible members can have real score adjustments tracked before a numerical score is available.
  score: { type: Number, default: null },
  delta: { type: Number, default: 0 },
  reason: { type: String, default: "" },
  eventId: { type: String, default: null },
  eventType: { type: String, default: "score_snapshot" },
  createdAt: { type: Date, default: Date.now },
});

// Index for fast single-user lookups sorted by date
scoreHistorySchema.index({ user: 1, createdAt: -1 });
// Prevent concurrent mentor requests from duplicating weekly snapshots.
scoreHistorySchema.index(
  { user: 1, eventId: 1 },
  { unique: true, partialFilterExpression: { eventType: "weekly_snapshot", eventId: { $type: "string" } } },
);
// Every event-driven score adjustment has a stable event identity. This prevents
// duplicate ledger entries when API retries or concurrent workers process an event.
scoreHistorySchema.index(
  { user: 1, eventType: 1, eventId: 1 },
  { unique: true, partialFilterExpression: { eventId: { $type: "string" } } },
);

const ScoreHistory = mongoose.model("ScoreHistory", scoreHistorySchema);

export default ScoreHistory;
