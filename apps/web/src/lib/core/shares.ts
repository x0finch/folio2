/**
 * Percentages of a set shown together, rounded so the shown figures add up to exactly 100: each is
 * floored at `decimals` places and the units left over go to the largest remainders (ties to the
 * earlier entry). Rounding each on its own shows 101% or 99%. Non-positive values get 0.
 */
export function roundShares(values: readonly number[], decimals = 0): number[] {
  const total = values.reduce((sum, v) => sum + Math.max(0, v), 0);
  if (total <= 0) return values.map(() => 0);
  const unit = 10 ** decimals;
  const scaled = values.map((v) => (Math.max(0, v) / total) * 100 * unit);
  const floors = scaled.map(Math.floor);
  let left = 100 * unit - floors.reduce((sum, f) => sum + f, 0);
  const byRemainder = scaled
    .map((s, i) => ({ i, rest: s - (floors[i] ?? 0) }))
    .sort((a, b) => b.rest - a.rest || a.i - b.i);
  for (const { i } of byRemainder) {
    if (left <= 0) break;
    floors[i] = (floors[i] ?? 0) + 1;
    left -= 1;
  }
  return floors.map((f) => f / unit);
}
