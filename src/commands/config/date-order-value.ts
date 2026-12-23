/** #13158: set-time refusal for `brain.date_order`; an unknown value would silently leave the default order in force. */
import { DATE_ORDERS, isDateOrder } from '../../core/written-date.ts';

export function refuseUnknownDateOrder(value: string): void {
  if (isDateOrder(value)) return;
  console.error(`[config] brain.date_order must be ${DATE_ORDERS.join(' or ')} (got '${value}'). Nothing was written.`);
  process.exit(1);
}
