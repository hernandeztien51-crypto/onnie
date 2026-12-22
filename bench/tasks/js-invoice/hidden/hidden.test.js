import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvoice } from './src/invoice.js';
import { summary } from './src/report.js';
const L = (unitCents, qty, taxPercent) => ({ name: 'x', unitCents, qty, taxPercent });
test('rounds half up', () => assert.equal(buildInvoice([L(50, 1, 5)]).tax, 3));
test('floating point percent', () => assert.equal(buildInvoice([L(1000, 1, 8.25)]).tax, 83));
test('exact product is not pushed down', () => assert.equal(buildInvoice([L(100, 1, 29)]).tax, 29));
test('half cent that floats just below', () => assert.equal(buildInvoice([L(150, 1, 4.35)]).tax, 7));
test('taxes the discounted amount', () => assert.deepEqual(buildInvoice([L(2000, 1, 10)], 'half'), { subtotal: 2000, discount: 1000, tax: 100, total: 1100 }));
test('flat discount is spread over the lines', () => {
  const r = buildInvoice([L(1000, 1, 10), L(1000, 1, 0)], 'FIVER');
  assert.equal(r.discount, 500); assert.equal(r.tax, 75); assert.equal(r.total, 1575);
});
test('flat discount never exceeds the subtotal', () => {
  const r = buildInvoice([L(300, 1, 10)], 'FIVER');
  assert.deepEqual(r, { subtotal: 300, discount: 300, tax: 0, total: 0 });
});
test('spread discount adds up exactly', () => assert.equal(buildInvoice([L(333, 1, 0), L(333, 1, 0), L(334, 1, 0)], 'FIVER').discount, 500));
test('empty invoice', () => assert.equal(buildInvoice([], 'FIVER').total, 0));
test('report', () => assert.equal(summary([{ id: 1, lines: [L(2000, 1, 10)], code: 'HALF' }]), '1: $11.00'));
