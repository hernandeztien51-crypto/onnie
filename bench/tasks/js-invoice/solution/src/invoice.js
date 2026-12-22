import { percentOf } from './money.js';
import { findCode } from './discounts.js';

/** lines: [{ name, unitCents, qty, taxPercent }] */
export function buildInvoice(lines, code) {
  const discount = findCode(code);
  const gross = lines.map((l) => l.unitCents * l.qty);
  const subtotal = gross.reduce((a, b) => a + b, 0);
  let left = Math.min(discount?.flat ?? 0, subtotal), rest = subtotal;
  let tax = 0, off = 0;
  lines.forEach((l, i) => {
    let d = 0;
    if (discount?.percent) d = percentOf(gross[i], discount.percent);
    else if (left && rest) { d = Math.round((left * gross[i]) / rest); left -= d; rest -= gross[i]; }
    off += d;
    tax += percentOf(gross[i] - d, l.taxPercent);
  });
  return { subtotal, discount: off, tax, total: subtotal - off + tax };
}
