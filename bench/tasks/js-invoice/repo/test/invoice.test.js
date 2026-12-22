import test from 'node:test';
import assert from 'node:assert/strict';
import { buildInvoice } from '../src/invoice.js';
test('plain invoice', () => {
  assert.deepEqual(buildInvoice([{ name: 'a', unitCents: 1000, qty: 2, taxPercent: 10 }]), { subtotal: 2000, discount: 0, tax: 200, total: 2200 });
});
