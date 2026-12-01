// Returns the ISO week-year/week key (e.g. 2020-W53), handling year boundaries.
export function getIsoWeekKey(date = new Date()) {
  const source = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(source.getTime())) throw new TypeError("Invalid date for ISO week key");
  const utcDate = new Date(Date.UTC(source.getUTCFullYear(), source.getUTCMonth(), source.getUTCDate()));
  utcDate.setUTCDate(utcDate.getUTCDate() + 4 - (utcDate.getUTCDay() || 7));
  const isoYear = utcDate.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const week = Math.ceil(((utcDate - yearStart) / 86400000 + 1) / 7);
  return `${isoYear}-W${String(week).padStart(2, "0")}`;
}

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

const getPenaltyForOverdueDays = (overdueDays) => {
  if (!Number.isFinite(overdueDays) || overdueDays <= 0) return 0;
  if (overdueDays <= 3) return overdueDays === 1 ? 1 : 2;
  if (overdueDays <= 7) return 3;
  if (overdueDays <= 15) return 7;
  if (overdueDays <= 30) return 12;
  if (overdueDays <= 60) return 20;
  return 30;
};

// During the grace period, penalties are lighter (1, 2, 2 points). After Day 3,
// the regular overdue tiers apply. Multiple schedules combine with diminishing
// impact, and the aggregate deduction is capped at 30 points.
export function calculateOverduePenaltyPoints(overdueCommitments = []) {
  const individualPenalties = (Array.isArray(overdueCommitments) ? overdueCommitments : [])
    .map((commitment) => getPenaltyForOverdueDays(commitment?.overdueDays))
    .filter((points) => points > 0)
    .sort((a, b) => b - a);
  const diminishingMultipliers = [1, 0.5, 0.25];
  const combined = individualPenalties.reduce((sum, points, index) => {
    const multiplier = diminishingMultipliers[index] ?? 0.125;
    return sum + points * multiplier;
  }, 0);
  return Math.min(30, Math.round(combined));
}

// Upfront recognition is a small additive bonus: +1 per qualifying expense, capped at 5.
export function calculateUpfrontContributionBonus(expenses = [], userId = null) {
  if (!Array.isArray(expenses)) return 0;
  const userKey = userId == null ? null : String(userId);
  const qualifyingCount = expenses.filter((expense) => {
    const payerId = expense?.paidBy?._id?.toString?.() || expense?.paidBy?.toString?.();
    const isPayer = expense?.isPaidByUser === true || (userKey !== null && payerId === userKey);
    if (!isPayer || !Array.isArray(expense?.splits)) return false;
    const otherSplits = expense.splits.filter((split) => {
      const splitUserId = split?.user?._id?.toString?.() || split?.user?.toString?.();
      return splitUserId && (payerId ? splitUserId !== payerId : split.paid !== true) && Number(split.amount) > 0;
    });
    return otherSplits.length > 0 && otherSplits.every((split) => split.acknowledged === true);
  }).length;
  return Math.min(5, qualifyingCount);
}

export function computeMentorReport(settlements = [], personalExpenses = [], rejections = [], overdueCommitments = [], referenceDate = new Date()) {
  // Ignore malformed timestamps so invalid records cannot crash monthly bucketing
  // or silently receive full recency credit in Trust Score calculations.
  const hasValidCreatedAt = (record) => record?.createdAt != null && !Number.isNaN(new Date(record.createdAt).getTime());
  settlements = settlements.filter(hasValidCreatedAt);
  personalExpenses = personalExpenses.filter(hasValidCreatedAt);
  rejections = rejections.filter(hasValidCreatedAt);
  // Cancelled/rejected requests are audit records, not repayment activity.
  const eligibleSettlements = settlements.filter((s) => s.status !== "cancelled" && s.status !== "rejected");

  // Recency and monthly weighting must age against the actual current/reference date,
  // not the newest transaction in a user's history.
  const refDate = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const getSettlementAgeDays = (settlement) =>
    Math.max(0, (refDate - new Date(settlement.createdAt)) / 864e5);

  // A fresh pending request is inside its neutral grace period: it is neither
  // a successful repayment nor a failure yet. Only confirmed payments and
  // unresolved/expired requests that have matured are assessed for follow-through.
  const assessedSettlements = eligibleSettlements.filter((settlement) => (
    !settlement.status ||
    settlement.status === "confirmed" ||
    settlement.status !== "pending" ||
    getSettlementAgeDays(settlement) >= 3
  ));

  const hasSettlements = eligibleSettlements.length >= 1;
  let followThrough = 0;
  let settlementInitiative = 0;
  let averageInitiativeHours = 14 * 24;

  if (hasSettlements) {
    // 2. Follow-Through: confirmed settlements / total settlements, weighted by recency & staleness.
    //
    // Interaction of Recency Weight and Staleness Credit:
    // - Recency weighting (weight: 1.0 / 0.5 / 0.2) controls the MAGNITUDE of a transaction's overall impact on the followThrough rating.
    // - Staleness credit (credit: 1.0 -> 0.0) controls the VALUE/CREDIT of unconfirmed settlements based on how long they have been pending.
    //
    // These two axes compose without double-discounting anomalies:
    // For example, if a settlement is 100 days old and still pending:
    // - Recency weight is 0.2 (low overall impact).
    // - Staleness credit factor is 0.0 (treated as fully unconfirmed/unpaid).
    // - Contribution to total sum is 0.2, and to confirmed sum is 0.2 * 0 = 0.
    // This correctly drags the score down, but because its recency weight is small (0.2), it has a smaller drag on the ratio than a fresh unconfirmed settlement.
    // This allows old behavior to decay gracefully while still correctly penalizing unresolved status.
    let weightedConfirmedSum = 0;
    let weightedTotalSum = 0;

    assessedSettlements.forEach((s) => {
      const ageDays = getSettlementAgeDays(s);
      
      // A. Recency weight:
      let weight = 1.0;
      if (ageDays > 90) {
        weight = 0.2;
      } else if (ageDays > 30) {
        weight = 0.5;
      }

      // B. Staleness credit factor for assessed repayment outcomes:
      // - Confirmed: 100% credit
      // - Pending < 3 days: excluded until receiver confirmation or grace-period expiry
      // - Pending 3-14 days: scales linearly from 100% down to 0% credit
      // - Pending > 14 days / expired: 0% credit (full penalty)
      let credit;
      const isConfirmed = !s.status || s.status === "confirmed";
      if (isConfirmed) {
        credit = 1.0;
      } else if (s.status === "expired") {
        credit = 0.0;
      } else if (s.status === "pending" && ageDays < 3) {
        // Defensive guard: fresh pending rows are filtered before this loop.
        return;
      } else if (ageDays <= 14) {
        credit = Math.max(0, 1.0 - (ageDays - 3) / 11);
      } else {
        credit = 0.0;
      }

      weightedTotalSum += weight;
      weightedConfirmedSum += weight * credit;
    });

    // No matured/confirmed repayment outcomes means no follow-through evidence.
    followThrough = weightedTotalSum > 0 ? (weightedConfirmedSum / weightedTotalSum) * 100 : 0;

    // 3. Settlement Initiative: average time between a group's prior expense and the settlement request
    // Recency weighted similarly to followThrough.
    let weightedGapSum = 0;
    let weightedInitiativeSum = 0;

    eligibleSettlements.forEach((s) => {
      const settlementGroup = s.group ? s.group.toString() : "";
      const settlementTime = new Date(s.createdAt);

      // Find prior expenses in the same group (created at or before the settlement)
      const priorExpenses = personalExpenses.filter((e) => {
        const expenseGroup = e.group ? e.group.toString() : "";
        return expenseGroup === settlementGroup && new Date(e.createdAt) <= settlementTime;
      });

      if (priorExpenses.length > 0) {
        // Find most recent prior expense
        const mostRecentExpense = priorExpenses.reduce((latest, current) => {
          return new Date(current.createdAt) > new Date(latest.createdAt) ? current : latest;
        }, priorExpenses[0]);

        const gapHours = Math.max(0, (settlementTime - new Date(mostRecentExpense.createdAt)) / 36e5);

        // Recency weight for this settlement
        const ageDays = Math.max(0, (refDate - settlementTime) / 864e5);
        let weight = 1.0;
        if (ageDays > 90) {
          weight = 0.2;
        } else if (ageDays > 30) {
          weight = 0.5;
        }

        weightedGapSum += weight * gapHours;
        weightedInitiativeSum += weight;
      }
    });

    if (weightedInitiativeSum > 0) {
      averageInitiativeHours = weightedGapSum / weightedInitiativeSum;
      settlementInitiative = clamp(100 - (averageInitiativeHours / (14 * 24)) * 100, 0, 100);
    } else {
      // Handle edge case where no prior expense exists in any group cleanly (default to 100)
      settlementInitiative = 100;
      averageInitiativeHours = 0;
    }
  }

  // 4. Spending Consistency: recency-weighted monthly variance
  // Expense buckets are UTC month strings, so recency weights must use UTC too.
  const refYear = refDate.getUTCFullYear();
  const refMonth = refDate.getUTCMonth();

  const monthlyTotals = {};
  let equalSplitCount = 0;
  let unequalSplitCount = 0;

  personalExpenses.forEach((expense) => {
    // Only count expenses where user has a personal split share for consistency variance
    if (expense.personalShare <= 0) return;

    const month = new Date(expense.createdAt).toISOString().slice(0, 7);
    const isEqual = !expense.splitType || expense.splitType === "equal";
    
    if (isEqual) {
      equalSplitCount++;
    } else {
      unequalSplitCount++;
    }

    // Weight equal splits at 0.5x (mostly reflect group spending choices), and exact/percentage at 1.0x (reflect direct individual behavior)
    const splitWeight = isEqual ? 0.5 : 1.0;
    const weightedShare = expense.personalShare * splitWeight;

    monthlyTotals[month] = (monthlyTotals[month] || 0) + weightedShare;
  });

  const monthsData = Object.entries(monthlyTotals).map(([monthStr, total]) => {
    const [year, month] = monthStr.split("-").map(Number);
    const diffMonths = (refYear - year) * 12 + (refMonth - (month - 1));
    let weight = 1.0;
    if (diffMonths > 2) {
      weight = 0.3;
    } else if (diffMonths > 1) {
      weight = 0.6;
    }
    return { total, weight };
  });

  const sumWeights = monthsData.reduce((sum, m) => sum + m.weight, 0);
  const weightedMean = sumWeights > 0
    ? monthsData.reduce((sum, m) => sum + m.weight * m.total, 0) / sumWeights
    : 0;

  let weightedVariance = 0;
  if (sumWeights > 0) {
    weightedVariance = monthsData.reduce((sum, m) => sum + m.weight * ((m.total - weightedMean) ** 2), 0) / sumWeights;
  }
  const weightedStdDev = Math.sqrt(weightedVariance);
  const coefficientOfVariation = weightedMean
    ? weightedStdDev / weightedMean
    : 1;

  let consistency = clamp(100 * (1 - coefficientOfVariation), 0, 100);

  // Confidence reduction mechanism for equal-split-heavy datasets:
  // If user splits are mostly equal, scale consistency by confidence multiplier [0.6 - 1.0]
  const totalExpensesCount = equalSplitCount + unequalSplitCount;
  const confidenceMultiplier = totalExpensesCount > 0
    ? (0.6 + 0.4 * (unequalSplitCount / totalExpensesCount))
    : 1.0;
  consistency = clamp(consistency * confidenceMultiplier, 0, 100);

  // 4b. Upfront Contribution Score: recency-weighted upfront payment ratio
  let weightedPaidSum = 0;
  let weightedTotalInvolvedSum = 0;

  personalExpenses.forEach((expense) => {
    const ageDays = Math.max(0, (refDate - new Date(expense.createdAt)) / 864e5);
    let weight = 1.0;
    if (ageDays > 90) {
      weight = 0.2;
    } else if (ageDays > 30) {
      weight = 0.5;
    }

    weightedTotalInvolvedSum += weight;
    if (expense.isPaidByUser) {
      weightedPaidSum += weight;
    }
  });

  const contributionScore = weightedTotalInvolvedSum > 0
    ? (weightedPaidSum / weightedTotalInvolvedSum) * 100
    : 0;
  const contribution = clamp(contributionScore, 0, 100);

  // 5. Reliability Incidents (rejection penalty by receivers)
  // Recency weighted: rejections from <= 30 days have weight 1.0, 30-90 days weight 0.5, >90 days weight 0.2.
  let weightedRejectionsCount = 0;
  rejections.forEach((r) => {
    const ageDays = Math.max(0, (refDate - new Date(r.createdAt)) / 864e5);
    let weight = 1.0;
    if (ageDays > 90) {
      weight = 0.2;
    } else if (ageDays > 30) {
      weight = 0.5;
    }
    weightedRejectionsCount += weight;
  });

  // Diminishing returns penalty formula: max 50 points penalty
  const penaltyPoints = Math.round(50 * (1 - Math.exp(-0.4 * weightedRejectionsCount)));
  const reliabilityScore = Math.max(0, 100 - penaltyPoints);
  const overdueRepaymentCount = Array.isArray(overdueCommitments) ? overdueCommitments.length : 0;
  const overduePenaltyPoints = calculateOverduePenaltyPoints(overdueCommitments);

  // Rebalanced score formula:
  const DIMENSION_CONFIG = {
    repaymentReliability: { weight: 0.50, minSettlements: 2 },
    contribution:         { weight: 0.35, minInvolvedExpenses: 3 },
    consistency:          { weight: 0.15, minActiveMonths: 3 },
  };

  const activeMonthsCount = Object.keys(monthlyTotals).length;
  const repaymentQualifies = assessedSettlements.length >= DIMENSION_CONFIG.repaymentReliability.minSettlements;
  const contributionQualifies = personalExpenses.length >= DIMENSION_CONFIG.contribution.minInvolvedExpenses;
  const consistencyQualifies = activeMonthsCount >= DIMENSION_CONFIG.consistency.minActiveMonths;

  const dimensions = {
    repaymentReliability: repaymentQualifies ? clamp(0.6 * followThrough + 0.4 * settlementInitiative, 0, 100) : null,
    contribution: contributionQualifies ? contribution : null,
    consistency: consistencyQualifies ? consistency : null,
  };

  const qualifying = Object.entries(dimensions).filter(([_, v]) => v !== null);

  let rawScore = 100;
  if (qualifying.length > 0) {
    const totalWeight = qualifying.reduce((sum, [key]) => sum + DIMENSION_CONFIG[key].weight, 0);
    rawScore = qualifying.reduce((sum, [key, value]) => {
      return sum + (DIMENSION_CONFIG[key].weight / totalWeight) * value;
    }, 0);
  }

  let score = rawScore;
  if (weightedRejectionsCount > 0) {
    score -= penaltyPoints;
  }
  score -= overduePenaltyPoints;
  const upfrontBonusPoints = calculateUpfrontContributionBonus(personalExpenses);
  score = clamp(Math.round(score + upfrontBonusPoints), 0, 100);

  let scoreBand = "New";
  let scoreBandSummary = "Build a history across shared expenses and payments to unlock a fair score.";

  if (qualifying.length > 0 || weightedRejectionsCount > 0 || overdueRepaymentCount > 0) {
    scoreBand = "At Risk";
    scoreBandSummary = "Recent payment activity needs attention before others can rely on it.";
    if (score >= 80) {
      scoreBand = "Excellent";
      scoreBandSummary = "A strong record of reliable payments and healthy group activity.";
    } else if (score >= 60) {
      scoreBand = "Good";
      scoreBandSummary = "A dependable record with one or two areas that can improve.";
    } else if (score >= 40) {
      scoreBand = "Needs Attention";
      scoreBandSummary = "A few payment habits need improvement to build confidence with the group.";
    }
  }

  // Determine low-confidence status for equal-split-heavy data
  const isLowConfidence = totalExpensesCount > 0 && (unequalSplitCount / totalExpensesCount) < 0.3;
  const consistencyDescription = isLowConfidence
    ? "How steady your shared expenses are month-to-month. (Note: Low confidence as your expenses are mostly equal-split)"
    : "How steady your shared expenses are month-to-month. (Confidence is high based on individual spending splits)";

  const signalBreakdown = [];
  if (qualifying.length > 0) {
    const totalQualifyingWeight = qualifying.reduce((sum, [key]) => sum + DIMENSION_CONFIG[key].weight, 0);

    if (repaymentQualifies) {
      const normWeight = DIMENSION_CONFIG.repaymentReliability.weight / totalQualifyingWeight;
      signalBreakdown.push({
        key: "repaymentReliability",
        label: "Kept payments",
        value: Math.round(dimensions.repaymentReliability),
        weight: Math.round(normWeight * 100) / 100,
        description: "How reliably you pay people back and get your payments confirmed."
      });
    }

    if (contributionQualifies) {
      const normWeight = DIMENSION_CONFIG.contribution.weight / totalQualifyingWeight;
      signalBreakdown.push({
        key: "contribution",
        label: "Shared-cost support",
        value: Math.round(dimensions.contribution),
        weight: Math.round(normWeight * 100) / 100,
        description: "How often you help by paying a shared cost upfront."
      });
    }

    if (consistencyQualifies) {
      const normWeight = DIMENSION_CONFIG.consistency.weight / totalQualifyingWeight;
      signalBreakdown.push({
        key: "consistency",
        label: "Steady activity",
        value: Math.round(dimensions.consistency),
        weight: Math.round(normWeight * 100) / 100,
        description: consistencyDescription
      });
    }

    // Find weakest signal(s) - lowest value among the breakdown items
    const minValue = Math.min(...signalBreakdown.map(s => s.value));
    signalBreakdown.forEach(s => {
      s.isWeakest = s.value === minValue;
    });
  }

  // Add reliabilityIncidents as a separate clearly-flagged override entry (not blended into the same list/weakest calculation)
  signalBreakdown.push({
    key: "reliabilityIncidents",
    label: "Disputed payments",
    value: Math.round(reliabilityScore),
    penaltyApplied: penaltyPoints,
    description: "Payments a receiver said they did not receive. These lower the score."
  });
  if (overdueRepaymentCount > 0) {
    signalBreakdown.push({
      key: "overdueRepayments",
      label: "Missed repayment dates",
      value: Math.max(0, 100 - overduePenaltyPoints),
      penaltyApplied: overduePenaltyPoints,
      description: "A lighter penalty applies during the 3-day grace period (1, 2, then 2 points). From Day 4, overdue-tier penalties increase with lateness, combined with diminishing impact and capped at 30. The overdue deduction is removed once the payer records the payment as sent; the receiver still confirms receipt to complete the settlement."
    });
  }

  if (upfrontBonusPoints > 0) {
    signalBreakdown.push({
      key: "upfrontContributionBonus",
      label: "Acknowledged upfront contribution",
      value: upfrontBonusPoints,
      bonusApplied: upfrontBonusPoints,
      description: "Small capped recognition for paying group expenses upfront after every other member acknowledges their share."
    });
  }

  // Compute biggest lever (primaryFocus)
  let primaryFocus = "settlement_speed";
  if (qualifying.length > 0) {
    let maxGain = -1;
    let bestKey = "";

    qualifying.forEach(([key, value]) => {
      const weight = DIMENSION_CONFIG[key].weight;
      const gain = (100 - value) * weight;
      if (gain > maxGain) {
        maxGain = gain;
        bestKey = key;
      }
    });

    if (bestKey === "repaymentReliability") {
      if (followThrough <= settlementInitiative) {
        primaryFocus = "settlement_follow_through";
      } else {
        primaryFocus = "settlement_speed";
      }
    } else if (bestKey === "contribution") {
      primaryFocus = "upfront_contribution";
    } else if (bestKey === "consistency") {
      primaryFocus = "spending_consistency";
    }
  }

  return {
    score,
    scoreBand,
    scoreBandSummary,
    signalBreakdown,
    primaryFocus,
    signals: {
      followThrough: Math.round(followThrough),
      averageInitiativeHours: Math.round(averageInitiativeHours * 100) / 100,
      settlementInitiative: Math.round(settlementInitiative),
      consistency: Math.round(consistency),
      contribution: Math.round(contribution),
      reliabilityIncidents: Math.round(reliabilityScore),
      confirmedSettlements: hasSettlements ? eligibleSettlements.filter((s) => !s.status || s.status === "confirmed").length : 0,
      totalSettlements: settlements.length,
      rejectionsCount: rejections.length,
      overdueRepaymentCount,
      overduePenaltyPoints
    }
  };
}

/**
 * computeWhatIfProjection — re-runs computeMentorReport with one hypothetical improvement
 * applied to the weakest qualifying dimension to show the user a concrete score incentive.
 *
 * @param {Array} settlements  - same settlements passed to the real report
 * @param {Array} personalExpenses - same personalExpenses
 * @param {Array} rejections   - same rejections
 * @param {string} weakestDimension - "repaymentReliability" | "contribution" | "consistency"
 * @param {number} currentScore - real score, used to ensure we never project lower
 * @returns {{ dimension: string, projectedScore: number, delta: number } | null}
 */
export function computeWhatIfProjection(settlements, personalExpenses, rejections, weakestDimension, currentScore, overdueCommitments = []) {
  try {
    if (weakestDimension === "repaymentReliability") {
      // Hypothetical: user settles within 3 days (72 hours) on every debt instead of their real average.
      const TARGET_HOURS = 72; // 3 days
      const modifiedSettlements = settlements.map(s => ({
        ...s,
        // Shift createdAt forward so the gap from the prior expense becomes exactly TARGET_HOURS.
        // We do this by computing a synthetic updatedAt, keeping status as "confirmed" so
        // follow-through = 100 in the hypothetical.
        _whatIfCreatedAt: s.createdAt,
        status: "confirmed",
      }));

      // To simulate faster initiative without touching the real expense dates, we inject
      // fake settlements whose createdAt is TARGET_HOURS after the most-recent expense they'd match.
      // Simpler approach: replace each settlement's createdAt to be TARGET_HOURS after the
      // earliest expense in the same calendar month.
      const sortedExpenseDates = personalExpenses
        .map(e => new Date(e.createdAt))
        .sort((a, b) => a - b);

      const hypotheticalSettlements = modifiedSettlements.map((s, i) => {
        const refExpense = sortedExpenseDates[Math.min(i, sortedExpenseDates.length - 1)];
        const hypotheticalCreatedAt = refExpense
          ? new Date(refExpense.getTime() + TARGET_HOURS * 60 * 60 * 1000)
          : s.createdAt;
        return { ...s, createdAt: hypotheticalCreatedAt, status: "confirmed" };
      });

      const projected = computeMentorReport(hypotheticalSettlements, personalExpenses, rejections, overdueCommitments);
      const projectedScore = Math.max(currentScore, projected.score);
      return {
        dimension: "repaymentReliability",
        targetDays: 3,
        projectedScore,
        delta: projectedScore - currentScore,
      };
    }

    if (weakestDimension === "contribution") {
      // Hypothetical: user fronts +15% more expenses upfront (capped at 100%).
      const totalExpenses = personalExpenses.length;
      const currentPaidCount = personalExpenses.filter(e => e.isPaidByUser).length;
      const currentRatio = totalExpenses > 0 ? currentPaidCount / totalExpenses : 0;
      const hypotheticalRatio = Math.min(1.0, currentRatio + 0.15);
      const hypotheticalPaidCount = Math.round(hypotheticalRatio * totalExpenses);

      // Flip the isPaidByUser flag on the unpaid expenses (earliest-first) to reach the target count
      let flipped = 0;
      const modifiedExpenses = personalExpenses.map(e => {
        if (!e.isPaidByUser && flipped < hypotheticalPaidCount - currentPaidCount) {
          flipped++;
          return { ...e, isPaidByUser: true };
        }
        return e;
      });

      const projected = computeMentorReport(settlements, modifiedExpenses, rejections, overdueCommitments);
      const projectedScore = Math.max(currentScore, projected.score);
      return {
        dimension: "contribution",
        targetRatioIncrease: 15,
        projectedScore,
        delta: projectedScore - currentScore,
      };
    }

    // "consistency" — skip (too hard to simulate meaningfully)
    return null;
  } catch {
    return null;
  }
}
