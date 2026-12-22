// All amounts are integer cents.
export function percentOf(cents, percent) {
  // Work in millionths of a percent so 4.35 is exact, then round half up.
  const p = BigInt(Math.round(percent * 1e6));
  return Number((BigInt(cents) * p + 50_000_000n) / 100_000_000n);
}
export function format(cents) {
  return '$' + (cents / 100).toFixed(2);
}
