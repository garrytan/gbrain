/**
 * The purge-only SQL leaf for #6729 identity downgrade records. Keep this separate from
 * sync-identity-downgrades: retention purge is loaded by Node's OpenClaw path and must not load sync's file/import
 * graph just to build a constant predicate.
 */
export const IDENTITY_DOWNGRADE_OP = 'sync-identity-downgrade';

/** SQL: the downgrade record `dg` is open for the page aliased `alias`. */
export const identityDowngradeOpen = (alias: string): string =>
  `dg.completed_keys->0->>'disposition' IS NULL AND ${alias}.deleted_at = (dg.completed_keys->0->>'old_deleted_at')::timestamptz`;

/** SQL predicate for a purge scan over `pages` aliased `alias`: no open downgrade holds it. */
export function identityDowngradePurgeHold(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM op_checkpoints dg WHERE dg.op = '${IDENTITY_DOWNGRADE_OP}' AND dg.fingerprint = ${alias}.id::text
    AND ${identityDowngradeOpen(alias)})`;
}
