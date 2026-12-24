import type { FactWithdrawalClaim, FactWithdrawalClaimSpec } from '../engine.ts';
import { factWithdrawalSubjectSql } from '../access/member-facts.ts';
import { outcomeMarkerSql } from '../facts/audit-sources.ts';
import { remoteProvenanceFloorSql } from '../search/private-visibility.ts';
import { trustedSql } from './fragment.ts';
import type { SourceWriteRow } from '../engine.ts';
import { sqlFragment } from './fragment.ts';
/**
 * The reads `remember` and `forget` (src/core/persistence/memory-mutations.ts) ran through `executeRaw` before they had
 * typed members. Each function keeps the statement text its call site ran, so PGLite and Postgres answer exactly as
 * before (test/memory-mutation-reads-sql-pin.test.ts pins the Postgres text); a Rust brain answers from its store
 * (rust/crates/gbrain-store/src/facts/memory_reads.rs).
 *
 * - `readSourceWriteRow`: the source row a memory write admits against (incarnation, archived, checkout, kind, role).
 * - `readSourceLocalPath`: a source's checkout path, for the missing-entity-page notice.
 * - `readFactEntitySlug`: the entity a fact is keyed under, for a member's withdrawal of a shared fact about itself.
 * - `hasLiveFileBackedPage`: whether a live page among the struck slugs has a file, so forget must strike it there.
 * - `factReadableUnder`: whether the caller reads a fact (the member withdrawal check), under the caller's visibility,
 *   read eligibility and, optionally, the private-provenance policy.
 * - `readRemoteForgetTier`: the stored tier of the world fact a remote forget targets
 *   (guardRemoteForget, src/core/trust/supersede-handlers.ts), optionally under the remote provenance floor.
 * - `readForgetTarget`: the fact a forget names (src/core/persistence/forget-prepare.ts) under the caller's visibility,
 *   optionally under the remote provenance floor, or on a member's own page; locked FOR UPDATE with `lock`.
 * - `isFactEntityUnbacked`, `readLinkedFactCopies` and `hasHiddenFactCopy`: whether a forget's withdrawal reaches other
 *   copies of the claim (refuseForgetReachingOtherCopies, src/core/persistence/forget-prepare.ts).
 * - `ownerReachesFact`: whether the brain owner's own credential reaches a fact (forget-prepare.ts, GST-2346 D1).
 * - `readFactWithdrawalClaim`: the claim a withdrawal of a fact changes (planFactWithdrawal, src/core/facts/withdrawal.ts);
 *   `lock` reads it FOR UPDATE (recordFactWithdrawal's row lock).
 */
import type { BrainEngine } from '../engine.ts';
import { renderFragment, type SqlFragment } from './fragment.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

async function rows<T>(exec: Raw, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return exec.executeRaw<T>(text, params);
}

export async function readSourceWriteRow(exec: Raw, sourceId: string): Promise<SourceWriteRow | null> {
  const [row] = await rows<SourceWriteRow>(exec,
    sqlFragment`SELECT incarnation,archived,local_path,config->>'kind' AS kind,config->>'role' AS role FROM sources WHERE id=${sourceId}`);
  return row ?? null;
}

export async function readSourceLocalPath(exec: Raw, sourceId: string): Promise<string | null> {
  const [row] = await rows<{ local_path: string | null }>(exec, sqlFragment`SELECT local_path FROM sources WHERE id=${sourceId}`);
  return row?.local_path ?? null;
}

export async function readFactWithdrawalClaim(exec: Raw, spec: FactWithdrawalClaimSpec): Promise<FactWithdrawalClaim | null> {
  const [row] = await rows<FactWithdrawalClaim>(exec,
    sqlFragment`SELECT visibility,fact,gbrain_fact_fingerprint(fact) AS fact_hash,gbrain_fact_marks(fact) AS marks,${trustedSql(factWithdrawalSubjectSql('facts'))} AS subject,expired_at IS NOT NULL AS expired FROM facts WHERE id=${spec.id} AND source_id=${spec.sourceId}
      AND NOT ${trustedSql(outcomeMarkerSql('facts'))} AND (${spec.worldOnly}::boolean=false OR visibility='world' OR (visibility='private' AND source_markdown_slug=${spec.memberPage}::text))${trustedSql(spec.remoteFloor ? ` AND ${remoteProvenanceFloorSql('facts')}` : '')}${trustedSql(spec.lock ? ' FOR UPDATE' : '')}`);
  return row ?? null;
}
