import mongoose from "mongoose";
import ActivityLog from "../models/ActivityLog.js";
import Expense from "../models/Expense.js";
import Group from "../models/Group.js";
import Settlement from "../models/Settlement.js";

export function newGroupActivity(actor, type, meta) {
  return { _id: new mongoose.Types.ObjectId(), actor, type, meta, createdAt: new Date() };
}

async function saveActivity(source, document, event) {
  const { _id, actor, type, meta, createdAt } = event;
  const group = document.group;
  try {
    await ActivityLog.updateOne({ _id }, {
      $setOnInsert: { group, actor, type, meta, createdAt, updatedAt: createdAt },
    }, { upsert: true, timestamps: false, writeConcern: { w: "majority" } });
  } catch (error) {
    if (error?.code !== 11000 || !await ActivityLog.exists({ _id })) throw error;
  }

  // Deletion can race with recovery. If cleanup has started, it owns the history.
  if (!await Group.exists({ _id: group, deletionCleanupStarted: { $ne: true } })) {
    await ActivityLog.deleteOne({ _id, group });
    return;
  }
  await source.updateOne({ _id: document._id, group }, {
    $pull: { pendingActivity: { _id } },
  }, { timestamps: false });
}

export async function publishGroupActivity(source, document, event) {
  try {
    await saveActivity(source, document, event);
  } catch (error) {
    console.error("Could not publish group activity. It will be retried.", error.message);
  }
}

export async function syncPendingActivity(source, filter) {
  const documents = source.find({ ...filter, "pendingActivity._id": { $exists: true } })
    .select("group +pendingActivity").lean().cursor();
  for await (const document of documents) {
    for (const event of document.pendingActivity) {
      await saveActivity(source, document, event);
    }
  }
}

export async function syncGroupActivity(group) {
  await Promise.all([syncPendingActivity(Expense, { group }), syncPendingActivity(Settlement, { group })]);
}
