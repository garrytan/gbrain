/**
 * #6278: how long a cancelled statement may stay unsettled after its cancel request before the reserved
 * connection is discarded to settle it client-side. A transaction-mode pooler (Supavisor :6543) may not
 * forward the cancel, leaving the backend in ClientRead where no server timeout applies.
 */
export const DEFAULT_CANCEL_SETTLE_MS = 2_000;
export function resolveCancelSettleMs(value: string | undefined): number {
  const raw = Number(value);
  return Number.isFinite(raw) && raw >= 100 ? raw : DEFAULT_CANCEL_SETTLE_MS;
}

