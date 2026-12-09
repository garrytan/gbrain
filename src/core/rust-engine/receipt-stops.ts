/** Owner follow-up dates are receipt data, not runtime deadlines. A person must resolve them; CI never expires them by wall clock. */
export const RECEIPT_STOP_OWNERS = {
  listCatalogForeignKeys: { owner: 'part 6', due: '2026-12-22T07:59:59Z' },
} as const;
