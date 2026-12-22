import { buildInvoice } from './invoice.js';
import { format } from './money.js';
export function summary(orders) {
  return orders.map((o) => `${o.id}: ${format(buildInvoice(o.lines, o.code).total)}`).join('\n');
}
