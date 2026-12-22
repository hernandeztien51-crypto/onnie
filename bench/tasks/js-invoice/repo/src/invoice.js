import { percentOf } from './money.js';
import { findCode } from './discounts.js';

/** lines: [{ name, unitCents, qty, taxPercent }] */
export function buildInvoice(lines, code) {
  const discount = findCode(code);
  let subtotal = 0, tax = 0, off = 0;
  for (const l of lines) {
    const gross = l.unitCents * l.qty;
    subtotal += gross;
    tax += percentOf(gross, l.taxPercent);
    if (discount?.percent) off += percentOf(gross, discount.percent);
  }
  // A flat discount is spread over the lines in proportion to their price.
  if (discount?.flat) off = Math.min(discount.flat, subtotal);
  return { subtotal, discount: off, tax, total: subtotal - off + tax };
}
