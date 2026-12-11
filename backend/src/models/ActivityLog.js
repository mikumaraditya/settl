import mongoose from 'mongoose'

export const pendingActivitySchema = new mongoose.Schema({
  actor: mongoose.Schema.Types.ObjectId,
  type: String,
  meta: mongoose.Schema.Types.Mixed,
  createdAt: Date,
})

const activityLogSchema = new mongoose.Schema(
  {
    group: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Group',
      required: true,
      index: true,
    },
    actor: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    type: {
      type: String,
      required: true,
      enum: [
        'expense_added',
        'expense_updated',
        'expense_deleted',
        'settlement_requested',
        'settlement_confirmed',
        'settlement_rejected',
        'settlement_cancelled',
        'settlement_expired',
        'schedule_proposed',
        'schedule_accepted',
        'schedule_rejected',
        'schedule_cancelled',
        'schedule_completed',
        'member_added',
        'member_removed',
        'member_left',
        'ownership_transferred',
        'group_created',
      ],
    },
    meta: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
  },
  { timestamps: true }
)

export default mongoose.model('ActivityLog', activityLogSchema)
