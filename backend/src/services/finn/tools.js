import { Types } from "mongoose";
import { FinnProfile } from "../../models/Finn.js";
import Group from "../../models/Group.js";
import Expense from "../../models/Expense.js";
import Settlement from "../../models/Settlement.js";
import { computeBalances } from "../../utils/debtSimplify.js";
import { splitUnconfirmedPayments } from "../../utils/expiredPayments.js";
import { calculatorDeclarations, money, runCalculator } from "./calculators.js";
import { detailNames, detailTypes, hasOnly, normalizeProposal } from "./profile.js";
import { spendingInsights, spendingWindow } from "./spendingInsights.js";

const source = "Recorded Settl data from current groups only. This is not the user's full financial history.";
const day = 86_400_000;
const rupees = paise => paise / 100;
const toPaise = amount => Math.round(amount * 100);
const groupLimit = 50;
const ledgerLimit = 5000;
const confirmed = { $or: [{ status: "confirmed" }, { status: { $exists: false } }] };

const specs = {
  getExpenseBreakdown: "Summarize your own expense shares by category for the last 30, 90, 180 or 365 days.",
  getSpendingTrend: "Summarize your own expense shares by IST calendar month, looking back 30, 90, 180 or 365 days.",
  getRecordedSpendingInsights: "Review three completed India calendar months of recorded expense shares and amounts advanced for others. Compare categories and find anonymized recurring and unusually large expense-share signals.",
  getGroupBalances: "Get totals you owe and are owed across current Settl groups based on confirmed payments.",
  getPendingSettlements: "Get your outgoing and incoming payments awaiting confirmation or expired review.",
  getSettlementHistory: "Total your confirmed sent and received payments for the last 30, 90, 180 or 365 days.",
  getUserFinancialSummary: "Get your overall group balance and recent recorded expense-share total.",
  getFinancialProfile: "Retrieve only the relevant saved financial fields for personalization, if consented.",
  getFinancialGoals: "Retrieve saved goals and progress, if consented. Specify a goal's title when known. Review planned monthly savings, actual savings, remaining gap and the user's next action.",
  proposeFinancialMemory: "Offer to save stated financial details, goals, a monthly plan or a check-in only when the user explicitly asks. Existing goal updates require the same title and current total saved amount, not just last month's deposit. The user must review the proposal.",
};

const dated = new Set(["getExpenseBreakdown", "getSpendingTrend", "getSettlementHistory", "getUserFinancialSummary"]);
const profileTools = new Set(["getFinancialProfile", "getFinancialGoals", "proposeFinancialMemory"]);
const lookbackDays = [30, 90, 180, 365];
const defaultLookbackDays = 90;
const period = { days: { type: "integer", enum: lookbackDays, description: `Lookback; defaults to ${defaultLookbackDays} days.` } };
const profileSelection = { fields: { type: "array", items: { type: "string", enum: detailNames }, minItems: 1, maxItems: detailNames.length } };
const goalSelection = { title: { type: "string", maxLength: 80, description: "Exact saved title when known." } };
const schemaByType = { text: { type: "string", maxLength: 160 }, count: { type: "integer", minimum: 0, maximum: 30 },
  rate: { type: "number", minimum: 0, maximum: 100 }, money };
const proposalProperties = {
  details: { type: "object", properties: Object.fromEntries(detailNames.map(name => [name, schemaByType[detailTypes[name]]])) },
  goal: { type: "object", properties: { title: { type: "string" }, target: money, saved: money,
    months: { type: "integer", minimum: 1, maximum: 600 }, monthlyPlan: money, lastMonthSaved: money,
    reviewMonth: { type: "string", description: "Month being reviewed in YYYY-MM format." }, nextAction: { type: "string", maxLength: 160 },
  }, required: ["title", "target", "saved", "months"] },
};
const profileToolParameters = {
  getFinancialProfile: { properties: profileSelection, required: ["fields"] },
  getFinancialGoals: { properties: goalSelection },
  proposeFinancialMemory: { properties: proposalProperties },
};

const coreCalculators = ["calculateBudget", "calculateSavingsTimeline", "calculateEmergencyFund", "calculateLoanEMI",
  "calculateSIP", "calculateCompoundInterest", "calculateDebtRepayment"];
const budgetTools = ["calculateBudget", "calculateSavingsTimeline", "calculateSavingsImpact"];
const growthTools = ["projectWealthScenarios", "calculateSIP", "calculateCompoundInterest"];
const calculatorsByTopic = {
  fundamentals: ["calculateNetWorth", "calculateCompoundInterest", "calculateBudget", "projectWealthScenarios"],
  budget: budgetTools,
  saving: ["calculateSavingsImpact", "assessPurchaseAffordability", ...budgetTools],
  stability: ["calculateEmergencyFund", ...budgetTools],
  debt: ["compareDebtStrategies", "calculateLoanEMI", "calculateDebtRepayment", "assessPurchaseAffordability", "calculateBudget"],
  banking: ["calculateCompoundInterest", "calculateSavingsImpact"],
  investing: growthTools,
  wealth: [...growthTools, "calculateNetWorth", "calculateSavingsTimeline"],
  insurance: ["calculateBudget", "calculateEmergencyFund"],
  salary: ["calculateBudget", "allocateIncomeIncrease"],
  fraud: [],
  career: ["allocateIncomeIncrease", ...budgetTools, "calculateEmergencyFund"],
};

export function toolDeclarations({ memory, ledger, topicIds }) {
  const data = Object.entries(specs)
    .filter(([name]) => profileTools.has(name) ? memory : ledger)
    .map(([name, description]) => ({
      name,
      description,
      parametersJsonSchema: {
        type: "object",
        properties: dated.has(name) ? period : {},
        ...profileToolParameters[name],
      },
    }));
  const names = topicIds?.length ? [...new Set(topicIds.flatMap(id => calculatorsByTopic[id] ?? []))].slice(0, 8) : coreCalculators;
  return [...calculatorDeclarations.filter(tool => names.includes(tool.name)), ...data];
}

async function aggregateExpenses(groups, userId, since, bucket) {
  return Expense.aggregate([
    { $match: { group: { $in: groups }, "splits.user": userId, createdAt: { $gte: since } } },
    { $unwind: "$splits" },
    { $match: { "splits.user": userId } },
    { $group: { _id: bucket, paise: { $sum: { $round: [{ $multiply: ["$splits.amount", 100] }, 0] } }, count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]).option({ maxTimeMS: 2500 });
}

async function groupBalance(groups, userId) {
  const filter = { group: { $in: groups } };
  const [expenses, payments] = await Promise.all([
    Expense.find(filter).select("group paidBy splits.user splits.amount").limit(ledgerLimit + 1).maxTimeMS(2500).lean(),
    Settlement.find({ ...filter, ...confirmed }).select("group from to amount status").limit(ledgerLimit + 1).maxTimeMS(2500).lean(),
  ]);
  if (expenses.length > ledgerLimit || payments.length > ledgerLimit) return { error: "The ledger exceeds Finn's calculation limit. Use the dashboard for complete balances." };

  const buckets = new Map(groups.map(id => [String(id), { expenses: [], payments: [] }]));
  for (const expense of expenses) buckets.get(String(expense.group)).expenses.push(expense);
  for (const payment of payments) buckets.get(String(payment.group)).payments.push(payment);
  let pay = 0;
  let receive = 0;
  for (const { expenses: rows, payments: transfers } of buckets.values()) {
    const balance = computeBalances(rows, transfers)[String(userId)] || 0;
    pay += Math.max(0, -balance);
    receive += Math.max(0, balance);
  }
  return { groups: groups.length, toPay: rupees(pay), toReceive: rupees(receive), net: rupees(receive - pay) };
}

function totals(payments, id) {
  let sent = 0;
  let received = 0;
  for (const payment of payments) {
    if (String(payment.from) === id) sent += toPaise(payment.amount);
    if (String(payment.to) === id) received += toPaise(payment.amount);
  }
  return { count: payments.length, sent: rupees(sent), received: rupees(received) };
}

export async function runFinnTool(name, args, { id, verified, memory, ledger, propose, markPrivate }) {
  const calculator = runCalculator(name, args);
  if (calculator) return calculator;
  if (!Object.hasOwn(specs, name) || !Types.ObjectId.isValid(id)) return { error: "Tool is unavailable." };

  if (profileTools.has(name)) {
    if (!memory) return { error: "Financial memory is disabled." };
    const profile = await FinnProfile.findById(id).lean();
    if (!profile?.memory) return { error: "Financial memory is disabled." };
    if (name === "proposeFinancialMemory") {
      const proposal = normalizeProposal(args);
      if (proposal?.goal) {
        const existing = profile.goals?.find(goal => goal.title.toLowerCase() === proposal.goal.title.toLowerCase());
        if (existing) proposal.goal = { ...existing, ...proposal.goal };
      }
      return proposal && propose(proposal, profile.revision)
        ? { status: "Waiting for the user's review. Nothing was saved." } : { error: "No valid memory proposal was added." };
    }
    if (name === "getFinancialProfile") {
      const fields = args?.fields;
      if (!hasOnly(args, ["fields"]) || !Array.isArray(fields) || !fields.length
        || fields.length > detailNames.length || fields.some(field => !detailNames.includes(field))) {
        return { error: "Select the financial fields needed for this question." };
      }
      markPrivate();
      return { details: Object.fromEntries(Object.entries(profile.details ?? {}).filter(([field]) => fields.includes(field))) };
    }
    if (!hasOnly(args, ["title"]) || (args.title !== undefined && (typeof args.title !== "string" || args.title.length > 80))) {
      return { error: "Provide an optional saved goal title." };
    }
    markPrivate();
    const goals = (profile.goals ?? []).filter(goal => !args.title || goal.title.toLowerCase() === args.title.trim().toLowerCase());
    return { goals: goals.map(goal => {
      const remaining = Math.max(0, toPaise(goal.target) - toPaise(goal.saved));
      return { ...goal, remaining: rupees(remaining), requiredMonthly: rupees(Math.ceil(remaining / goal.months)),
        ...(goal.monthlyPlan !== undefined && goal.lastMonthSaved !== undefined && { lastMonthDifference: rupees(toPaise(goal.lastMonthSaved) - toPaise(goal.monthlyPlan)) }),
        ...(goal.lastMonthSaved > 0 && { monthsAtLastMonthPace: Math.ceil(remaining / toPaise(goal.lastMonthSaved)) }) };
    }) };
  }
  if (!ledger || !verified) return { error: "This reply has no permission to use Settl records." };
  if (!hasOnly(args, dated.has(name) ? ["days"] : []) || (args.days !== undefined && !lookbackDays.includes(args.days))) {
    return { error: "The requested parameters are not supported." };
  }
  if (!await FinnProfile.exists({ _id: id, ledger: true })) return { error: "Settl records permission was removed." };

  const userId = new Types.ObjectId(id);
  const currentGroups = await Group.find({ "members.user": userId, isDeleting: { $ne: true } })
    .select("_id").limit(groupLimit + 1).maxTimeMS(2500).lean();
  if (currentGroups.length > groupLimit) return { error: "Too many groups to calculate accurately in Finn. Use the dashboard for complete balances." };
  const groups = currentGroups.map(group => group._id);
  const days = args.days ?? defaultLookbackDays;
  const since = new Date(Date.now() - days * day);
  const info = { currency: "INR", source };
  markPrivate();

  if (name === "getGroupBalances") return { ...info, ...await groupBalance(groups, userId) };
  if (name === "getRecordedSpendingInsights") {
    const window = spendingWindow();
    const rows = await Expense.aggregate([
      { $match: { group: { $in: groups }, createdAt: { $gte: window.start, $lt: window.end },
        $or: [{ "splits.user": userId }, { paidBy: userId }] } },
      { $limit: ledgerLimit + 1 },
      { $project: { group: 1, createdAt: 1, category: 1, description: 1, amount: 1,
        paid: { $eq: ["$paidBy", userId] },
        share: { $sum: { $map: { input: { $filter: { input: "$splits", as: "entry", cond: { $eq: ["$$entry.user", userId] } } },
          as: "entry", in: "$$entry.amount" } } } } },
    ]).option({ maxTimeMS: 2500 });
    if (rows.length > ledgerLimit) return { error: "Too many recorded expenses for an accurate Finn spending review." };
    return { ...info, ...spendingInsights(rows, window) };
  }
  if (name === "getExpenseBreakdown" || name === "getSpendingTrend" || name === "getUserFinancialSummary") {
    const bucket = name === "getExpenseBreakdown" ? "$category" : name === "getSpendingTrend"
      ? { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: "Asia/Kolkata" } } : null;
    const rows = await aggregateExpenses(groups, userId, since, bucket);
    const expenses = rupees(rows.reduce((sum, row) => sum + row.paise, 0));
    if (name === "getUserFinancialSummary") return { ...info, days, expenses, ...await groupBalance(groups, userId) };
    return { ...info, days, expenses, shares: rows.map(row => ({ periodOrCategory: row._id ?? "other",
      amount: rupees(row.paise), expenseCount: row.count })) };
  }

  const scope = { group: { $in: groups }, $or: [{ from: userId }, { to: userId }] };
  const match = name === "getSettlementHistory" ? { $and: [scope, confirmed], updatedAt: { $gte: since } } : scope;
  const payments = await Settlement.find(match).select("group from to amount status createdAt")
    .limit(ledgerLimit + 1).maxTimeMS(2500).lean();
  if (payments.length > ledgerLimit) return { error: "Too many payments for this summary. Open Settle Up to review them." };
  if (name === "getSettlementHistory") return { ...info, days, dateBasis: "Last update", ...totals(payments, id) };
  const byGroup = new Map(groups.map(group => [String(group), []]));
  for (const payment of payments) byGroup.get(String(payment.group)).push(payment);
  const review = [...byGroup.values()].map(rows => splitUnconfirmedPayments(rows));
  const pending = review.flatMap(group => group.pending);
  const expired = review.flatMap(group => group.expired);
  return { ...info, pending: totals(pending, id), expired: totals(expired, id) };
}
