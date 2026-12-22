// All amounts are integer cents.
export function percentOf(cents, percent) {
  return Math.floor(cents * (percent / 100));
}
export function format(cents) {
  return '$' + (cents / 100).toFixed(2);
}
