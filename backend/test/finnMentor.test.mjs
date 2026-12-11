import assert from "node:assert/strict";
import { test } from "node:test";
import { lessons, sources } from "../src/services/finn/knowledge/library.js";
import { prepareFinnKnowledge, retrieveFinnKnowledge, finnReferenceLinks, maxKnowledgeChars, maxLessons } from "../src/services/finn/knowledge/retrieval.js";
import { runCalculator } from "../src/services/finn/calculators.js";
import { spendingInsights, spendingWindow } from "../src/services/finn/spendingInsights.js";
import { normalizeGoal } from "../src/services/finn/profile.js";
import { toolDeclarations } from "../src/services/finn/tools.js";
import { finnSafetyReply } from "../src/services/finn/safety.js";
import { mentorScenarios } from "./fixtures/finnMentorScenarios.mjs";

test("all twelve lessons have registered sources and the mentor scenarios retrieve bounded context", () => {
  assert.equal(lessons.length, 12);
  for (const lesson of lessons) {
    assert.ok(lesson.references.every(id => Object.hasOwn(sources, id)));
    assert.match(lesson.reviewed, /^\d{4}-\d{2}-\d{2}$/);
  }
  for (const { id, prompt, topics } of mentorScenarios) {
    const result = retrieveFinnKnowledge(prompt);
    const ids = result.map(item => item.id);
    assert.ok(topics.every(topic => ids.includes(topic)), id + ": " + ids.join(", "));
    assert.ok(ids.length <= maxLessons);
    const context = prepareFinnKnowledge(prompt);
    assert.ok(context.instruction.length <= maxKnowledgeChars);
    assert.ok(finnReferenceLinks(context.sourceIds).every(reference => new URL(reference.url).protocol === "https:"));
  }
  assert.deepEqual(retrieveFinnKnowledge("Explain recursion in JavaScript."), []);
  assert.equal(retrieveFinnKnowledge("What about that?", "How can I build an emergency fund?")[0].id, "stability");
  assert.equal(retrieveFinnKnowledge("म्यूचुअल फंड क्या है?")[0].id, "investing");
  assert.deepEqual(finnReferenceLinks(["unregistered", "__proto__"]), []);
});

test("topic focus limits calculator declarations without widening privacy permissions", () => {
  const debt = toolDeclarations({ memory: false, ledger: false, topicIds: ["debt"] }).map(tool => tool.name);
  assert.ok(debt.includes("compareDebtStrategies"));
  assert.ok(!debt.includes("projectWealthScenarios") && !debt.some(name => name.startsWith("get")));
  assert.deepEqual(toolDeclarations({ memory: false, ledger: false, topicIds: ["fraud"] }), []);
  const allowed = toolDeclarations({ memory: true, ledger: true, topicIds: ["saving"] }).map(tool => tool.name);
  assert.ok(allowed.includes("getRecordedSpendingInsights") && allowed.includes("getFinancialGoals"));
});

test("budget, spending savings, purchases and salary increments preserve cash shortfalls", () => {
  const budget = runCalculator("calculateBudget", { income: 18000, essentials: 19000, commitments: 2000, savings: 1000 });
  assert.equal(budget.essentialShortfall, 3000);
  assert.equal(budget.feasibleAnnualSaving, null);
  assert.equal(budget.plannedSavingRate, null);
  assert.equal(runCalculator("calculateBudget", { income: 25000, essentials: 12000, commitments: 5000, savings: 3000 }).plannedSavingRate, 12);
  assert.equal(runCalculator("calculateSavingsImpact", { monthlyBefore: 2000, monthlyAfter: 1500, oneTimeCost: 900 }).firstYearSaving, 5100);
  assert.equal(runCalculator("calculateNetWorth", { assets: 15000, liabilities: 20000 }).netWorth, -5000);
  const purchase = runCalculator("assessPurchaseAffordability", { price: 60000, liquidSavings: 35000, protectedReserve: 20000,
    monthlySurplus: 7500, ongoingMonthlyCost: 200, emi: 7500 });
  assert.equal(purchase.cashPurchaseShortfall, 45000);
  assert.equal(purchase.monthsToSave, 6);
  assert.equal(purchase.monthlyLeftWithEmi, -200);
  assert.equal(runCalculator("assessPurchaseAffordability", { price: 1000, liquidSavings: 1000, protectedReserve: 1000, monthlySurplus: -100 }).monthsToSave, null);
  assert.equal(runCalculator("allocateIncomeIncrease", { previousTakeHome: 30000, newTakeHome: 36000, newMonthlyCosts: 1000, goals: 2500 }).unallocated, 2500);
});

test("debt strategies preserve minimums and model interest and order", () => {
  const debts = [{ balance: 1000, annualRate: 0, minimum: 100 }, { balance: 2000, annualRate: 12, minimum: 100 }];
  const result = runCalculator("compareDebtStrategies", { debts, monthlyBudget: 1000 });
  assert.equal(result.avalanche.interest, 33.51);
  assert.equal(result.snowball.interest, 50.09);
  assert.equal(result.avalancheInterestDifference, 16.58);
  assert.equal(result.avalanche.payoffOrder[0].debtNumber, 2);
  assert.equal(result.snowball.payoffOrder[0].debtNumber, 1);
  assert.match(runCalculator("compareDebtStrategies", { debts, monthlyBudget: 150 }).error, /required minimum/);
  assert.ok(runCalculator("compareDebtStrategies", { debts: [{ ...debts[0], owner: "someone else" }], monthlyBudget: 100 }).error);
});

test("wealth scenarios separate fee impact, real value and inflated goal price", () => {
  const result = runCalculator("projectWealthScenarios", { initial: 10000, months: 12, inflation: 5,
    annualFee: 1, grossReturns: [10, 0, 6], goalCostToday: 60000 });
  assert.equal(result.futureGoalCost, 63000);
  assert.deepEqual(result.scenarios[1], { grossReturn: 6, nominal: 10494, inTodaysMoney: 9994.29, feeImpact: 106 });
  assert.ok(result.scenarios[0].nominal < result.contributions);
  assert.match(result.assumption, /not guaranteed/);
});

test("recorded shares use completed IST months, identify patterns and omit labels", () => {
  const window = spendingWindow(Date.parse("2026-12-10T10:00:00Z"));
  assert.deepEqual(window.months, ["2026-09", "2026-10", "2026-11"]);
  assert.equal(window.end.toISOString(), "2026-11-30T18:30:00.000Z");
  const line = (createdAt, share, amount = share, paid = false) => ({
    description: "private recurring labels", group: "private id", category: "food", createdAt: new Date(createdAt), share, amount, paid,
  });
  const result = spendingInsights([
    line("2026-10-15", 100), line("2026-11-15", 100), line("2026-10-10", 100), line("2026-11-20", 100),
    line("2026-11-22", 400, 650, true), line("2026-11-26", 0, 50, true), line("2026-11-30T18:30:00Z", 500),
  ], window);
  assert.equal(result.months.at(-1).recordedShare, 600);
  assert.equal(result.months.at(-1).advancedForOthers, 300);
  assert.equal(result.categoryChanges[0].change, 400);
  assert.equal(result.recurringSignals[0].averageMonthlyShare, 400);
  assert.equal(result.unusuallyLargeShares[0].typicalMedian, 100);
  assert.ok(!JSON.stringify(result).includes("private"));
});

test("progress check-ins preserve legacy goals and reject invalid or credential-like notes", () => {
  const base = { title: "Laptop", target: 60000, saved: 10000, months: 12 };
  assert.deepEqual(normalizeGoal(base), base);
  assert.equal(normalizeGoal({ ...base, monthlyPlan: 3000, lastMonthSaved: 0, reviewMonth: "2026-11" }).lastMonthSaved, 0);
  assert.equal(normalizeGoal({ ...base, reviewMonth: "2026-13" }), null);
  assert.equal(normalizeGoal({ ...base, nextAction: "My UPI PIN is 1234" }), null);
});

test("urgent UPI receiving scams get actionable guidance without a model response", () => {
  const { prompt } = mentorScenarios.find(scenario => scenario.id === "fraud");
  assert.match(finnSafetyReply(prompt), /contact your bank now/i);
  assert.match(finnSafetyReply(prompt), /even if you see no debit/);
  assert.match(finnSafetyReply(prompt), /\b1930\b/);
  assert.equal(finnSafetyReply("How do I view my balance in a UPI app using a PIN?"), "");
});
