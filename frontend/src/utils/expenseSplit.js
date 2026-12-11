export function allocatePercentageShares(totalPaise, percentages) {
  const allocations = percentages.map(percentage => {
    const exactPaise = (percentage / 100) * totalPaise
    const paise = Math.floor(exactPaise)
    return { paise, remainder: exactPaise - paise }
  })
  const remaining = totalPaise - allocations.reduce((sum, allocation) => sum + allocation.paise, 0)
  const order = allocations.map(({ remainder }, index) => ({ index, remainder }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index)
  for (const { index } of order.slice(0, Math.max(0, remaining))) allocations[index].paise += 1
  return allocations.map(({ paise }) => paise)
}
