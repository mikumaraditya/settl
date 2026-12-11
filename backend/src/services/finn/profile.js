const amounts = ["monthlyIncome", "essentialExpenses", "savings", "debt", "monthlyCommitments", "monthlyDiscretionary"];
const labels = ["occupation", "concerns", "knowledge", "incomeStability", "riskTolerance", "riskCapacity"];
export const detailTypes = { ...Object.fromEntries(amounts.map(name => [name, "money"])),
  ...Object.fromEntries(labels.map(name => [name, "text"])), dependents: "count", debtAnnualRate: "rate" };
export const detailNames = Object.keys(detailTypes);
const maxAmount = 1_000_000_000;

export const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const hasOnly = (object, keys) => isObject(object) && Object.keys(object).every(key => keys.includes(key));
export const isMoney = value => Number.isFinite(value) && value >= 0 && value <= maxAmount
  && Math.abs(value * 100 - Math.round(value * 100)) < 0.0001;

// Reject common credential and card formats before any content is saved or sent.
export function includesCredential(text) {
  return /\b(?:otp|(?:upi|(?:debit|credit)\s+card|atm)\s+pin|cvv)\s*(?:is\s+|[:=]\s*)?\d{3,8}\b/iu.test(text)
    || /\b(?:password|internet banking (?:login|username)|api key)\s*(?:is\s+|[:=]\s*)\S{4,}/iu.test(text)
    || /\b(?:\d[ -]?){12,18}\d\b/u.test(text);
}

const shortText = (value, maxLength) => typeof value === "string" && value.trim().length > 0
  && value.trim().length <= maxLength && !includesCredential(value);

export function normalizeDetails(details) {
  if (!hasOnly(details, detailNames)) return null;
  const result = {};
  for (const [key, value] of Object.entries(details)) {
    if (value === null || value === "") continue;
    if (amounts.includes(key) && isMoney(value)) result[key] = value;
    else if (key === "dependents" && Number.isInteger(value) && value >= 0 && value <= 30) result[key] = value;
    else if (key === "debtAnnualRate" && Number.isFinite(value) && value >= 0 && value <= 100) result[key] = value;
    else if (labels.includes(key) && shortText(value, 160)) result[key] = value.trim();
    else return null;
  }
  return result;
}

export function normalizeGoal(goal) {
  if (!hasOnly(goal, ["title", "target", "saved", "months", "monthlyPlan", "lastMonthSaved", "reviewMonth", "nextAction"]) || !shortText(goal.title, 80)
    || !isMoney(goal.target) || goal.target === 0 || !isMoney(goal.saved)
    || !Number.isInteger(goal.months) || goal.months < 1 || goal.months > 600) return null;
  const result = { title: goal.title.trim(), target: goal.target, saved: goal.saved, months: goal.months };
  for (const key of ["monthlyPlan", "lastMonthSaved"]) {
    if (goal[key] === undefined || goal[key] === "") continue;
    if (!isMoney(goal[key])) return null;
    result[key] = goal[key];
  }
  if (goal.reviewMonth !== undefined && goal.reviewMonth !== "") {
    if (typeof goal.reviewMonth !== "string" || !/^20\d{2}-(0[1-9]|1[0-2])$/.test(goal.reviewMonth)) return null;
    result.reviewMonth = goal.reviewMonth;
  }
  if (goal.nextAction !== undefined && goal.nextAction !== "") {
    if (!shortText(goal.nextAction, 160)) return null;
    result.nextAction = goal.nextAction.trim();
  }
  return result;
}

export function normalizeGoals(goals) {
  if (!Array.isArray(goals) || goals.length > 8) return null;
  const normalized = goals.map(normalizeGoal);
  if (normalized.some(goal => !goal)
    || new Set(normalized.map(goal => goal.title.toLowerCase())).size !== normalized.length) return null;
  return normalized;
}

export const normalizeProposal = args => {
  if (!hasOnly(args, ["details", "goal"])) return null;
  const details = normalizeDetails(args.details ?? {});
  const goal = args.goal === undefined ? null : normalizeGoal(args.goal);
  if (!details || (args.goal !== undefined && !goal) || (!Object.keys(details).length && !goal)) return null;
  return { details, ...(goal && { goal }) };
};
