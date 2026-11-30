import Notification from "../models/Notification.js";
import Settlement from "../models/Settlement.js";
import SettlementSchedule from "../models/SettlementSchedule.js";
import { recordTrustScoreSnapshot } from "../routes/insights.js";
import { getIO } from "../socket.js";

const FIFTEEN_MINUTES = 15 * 60 * 1000;
let started = false;
let running = false;

const addDays = (dateOnly, days) => {
  const date = new Date(`${dateOnly}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
};

const getDateInTimeZone = (timeZone, now) => {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: typeof timeZone === "string" && timeZone.length <= 64 ? timeZone : "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(now);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return now.toISOString().slice(0, 10);
  }
};

const formatAmount = (amount) =>
  Number(amount).toLocaleString("en-IN", { maximumFractionDigits: 2 });

/**
 * Pending repayments gradually lose repayment-reliability credit after the
 * 3-day neutral window. Record one idempotent checkpoint per aging day so the
 * ledger reflects time-based changes even when nobody opens Finn's report.
 */
export async function processPendingSettlementTrustScoreStages({ now = new Date() } = {}) {
  const latestDateToScan = new Date(now.getTime() - 3 * 86400000);
  const settlements = await Settlement.find({
    status: { $in: ["pending", "expired"] },
    createdAt: { $lte: latestDateToScan },
  })
    // Always process the oldest unresolved repayments first. A newest-first
    // capped scan could repeatedly select the same 1,000 recent rows and starve
    // older overdue requests from receiving their required ledger checkpoints.
    .sort({ createdAt: 1, _id: 1 })
    .select("_id from createdAt")
    .limit(1000)
    .lean();

  let checkpointCount = 0;
  for (const settlement of settlements) {
    const ageDays = Math.max(0, (now.getTime() - new Date(settlement.createdAt).getTime()) / 86400000);
    if (ageDays < 3 || !settlement.from) continue;
    const completedAgeDay = Math.floor(ageDays);
    const stage = completedAgeDay >= 15 ? "day-15-plus" : `day-${completedAgeDay}`;
    const entry = await recordTrustScoreSnapshot(settlement.from, {
      eventId: `settlement_staleness:${settlement._id}:${stage}`,
      reason: `Your repayment request has remained unconfirmed for ${Math.floor(ageDays)} days`,
      createdAt: now,
    }).catch((scoreError) => {
      console.warn("Pending-settlement Trust Score checkpoint failed:", scoreError.message);
      return null;
    });
    if (entry) checkpointCount += 1;
  }
  return checkpointCount;
}

const emitCreated = (userId, notification) => {
  try {
    getIO().to(`user:${userId}`).emit("notification_created", {
      id: notification._id.toString(),
      type: notification.type,
      icon: notification.icon,
      color: notification.color,
      title: notification.title,
      body: notification.body,
      groupId: notification.group.toString(),
      scheduleId: notification.schedule.toString(),
      read: false,
      time: new Date(notification.createdAt || Date.now()).getTime(),
      persistent: true,
    });
  } catch {
    // Notifications are stored in MongoDB first, so users still receive them
    // when a socket connection is unavailable and can fetch them on next login.
  }
};

export async function processSettlementScheduleReminders({ now = new Date() } = {}) {
  try {
    await processPendingSettlementTrustScoreStages({ now });
  } catch (scoreError) {
    console.warn("Pending-settlement Trust Score scan failed:", scoreError.message);
  }

  const schedules = await SettlementSchedule.find({
    status: "accepted",
    active: true,
    dueDate: { $lte: new Date(now.getTime() + 36 * 60 * 60 * 1000) },
  })
    .populate("from", "name")
    .populate("to", "name")
    .select("group from to amount dueDate timeZone status active");

  let createdCount = 0;

  for (const schedule of schedules) {
    const dueDateOnly = schedule.dueDate.toISOString().slice(0, 10);
    const today = getDateInTimeZone(schedule.timeZone, now);
    const tomorrow = addDays(today, 1);
    const overdueDays = dueDateOnly < today
      ? Math.floor((Date.parse(today + "T00:00:00.000Z") - Date.parse(dueDateOnly + "T00:00:00.000Z")) / 86400000)
      : 0;

    // Trust Score penalties are time-based, so checkpoint each penalty tier even
    // when no reminder is due yet. Stable per-tier keys keep the 15-minute scan
    // idempotent while recording each meaningful increase in lateness.
    if (overdueDays > 0 && schedule.from?._id) {
      const penaltyStage = overdueDays === 1
        ? "grace-day-1"
        : overdueDays <= 3
          ? "grace-day-2-3"
          : overdueDays <= 7
            ? "overdue-day-4-7"
            : overdueDays <= 15
              ? "overdue-day-8-15"
              : overdueDays <= 30
                ? "overdue-day-16-30"
                : overdueDays <= 60
                  ? "overdue-day-31-60"
                  : "overdue-day-61-plus";
      await recordTrustScoreSnapshot(schedule.from._id, {
        eventId: `schedule_overdue:${schedule._id}:${penaltyStage}`,
        reason: `Your agreed repayment is ${overdueDays} day${overdueDays === 1 ? "" : "s"} overdue`,
        createdAt: now,
      }).catch((scoreError) => {
        console.warn("Overdue Trust Score checkpoint failed:", scoreError.message);
      });
    }

    const reminderStage = overdueDays >= 4
      ? "overdue"
      : dueDateOnly === today
        ? "due_today"
        : dueDateOnly === tomorrow
          ? "day_before"
          : null;

    // First overdue reminder on Day 4, then weekly on Days 11, 18, 25...
    // Use a stable first-reminder key so the worker can catch up if it missed Day 4.
    const overdueReminderKey = overdueDays >= 4 && overdueDays < 11
      ? "day4"
      : overdueDays >= 11
        ? "weekly-" + Math.floor((overdueDays - 4) / 7)
        : null;

    if (!reminderStage || !schedule.from?._id || !schedule.to?._id) continue;
    if (reminderStage === "overdue" && !overdueReminderKey) continue;

    const formattedDate = new Date(`${dueDateOnly}T12:00:00.000Z`).toLocaleDateString("en-IN", {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: "UTC",
    });
    const duePhrase = reminderStage === "due_today" ? "today" : "tomorrow";
    const amount = formatAmount(schedule.amount);
    const participants = reminderStage === "overdue"
      ? [
          {
            userId: schedule.from._id.toString(),
            title: "Your repayment is overdue",
            body: `Your agreed payment of ₹${amount} to ${schedule.to.name} was due on ${formattedDate}. Complete it to clear the overdue Trust Score impact.`,
          },
          {
            userId: schedule.to._id.toString(),
            title: "A scheduled repayment is overdue",
            body: `${schedule.from.name} has not completed the agreed ₹${amount} repayment due on ${formattedDate}.`,
          },
        ]
      : [
          {
            userId: schedule.from._id.toString(),
            title: reminderStage === "due_today" ? "Your scheduled payment is due today" : "Payment due tomorrow",
            body: `Your agreed payment of ₹${amount} to ${schedule.to.name} is due ${duePhrase} (${formattedDate}). Open Settle Up to record it.`,
          },
          {
            userId: schedule.to._id.toString(),
            title: reminderStage === "due_today" ? "Payment expected today" : "Payment expected tomorrow",
            body: `${schedule.from.name} is due to pay you ₹${amount} ${duePhrase} (${formattedDate}). Open Settle Up to view the agreement.`,
          },
        ];

    for (const participant of participants) {
      const stageKey = reminderStage === "overdue" ? overdueReminderKey : reminderStage;
      const dedupeKey = `schedule:${schedule._id.toString()}:${stageKey}:${participant.userId}`;
      const notification = {
        user: participant.userId,
        type: reminderStage === "overdue" ? "settlement_schedule_overdue" : "settlement_schedule_reminder",
        title: participant.title,
        body: participant.body,
        icon: reminderStage === "overdue" ? "warning" : "notifications_active",
        color: reminderStage === "overdue" ? "#f87171" : "#fbbf24",
        group: schedule.group,
        schedule: schedule._id,
        reminderStage,
        dedupeKey,
        readAt: null,
      };

      try {
        const result = await Notification.updateOne(
          { user: participant.userId, dedupeKey },
          { $setOnInsert: notification },
          { upsert: true },
        );

        if (result.upsertedCount === 1) {
          const created = await Notification.findOne({ user: participant.userId, dedupeKey }).lean();
          if (created) {
            emitCreated(participant.userId, created);
            createdCount += 1;
          }
        }
      } catch (error) {
        // A second worker may win the unique-index race; the reminder already
        // exists in that case and must not be emitted again.
        if (error?.code !== 11000) throw error;
      }
    }
  }

  return createdCount;
}

export function startSettlementReminderWorker() {
  if (started) return;
  started = true;

  const run = async () => {
    if (running) return;
    running = true;
    try {
      await processSettlementScheduleReminders();
    } catch (error) {
      console.error("Settlement reminder scan failed:", error.message);
    } finally {
      running = false;
    }
  };

  // Run on startup to pick up reminders for today and tomorrow immediately,
  // then check every 15 minutes. Unique database keys prevent
  // duplicate notifications across instances or restarts.
  void run();
  const interval = setInterval(run, FIFTEEN_MINUTES);
  interval.unref?.();
}
