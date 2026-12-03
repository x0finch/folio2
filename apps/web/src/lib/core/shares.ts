/**
 * Percentages of a set shown together, at `decimals` places: each is floored, then the ones that
 * would round up do so, largest remainder first, while the set stays within 100 (rounding each on
 * its own shows 101%). Equal values always show equal shares: tied entries round up together or
 * not at all, and once a tie cannot be served nothing smaller is raised past it. A share under one
 * unit is never raised, so it reads as below one unit, not as one. Non-positive values get 0.
 */
export function roundShares(values: readonly number[], decimals = 0): number[] {
  const total = values.reduce((sum, v) => sum + Math.max(0, v), 0);
  if (total <= 0) return values.map(() => 0);
  const unit = 10 ** decimals;
  const scaled = values.map((v) => (Math.max(0, v) / total) * 100 * unit);
  const floors = scaled.map(Math.floor);
  let left = 100 * unit - floors.reduce((sum, f) => sum + f, 0);
  const ties = new Map<number, number[]>();
  scaled.forEach((s, i) => {
    if (s < 1) return;
    const members = ties.get(s);
    if (members) members.push(i);
    else ties.set(s, [i]);
  });
  const byRemainder = [...ties.entries()]
    .map(([s, members]) => ({ members, rest: s - Math.floor(s) }))
    .filter((g) => g.rest >= 0.5)
    .sort((a, b) => b.rest - a.rest || (a.members[0] ?? 0) - (b.members[0] ?? 0));
  for (const { members } of byRemainder) {
    if (members.length > left) break;
    for (const i of members) floors[i] = (floors[i] ?? 0) + 1;
    left -= members.length;
  }
  return floors.map((f) => f / unit);
}
