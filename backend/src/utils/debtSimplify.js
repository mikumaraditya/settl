export const computeBalances = (expenses, settlements = []) => {
  const toPaise = (amount) => Math.round(Number(amount) * 100);
  const balance = {};

  expenses.forEach(({ paidBy, splits }) => {
    const payerId = paidBy._id ? paidBy._id.toString() : paidBy.toString();
    if (!balance[payerId]) balance[payerId] = 0;

    // Credit the payer the full expense amount exactly once
    const totalAmount = splits.reduce((sum, s) => sum + toPaise(s.amount), 0);
    balance[payerId] += totalAmount;

    // Debit each split member their share
    splits.forEach(({ user, amount }) => {
      const userId = user._id ? user._id.toString() : user.toString();
      if (!balance[userId]) balance[userId] = 0;
      balance[userId] -= toPaise(amount);
    });
  });

  // Step 2: Factor in CONFIRMED settlements so we get REMAINING balances.
  // Only confirmed settlements (receiver approved) actually clear the debt.
  const confirmedSettlements = settlements.filter(
    (s) => !s.status || s.status === "confirmed",
  );
  confirmedSettlements.forEach(({ from, to, amount }) => {
    const fromId = from._id ? from._id.toString() : from.toString();
    const toId   = to._id   ? to._id.toString()   : to.toString();
    if (!balance[fromId]) balance[fromId] = 0;
    if (!balance[toId])   balance[toId]   = 0;
    balance[fromId] += toPaise(amount);  // payer's debt reduced (approaching 0)
    balance[toId]   -= toPaise(amount);  // receiver's credit reduced (approaching 0)
  });

  return balance;
};

export function getAgedDebtByRecipient(expenses, confirmedSettlements, userId, now = Date.now()) {
  const cutoff = now - 7 * 24 * 60 * 60 * 1000;
  const getTime = (date) => date ? new Date(date).getTime() || now : now;
  const id = person => (person?._id || person)?.toString();
  const entries = [
    ...expenses.map(expense => ({
      time: getTime(expense.createdAt),
      delta: computeBalances([expense])[userId] || 0,
      recipient: id(expense.paidBy),
    })),
    ...confirmedSettlements.map(settlement => ({
      time: getTime(settlement.updatedAt || settlement.createdAt),
      delta: computeBalances([], [settlement])[userId] || 0,
      recipient: id(settlement.to),
      payment: true,
    })),
  ].sort((a, b) => a.time - b.time);

  let credit = 0;
  let shares = [];
  for (const { time, delta, payment, recipient } of entries) {
    if (delta < 0) {
      const covered = Math.min(credit, -delta);
      credit -= covered;
      if (-delta > covered) {
        shares.push({ recipient, paise: -delta - covered, aged: !payment && time <= cutoff });
      }
    } else if (delta > 0) {
      let remaining = delta;
      // A confirmed payment first covers shares owed to that recipient.
      // General credits and any remainder cover the oldest shares first.
      const applyCredit = recipientId => {
        for (const share of shares) {
          if (!remaining) break;
          if (recipientId && share.recipient !== recipientId) continue;
          const covered = Math.min(remaining, share.paise);
          share.paise -= covered;
          remaining -= covered;
        }
      };
      if (payment) applyCredit(recipient);
      applyCredit();
      credit += remaining;
      shares = shares.filter(share => share.paise > 0);
    }
  }
  const agedByRecipient = new Map();
  for (const share of shares) {
    if (share.aged) agedByRecipient.set(share.recipient, (agedByRecipient.get(share.recipient) || 0) + share.paise);
  }
  return agedByRecipient;
}

export function allocateAgedPayments(agedByRecipient, outgoing) {
  // Keep directly attributable shares with the same recipient where possible.
  // Simplification can move debt to another recipient, so allocate the
  // remainder only after each direct share has claimed its part of the balance.
  let unassigned = [...agedByRecipient.values()].reduce((sum, paise) => sum + paise, 0);
  const edges = outgoing.map(({ to, amount }) => {
    const totalPaise = Math.round(amount * 100);
    const directPaise = Math.min(totalPaise, agedByRecipient.get(to) || 0);
    unassigned -= directPaise;
    return { to, totalPaise, agedPaise: directPaise };
  });
  for (const edge of edges) {
    const reassigned = Math.min(unassigned, edge.totalPaise - edge.agedPaise);
    edge.agedPaise += reassigned;
    unassigned -= reassigned;
  }
  return edges;
}

const simplifyDebts = (expenses, settlements = []) => {
  const balance = computeBalances(expenses, settlements);
  const creditors = [];
  const debtors = [];

  for (const [userId, paise] of Object.entries(balance)) {
    if (paise > 0) creditors.push({ userId, paise });
    if (paise < 0) debtors.push({ userId, paise: -paise });
  }

  const byLargestBalance = (a, b) => b.paise - a.paise || a.userId.localeCompare(b.userId);
  creditors.sort(byLargestBalance);
  debtors.sort(byLargestBalance);

  // Each match clears at least one remaining debtor or creditor.
  const transactions = [];
  let creditorIndex = 0;
  let debtorIndex = 0;

  while (creditorIndex < creditors.length && debtorIndex < debtors.length) {
    const creditor = creditors[creditorIndex];
    const debtor = debtors[debtorIndex];
    const paymentPaise = Math.min(creditor.paise, debtor.paise);
    transactions.push({
      from: debtor.userId,
      to: creditor.userId,
      amount: paymentPaise / 100,
    });
    creditor.paise -= paymentPaise;
    debtor.paise -= paymentPaise;
    if (creditor.paise === 0) creditorIndex++;
    if (debtor.paise === 0) debtorIndex++;
  }

  return transactions;
};

export default simplifyDebts;

export function getPaymentTransactions(expenses, confirmed, held) {
  const confirmedTransactions = simplifyDebts(expenses, confirmed);
  const projected = held.filter(payment => payment.from && payment.to)
    .map(({ from, to, amount }) => ({ from, to, amount }));
  if (!projected.length) return { confirmedTransactions, payableTransactions: confirmedTransactions };

  // Only offer amounts payable to the same person before and after the held
  // transfers. A receipt still under review cannot create a new payment or refund.
  const projectedByPair = new Map(simplifyDebts(expenses, [...confirmed, ...projected])
    .map(({ from, to, amount }) => [`${from}:${to}`, amount]));
  const payableTransactions = confirmedTransactions.flatMap(transaction => {
    const amount = Math.min(transaction.amount, projectedByPair.get(`${transaction.from}:${transaction.to}`) || 0);
    return amount > 0 ? [{ ...transaction, amount }] : [];
  });
  return { confirmedTransactions, payableTransactions };
}
