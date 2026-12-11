const istOffset = 330 * 60_000;
const toPaise = amount => Math.round((Number(amount) || 0) * 100);
const inr = amount => amount / 100;
const categories = new Set(["food", "travel", "rent", "groceries", "shopping", "entertainment", "fuel", "medical", "other"]);

function monthBoundary(now, offset) {
  const time = new Date(now + istOffset);
  return new Date(Date.UTC(time.getUTCFullYear(), time.getUTCMonth() + offset, 1) - istOffset);
}
const monthLabel = date => new Date(Number(date) + istOffset).toISOString().slice(0, 7);

export function spendingWindow(now = Date.now()) {
  const months = [-3, -2, -1].map(offset => monthLabel(monthBoundary(now, offset)));
  return { start: monthBoundary(now, -3), end: monthBoundary(now, 0), months };
}

export function spendingInsights(rows, window) {
  const monthly = new Map(window.months.map(month => [month, { month, share: 0, advanced: 0, count: 0, categories: new Map() }]));
  const repeated = new Map();
  const categoryShares = new Map();

  for (const row of rows) {
    const month = monthLabel(row.createdAt);
    const entry = monthly.get(month);
    if (!entry) continue;
    const category = categories.has(row.category) ? row.category : "other";
    const share = toPaise(row.share);
    entry.advanced += row.paid ? Math.max(0, toPaise(row.amount) - share) : 0;
    if (share <= 0) continue;
    entry.share += share;
    entry.count++;
    entry.categories.set(category, (entry.categories.get(category) ?? 0) + share);
    if (!categoryShares.has(category)) categoryShares.set(category, []);
    categoryShares.get(category).push(share);

    // Labels only identify repeat patterns inside this function. They never leave it.
    const label = row.description?.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
    if (!label) continue;
    const key = JSON.stringify([String(row.group), category, label]);
    if (!repeated.has(key)) repeated.set(key, { category, shares: new Map() });
    const matches = repeated.get(key).shares;
    matches.set(month, (matches.get(month) ?? 0) + share);
  }

  const [oldest, prior, latest] = [...monthly.values()];
  const sum = values => values.reduce((total, value) => total + value, 0);
  const recurringSignals = [...repeated.values()].filter(({ shares }) => shares.size >= 2)
    .map(({ category, shares }) => ({ category, recordedMonths: shares.size, averageMonthlyShare: inr(Math.round(sum([...shares.values()]) / shares.size)) }))
    .sort((a, b) => b.averageMonthlyShare - a.averageMonthlyShare).slice(0, 5);
  const categoryChanges = [...new Set([...latest.categories.keys(), ...prior.categories.keys()])].map(category => {
    const current = latest.categories.get(category) ?? 0;
    const previous = prior.categories.get(category) ?? 0;
    return { category, latest: inr(current), previous: inr(previous), change: inr(current - previous) };
  }).sort((a, b) => Math.abs(b.change) - Math.abs(a.change)).slice(0, 6);
  const unusuallyLargeShares = [...categoryShares.entries()].filter(([, values]) => values.length >= 5).flatMap(([category, values]) => {
    values.sort((a, b) => a - b);
    const middle = Math.floor(values.length / 2);
    const median = values.length % 2 ? values[middle] : Math.round((values[middle - 1] + values[middle]) / 2);
    const largest = values.at(-1);
    return largest >= median * 2 ? [{ category, typicalMedian: inr(median), largestShare: inr(largest), sampleCount: values.length }] : [];
  }).sort((a, b) => b.largestShare - a.largestShare).slice(0, 4);

  return {
    coverage: "Three completed India calendar months. Zero recorded here does not mean the user had no spending.",
    months: [oldest, prior, latest].map(({ month, share, advanced, count }) => ({ month, recordedShare: inr(share),
      advancedForOthers: inr(advanced), shareEntries: count })),
    categoryChanges, recurringSignals, unusuallyLargeShares,
    interpretation: "Recorded expense shares, not all spending. Advances exclude the payer's own share and say nothing about repayment status. Repeated labels and unusually large shares are review signals, not proof of subscriptions or waste.",
  };
}
