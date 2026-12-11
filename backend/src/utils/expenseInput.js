import mongoose from 'mongoose';

const allowedExpenseCategories = new Set([
  "food", "travel", "shopping", "rent", "entertainment",
  "fuel", "groceries", "medical", "other",
]);

const splitPrecision = 0.000001;
const invalid = message => ({ ok: false, status: 400, message });

function toPositivePaise(value) {
  const amount = Number(value) * 100;
  const paise = Math.round(amount);
  if (!Number.isSafeInteger(paise) || paise <= 0 || Math.abs(amount - paise) > splitPrecision) return null;
  return paise;
}

function matchesSelection(splits, selectedIds) {
  const ids = splits.map(split => split.user?.toString());
  return ids.length === selectedIds.size && new Set(ids).size === ids.length
    && ids.every(id => selectedIds.has(id));
}

function normalizeExactSplits(splits, selectedIds, totalPaise, payerId) {
  const amountsPaise = splits.map(split => toPositivePaise(split.amount));
  if (amountsPaise.includes(null)) {
    return invalid("Each exact split must be a positive amount with at most two decimal places");
  }
  if (amountsPaise.reduce((sum, paise) => sum + paise, 0) !== totalPaise) {
    return invalid("Exact split amounts must add up to the expense total");
  }
  if (!matchesSelection(splits, selectedIds)) {
    return invalid("Each selected group member must have exactly one split amount");
  }
  return { ok: true, splits: splits.map(({ user }, index) => ({
    user,
    amount: amountsPaise[index] / 100,
    paid: user?.toString() === payerId,
  })) };
}

function normalizePercentageSplits(splits, selectedIds, totalPaise, payerId) {
  const percentages = splits.map(split => Number(split.percentage));
  if (percentages.some(value => !Number.isFinite(value) || value <= 0 || value > 100)
    || Math.abs(percentages.reduce((sum, value) => sum + value, 0) - 100) > splitPrecision) {
    return invalid("Split percentages must be positive and add up to 100");
  }
  if (!matchesSelection(splits, selectedIds)) {
    return invalid("Each selected group member must have exactly one split percentage");
  }

  const allocations = percentages.map((percentage, index) => {
    const exactPaise = (percentage / 100) * totalPaise;
    const paise = Math.floor(exactPaise);
    return { index, paise, remainder: exactPaise - paise };
  });
  const remainingPaise = totalPaise - allocations.reduce((sum, allocation) => sum + allocation.paise, 0);
  if (remainingPaise < 0 || remainingPaise > allocations.length) {
    return invalid("Split percentages must allocate the full expense. Check the percentages or use exact amounts.");
  }
  // Give leftover paise to the largest fractions. Input order breaks ties, as in the preview.
  const byRemainder = [...allocations].sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const allocation of byRemainder.slice(0, remainingPaise)) allocation.paise += 1;
  if (allocations.some(allocation => allocation.paise <= 0)) {
    return invalid("Each selected member must receive at least ₹0.01 in a percentage split");
  }
  return { ok: true, splits: splits.map(({ user }, index) => ({
    user,
    amount: allocations[index].paise / 100,
    percentage: percentages[index],
    paid: user?.toString() === payerId,
  })) };
}

export function normalizeExpenseInput(body, group, userId, replaying = false) {
  const description = body.description.trim();
  if (description.length > 120) return invalid("Expense description cannot exceed 120 characters");

  const totalPaise = toPositivePaise(body.amount);
  if (totalPaise === null) {
    return invalid("Amount must be a positive value with at most two decimal places");
  }

  const splitType = body.splitType || "equal";
  if (!["equal", "exact", "percentage"].includes(splitType)) {
    return { ok: false, status: 400, message: "Invalid split type" };
  }

  const category = body.category || "other";
  if (!allowedExpenseCategories.has(category)) {
    return { ok: false, status: 400, message: "Please select a valid expense category" };
  }

  const paidBy = body.paidBy || userId;
  if (!mongoose.isValidObjectId(paidBy) || paidBy.toString() !== userId) {
    return { ok: false, status: 403, message: "You can only record expenses that you paid" };
  }

  const members = group.members.map(member => member.user.toString());
  const memberIds = new Set(members);
  const rawMembers = body.members === undefined ? members : body.members;
  if (!Array.isArray(rawMembers) || rawMembers.length === 0) {
    return { ok: false, status: 400, message: "Select at least one group member to split this expense" };
  }

  const selectedIds = rawMembers.map((memberId) => memberId?.toString());
  const selectedSet = new Set(selectedIds);
  if (
    selectedIds.some((memberId) => !mongoose.isValidObjectId(memberId) || (!replaying && !memberIds.has(memberId))) ||
    selectedSet.size !== selectedIds.length
  ) {
    return { ok: false, status: 400, message: "Split members must be unique members of this group" };
  }

  let splits;
  if (splitType === "equal") {
    const baseShare = Math.floor(totalPaise / selectedIds.length);
    const remainder = totalPaise % selectedIds.length;
    splits = selectedIds.map((memberId, index) => ({
      user: memberId,
      amount: (baseShare + (index < remainder ? 1 : 0)) / 100,
      paid: memberId === userId,
    }));
  } else {
    const requestedSplits = body.splits;
    if (!Array.isArray(requestedSplits) || requestedSplits.length === 0) {
      return { ok: false, status: 400, message: "Add the split amounts before saving this expense" };
    }
    if (requestedSplits.some((split) => !split || typeof split !== "object")) {
      return { ok: false, status: 400, message: "Each split must include a group member and a value" };
    }

    const result = splitType === "exact"
      ? normalizeExactSplits(requestedSplits, selectedSet, totalPaise, userId)
      : normalizePercentageSplits(requestedSplits, selectedSet, totalPaise, userId);
    if (!result.ok) return result;
    splits = result.splits;
  }

  return {
    ok: true,
    value: {
      description,
      amount: totalPaise / 100,
      totalPaise,
      paidBy: userId,
      splits,
      splitType,
      category,
    },
  };
}
