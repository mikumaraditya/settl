import assert from "node:assert/strict";
import { test } from "node:test";
import { runCalculator } from "../src/services/finn/calculators.js";
import { streamFinnReply } from "../src/services/finn/gemini.js";

test("Finn calculates INR budgets, savings, emergency funds and debt deterministically", () => {
  assert.equal(runCalculator("calculateBudget", { income: 30000, essentials: 14000, commitments: 2000, savings: 5000 }).remaining, 9000);
  const savings = runCalculator("calculateSavingsTimeline", { target: 60000, saved: 5000, months: 12, monthlySaving: 5000 });
  assert.equal(savings.requiredMonthlySaving, 4583.34);
  assert.equal(savings.monthsNeeded, 11);
  assert.equal(runCalculator("calculateEmergencyFund", { essentials: 12000, months: 3, saved: 12000 }).additionalSaving, 24000);
  assert.equal(runCalculator("calculateLoanEMI", { principal: 100000, annualRate: 12, months: 12 }).monthlyPayment, 8884.88);
  assert.equal(runCalculator("calculateLoanEMI", { principal: 12000, annualRate: 0, months: 12 }).monthlyPayment, 1000);
  assert.equal(runCalculator("calculateDebtRepayment", { principal: 1000, annualRate: 0, monthlyPayment: 300 }).months, 4);
  assert.match(runCalculator("calculateDebtRepayment", { principal: 10000, annualRate: 20, monthlyPayment: 100 }).error, /does not cover/);
});

test("investment calculations state assumptions and reject invalid inputs", () => {
  const input = { contribution: 1000, annualRate: 8, months: 12 };
  const { projectedValue, deposited, assumption } = runCalculator("calculateSIP", input);
  const monthly = (1.08 ** (1 / 12)) - 1;
  assert.equal(projectedValue, Math.round((1000 * .08 / monthly) * 100) / 100);
  assert.equal(deposited, 12000);
  assert.match(assumption, /not guaranteed/);
  assert.equal(runCalculator("calculateCompoundInterest", { principal: 10000, annualRate: 8, months: 24 }).projectedValue, 11664);
  assert.equal(runCalculator("calculateCompoundInterest", { principal: 10000, annualRate: -8, months: 12 }).projectedValue, 9200);
  assert.ok(runCalculator("calculateSIP", { ...input, contribution: 0.001 }).error);
  assert.ok(runCalculator("calculateSIP", { ...input, userId: "other" }).error);
  assert.ok(runCalculator("calculateLoanEMI", { principal: 5000, annualRate: 10, months: 0 }).error);
});

test("Gemini adapter streams text and responds to tool calls with original signatures", async () => {
  const config = [];
  const signature = { functionCall: { name: "calculateBudget", args: { income: 100, essentials: 50 }, id: "call-1" }, thoughtSignature: "opaque" };
  const chunkWith = parts => ({ candidates: [{ content: { parts } }] });
  const sdk = { models: { async *generateContentStream(request) {
    config.push(request);
    if (config.length === 1) yield chunkWith([signature]);
    else {
      yield chunkWith([{ thought: true, text: "internal" }, { text: "You have " }]);
      yield chunkWith([{ text: "₹50 left." }]);
    }
  } } };
  const output = [];
  const contents = [{ role: "user", parts: [{ text: "Help me budget ₹100" }] }];
  const result = await streamFinnReply({ sdk, model: "test", contents, tools: [],
    callTool: runCalculator, onDelta: text => output.push(text), signal: new AbortController().signal });
  assert.equal(result, "You have ₹50 left.");
  assert.equal(output.join(""), result);
  assert.deepEqual(config[1].contents[1].parts, [signature]);
  assert.equal(config[1].contents[2].parts[0].functionResponse.response.result.remaining, 50);
  assert.equal(config[1].contents[2].parts[0].functionResponse.id, "call-1");
});
