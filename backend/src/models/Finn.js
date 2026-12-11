import mongoose from "mongoose";

const { Schema } = mongoose;

const profile = new Schema({
  _id: { type: Schema.Types.ObjectId, ref: "User" },
  memory: { type: Boolean, default: false },
  ledger: { type: Boolean, default: false },
  revision: { type: Number, default: 0 },
  details: { type: Schema.Types.Mixed, default: {} },
  goals: { type: [Schema.Types.Mixed], default: [] },
}, { timestamps: true });

const turn = new Schema({
  requestId: { type: String, required: true },
  question: { type: String, required: true },
  answer: { type: String, required: true },
  sourceIds: { type: [String], default: undefined },
  privateContext: { type: Boolean, default: false },
}, { _id: false });

const conversation = new Schema({
  _id: { type: String, required: true },
  user: { type: Schema.Types.ObjectId, ref: "User", required: true },
  title: { type: String, default: "New conversation" },
  titleCustomized: { type: Boolean, default: false },
  turns: { type: [turn], default: [] },
  active: { requestId: String, token: String, expiresAt: Date },
}, { timestamps: true });

conversation.index({ user: 1, updatedAt: -1 });

export const FinnProfile = mongoose.model("FinnProfile", profile);
export const FinnConversation = mongoose.model("FinnConversation", conversation);
