import mongoose from "mongoose";

const messageSchema = new mongoose.Schema(
  {
    group: { type: mongoose.Schema.Types.ObjectId, ref: "Group", required: true, index: true },
    sender: { type: mongoose.Schema.Types.ObjectId, ref: "User", required: true },
    content: { type: String, required: true, trim: true, maxlength: 1000 },
    clientMessageId: { type: String, match: /^[a-f0-9]{32}$/ },
  },
  { timestamps: true },
);

messageSchema.index({ group: 1, createdAt: -1, _id: -1 });
messageSchema.index(
  { group: 1, sender: 1, clientMessageId: 1 },
  { unique: true, partialFilterExpression: { clientMessageId: { $type: "string" } } },
);

export default mongoose.model("Message", messageSchema);
