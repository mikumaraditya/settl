import { hasOnly, isMoney } from "./profile.js";

const paise = rupees => Math.round(rupees * 100);
const inr = value => {
  const amount = Math.round(value);
  if (!Number.isSafeInteger(amount)) throw new RangeError("Result exceeds the supported amount.");
  return amount / 100;
};

export const money = { type: "number", minimum: 0, maximum: 1_000_000_000, description: "Amount in INR, up to two decimal places." };
const months = { type: "integer", minimum: 1, maximum: 600 };
const rate = { type: "number", minimum: 0, maximum: 100, description: "Annual percentage, for example 8 for 8%." };
const assumedReturn = { ...rate, minimum: -99, description: "Effective annual return assumption as a percentage, for example -5 or 8." };
const debtLine = { type: "object", properties: { balance: money, annualRate: rate, minimum: money },
  required: ["balance", "annualRate", "minimum"] };
function valid(value, schema) {
  if (schema === money) return isMoney(value);
  if (schema.type === "array") return Array.isArray(value) && value.length >= schema.minItems
    && value.length <= schema.maxItems && value.every(item => valid(item, schema.items));
  if (schema.type === "object") return hasOnly(value, Object.keys(schema.properties))
    && schema.required.every(key => Object.hasOwn(value, key))
    && Object.entries(value).every(([key, item]) => valid(item, schema.properties[key]));
  return Number.isFinite(value) && value >= schema.minimum && value <= schema.maximum
    && (schema.type !== "integer" || Number.isInteger(value));
}
const projection = "Illustration with a constant assumed return before fees and taxes. Returns are not guaranteed.";

function debtSchedule(debts, monthlyBudget, priority) {
  const entries = debts.map((debt, index) => ({ ...debt, number: index + 1, balance: paise(debt.balance), minimum: paise(debt.minimum) }));
  const outstanding = () => entries.reduce((total, item) => total + item.balance, 0);
  let interest = 0;
  const payoffOrder = [];
  let term = 0;
  while (term < 600 && outstanding() > 0) {
    const active = entries.filter(item => item.balance > 0).sort(priority);
    let remaining = monthlyBudget;
    term++;
    for (const item of active) {
      const charge = Math.round(item.balance * item.annualRate / 1200);
      interest += charge;
      item.balance += charge;
      const paid = Math.min(item.minimum, item.balance);
      item.balance -= paid;
      remaining -= paid;
    }
    for (const item of active) {
      const paid = Math.min(remaining, item.balance);
      item.balance -= paid;
      remaining -= paid;
      if (item.balance === 0) payoffOrder.push({ debtNumber: item.number, month: term });
    }
  }
  const remaining = outstanding();
  return { paidOff: remaining === 0, months: term, interest: inr(interest), remaining: inr(remaining), payoffOrder };
}

const calculators = {
  calculateBudget: {
    description: "Compare monthly income against essentials, commitments, savings and discretionary spending.",
    properties: { income: money, essentials: money, commitments: money, savings: money, discretionary: money },
    required: ["income", "essentials"],
    run({ income, essentials, commitments = 0, savings = 0, discretionary = 0 }) {
      const required = paise(essentials) + paise(commitments);
      const recurringCosts = required + paise(discretionary);
      const planned = recurringCosts + paise(savings);
      const remaining = paise(income) - planned;
      return { income, essentials, commitments, savings, discretionary, planned: inr(planned), remaining: inr(remaining),
        essentialShortfall: inr(Math.max(0, required - paise(income))), beforeSavings: inr(paise(income) - recurringCosts),
        feasibleAnnualSaving: remaining >= 0 ? inr(paise(savings) * 12) : null,
        plannedSavingRate: income > 0 && remaining >= 0 ? Math.round(savings / income * 10000) / 100 : null };
    },
  },
  calculateSavingsTimeline: {
    description: "Find the monthly saving needed to reach a goal or the months needed at a chosen monthly saving.",
    properties: { target: money, saved: money, months, monthlySaving: money },
    required: ["target"],
    run({ target, saved = 0, months: term, monthlySaving }) {
      if (!term && !(monthlySaving > 0)) throw new RangeError("Provide months or a positive monthly saving.");
      const remaining = Math.max(0, paise(target) - paise(saved));
      return { remaining: inr(remaining),
        ...(term && { requiredMonthlySaving: inr(Math.ceil(remaining / term)) }),
        ...(monthlySaving > 0 && { monthsNeeded: Math.ceil(remaining / paise(monthlySaving)) }),
        assumption: "No interest or investment returns." };
    },
  },
  calculateEmergencyFund: {
    description: "Estimate an emergency fund for a user-selected number of months of essential expenses.",
    properties: { essentials: money, months, saved: money },
    required: ["essentials", "months"],
    run({ essentials, months: term, saved = 0 }) {
      const target = paise(essentials) * term;
      return { target: inr(target), additionalSaving: inr(Math.max(0, target - paise(saved))), months: term };
    },
  },
  calculateLoanEMI: {
    description: "Estimate the monthly payment and total interest for a fixed-rate reducing-balance loan.",
    properties: { principal: money, annualRate: rate, months },
    required: ["principal", "annualRate", "months"],
    run({ principal, annualRate, months: term }) {
      const monthly = annualRate / 1200;
      const payment = monthly ? paise(principal) * monthly / -Math.expm1(-term * Math.log1p(monthly)) : paise(principal) / term;
      return { monthlyPayment: inr(payment), totalPaid: inr(payment * term), interest: inr(payment * term - paise(principal)),
        assumption: "Fixed rate, monthly repayments, no fees or prepayments. The lender's final installment may differ." };
    },
  },
  calculateSIP: {
    description: "Illustrate monthly investing with contributions at the end of each month.",
    properties: { contribution: money, annualRate: assumedReturn, months },
    required: ["contribution", "annualRate", "months"],
    run({ contribution, annualRate, months: term }) {
      const monthly = Math.expm1(Math.log1p(annualRate / 100) / 12);
      const value = paise(contribution) * (monthly ? Math.expm1(term * Math.log1p(monthly)) / monthly : term);
      const deposited = paise(contribution) * term;
      return { deposited: inr(deposited), projectedValue: inr(value), projectedGain: inr(value - deposited), assumption: projection };
    },
  },
  calculateCompoundInterest: {
    description: "Illustrate the growth of a lump sum using an effective annual return and no additional contributions.",
    properties: { principal: money, annualRate: assumedReturn, months },
    required: ["principal", "annualRate", "months"],
    run({ principal, annualRate, months: term }) {
      const value = paise(principal) * Math.exp(Math.log1p(annualRate / 100) * term / 12);
      return { projectedValue: inr(value), projectedGain: inr(value - paise(principal)), assumption: projection };
    },
  },
  calculateDebtRepayment: {
    description: "Estimate the payoff time for one debt with a fixed monthly payment.",
    properties: { principal: money, annualRate: rate, monthlyPayment: money },
    required: ["principal", "annualRate", "monthlyPayment"],
    run({ principal, annualRate, monthlyPayment }) {
      let balance = paise(principal);
      const payment = paise(monthlyPayment);
      if (balance > 0 && payment <= Math.round(balance * annualRate / 1200)) return { error: "The payment does not cover monthly interest and reduce the balance." };
      let term = 0;
      let interest = 0;
      while (balance > 0 && term < 600) {
        const charge = Math.round(balance * annualRate / 1200);
        interest += charge;
        balance = Math.max(0, balance + charge - payment);
        term++;
      }
      if (balance > 0) return { error: "The remaining balance exceeds the 50-year projection window.", remaining: inr(balance) };
      return { months: term, interest: inr(interest), totalPaid: inr(paise(principal) + interest),
        assumption: "Fixed rate and payment, monthly interest, no fees or new borrowing." };
    },
  },
  compareDebtStrategies: {
    description: "Compare avalanche (highest interest first) and snowball (smallest balance first). Supply each debt's balance, contractual annual interest and fixed monthly minimum, and the same affordable total monthly budget for both.",
    properties: { debts: { type: "array", items: debtLine, minItems: 1, maxItems: 8 }, monthlyBudget: money },
    required: ["debts", "monthlyBudget"],
    run({ debts, monthlyBudget }) {
      const active = debts.filter(debt => debt.balance > 0);
      const budget = paise(monthlyBudget);
      const minimums = active.reduce((total, debt) => total + paise(debt.minimum), 0);
      if (budget < minimums || (active.length && !budget)) return { error: "The monthly budget does not cover the required minimum payments.", minimums: inr(minimums) };
      const avalanche = debtSchedule(debts, budget, (a, b) => b.annualRate - a.annualRate || a.balance - b.balance || a.number - b.number);
      const snowball = debtSchedule(debts, budget, (a, b) => a.balance - b.balance || b.annualRate - a.annualRate || a.number - b.number);
      return { avalanche, snowball, ...(avalanche.paidOff && snowball.paidOff && {
        avalancheInterestDifference: inr(paise(snowball.interest) - paise(avalanche.interest)),
      }), assumption: "Fixed contractual rates and minimums, monthly interest rounded to paise, no new borrowing, fees or prepayment charges. Projection stops after 600 months." };
    },
  },
  calculateSavingsImpact: {
    description: "Calculate annual saving from a recurring spending change, including an optional switching cost or an annual price difference.",
    properties: { monthlyBefore: money, monthlyAfter: money, oneTimeCost: money, annualCostDifference: money },
    required: ["monthlyBefore", "monthlyAfter"],
    run({ monthlyBefore, monthlyAfter, oneTimeCost = 0, annualCostDifference = 0 }) {
      const monthly = paise(monthlyBefore) - paise(monthlyAfter);
      const annual = monthly * 12 + paise(annualCostDifference);
      return { monthlySaving: inr(monthly), annualSaving: inr(annual), firstYearSaving: inr(annual - paise(oneTimeCost)),
        assumption: "The monthly change lasts for a full year. Annual cost difference is an additional annual cost avoided. No returns included." };
    },
  },
  calculateNetWorth: {
    description: "Subtract total liabilities from total assets on the same date. Optional liquid assets are included in total assets.",
    properties: { assets: money, liabilities: money, liquidAssets: money },
    required: ["assets", "liabilities"],
    run({ assets, liabilities, liquidAssets }) {
      if (liquidAssets > assets) return { error: "Liquid assets cannot exceed total assets." };
      return { assets, liabilities, netWorth: inr(paise(assets) - paise(liabilities)), ...(liquidAssets !== undefined && { liquidAssets }) };
    },
  },
  assessPurchaseAffordability: {
    description: "Compare paying now, saving first, or an optional EMI using cash, a protected cash reserve, existing monthly surplus after other commitments, and new recurring ownership costs.",
    properties: { price: money, upfrontFees: money, liquidSavings: money, protectedReserve: money,
      monthlySurplus: { ...money, minimum: -1_000_000_000 }, ongoingMonthlyCost: money, emi: money, financedUpfront: money },
    required: ["price", "liquidSavings", "protectedReserve", "monthlySurplus"],
    run({ price, upfrontFees = 0, liquidSavings, protectedReserve, monthlySurplus, ongoingMonthlyCost = 0, emi, financedUpfront }) {
      if (Math.abs(monthlySurplus * 100 - paise(monthlySurplus)) >= 0.0001) throw new RangeError("Use at most two decimal places for monthly surplus.");
      const cost = paise(price) + paise(upfrontFees);
      const afterReserve = paise(liquidSavings) - paise(protectedReserve);
      const gap = Math.max(0, cost - afterReserve);
      const surplus = paise(monthlySurplus);
      const ownershipSlack = surplus - paise(ongoingMonthlyCost);
      return { upfrontCost: inr(cost), cashAboveReserve: inr(afterReserve), cashPurchaseShortfall: inr(gap),
        monthlyLeftAfterOwnership: inr(ownershipSlack),
        monthsToSave: gap === 0 ? 0 : surplus > 0 ? Math.ceil(gap / surplus) : null,
        ...(emi !== undefined && { monthlyLeftWithEmi: inr(ownershipSlack - paise(emi)) }),
        ...(financedUpfront !== undefined && { financedUpfrontShortfall: inr(Math.max(0, paise(financedUpfront) - afterReserve)) }),
        assumption: "Monthly surplus is before this purchase and after other commitments. No returns or price change while saving. Positive slack does not guarantee affordability." };
    },
  },
  allocateIncomeIncrease: {
    description: "Find the usable take-home increment after new recurring costs and check the user's chosen allocations to reserves, debt, goals and spending.",
    properties: { previousTakeHome: money, newTakeHome: money, newMonthlyCosts: money,
      buffer: money, debt: money, goals: money, additionalSpending: money },
    required: ["previousTakeHome", "newTakeHome"],
    run({ previousTakeHome, newTakeHome, newMonthlyCosts = 0, buffer = 0, debt = 0, goals = 0, additionalSpending = 0 }) {
      const usable = paise(newTakeHome) - paise(previousTakeHome) - paise(newMonthlyCosts);
      const allocation = [buffer, debt, goals, additionalSpending].reduce((total, value) => total + paise(value), 0);
      return { monthlyIncrementAfterNewCosts: inr(usable), allocated: inr(allocation), unallocated: inr(usable - allocation) };
    },
  },
  projectWealthScenarios: {
    description: "Compare one to three illustrative gross annual return assumptions with monthly contributions, asset fees and inflation. An optional goalCostToday estimates the future price of a goal.",
    properties: { initial: money, monthlyContribution: money, months, inflation: rate,
      annualFee: { ...rate, maximum: 20 }, grossReturns: { type: "array", items: assumedReturn, minItems: 1, maxItems: 3 }, goalCostToday: money },
    required: ["months", "inflation", "grossReturns"],
    run({ initial = 0, monthlyContribution = 0, months: term, inflation, annualFee = 0, grossReturns, goalCostToday }) {
      const inflationFactor = (1 + inflation / 100) ** (term / 12);
      const value = annualFactor => {
        const monthlyLog = Math.log(annualFactor) / 12;
        const growth = Math.exp(term * monthlyLog);
        const annuity = monthlyLog ? Math.expm1(term * monthlyLog) / Math.expm1(monthlyLog) : term;
        return paise(initial) * growth + paise(monthlyContribution) * annuity;
      };
      const scenarios = grossReturns.slice().sort((a, b) => a - b).map(grossReturn => {
        const gross = 1 + grossReturn / 100;
        const nominal = value(gross * (1 - annualFee / 100));
        return { grossReturn, nominal: inr(nominal), inTodaysMoney: inr(nominal / inflationFactor), feeImpact: inr(value(gross) - nominal) };
      });
      return { contributions: inr(paise(initial) + paise(monthlyContribution) * term), inflation, annualFee, scenarios,
        ...(goalCostToday !== undefined && { futureGoalCost: inr(paise(goalCostToday) * inflationFactor) }),
        assumption: "Constant effective annual returns, fees and inflation. Contributions occur at month end; fees reduce the annual growth factor. Taxes and other charges are excluded. Returns are not guaranteed." };
    },
  },
};

export const calculatorDeclarations = Object.entries(calculators).map(([name, { description, properties, required }]) => ({
  name, description, parametersJsonSchema: { type: "object", properties, required },
}));

export function runCalculator(name, args) {
  if (!Object.hasOwn(calculators, name)) return null;
  const { properties, required, run } = calculators[name];
  if (!valid(args, { type: "object", properties, required })) return { error: "Provide the required valid inputs." };
  try {
    return { currency: "INR", ...run(args) };
  } catch (error) {
    if (error instanceof RangeError) return { error: error.message };
    throw error;
  }
}
