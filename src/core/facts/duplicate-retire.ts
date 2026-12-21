/**
 * Dedicated duplicate-representation retirement (FACTFARM-291527 / FACTFIX-291558: FF-9).
 *
 * Strictly separated from semantic withdrawal (`forget` / `recordFactWithdrawal`):
 * - Retires ONLY the named surplus duplicate row ID by setting `expired_at` and
 *   `superseded_by = survivingId` via `engine.supersedeDuplicateFacts`.
 * - Writes ZERO `fact_withdrawals` tombstones, so the surviving fact remains
 *   active, recallable, and re-rememberable.
 * - Merges the retired duplicate's provenance / `support_evidence` onto the
 *   surviving row so independent multi-page / multi-window support is never lost.
 * - Fails closed if the two rows fail `isSafeExactDuplicateMatch` (e.g. #11165
 *   sign/operator/path-case collisions or distinct-date `kind='event'` rows),
 *   have mismatched visibility/speaker/entity, or either row is inactive.
 */
import type { BrainEngine, FactVisibility } from '../engine.ts';
import { parseSourceWindow, type SourceWindow } from '../page-body/derivations.ts';
import { evaluateExactDedupGuard } from './exact-dedup-guard.ts';
import { readSupportEvidence, type SupportAttachment } from './support-evidence.ts';
import { recordSupportEvidence } from '../persistence/derived-facts.ts';
import { readDedupVetoMode } from './idf-veto.ts';
import { remoteProvenanceFloorSql } from '../search/private-visibility.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { outcomeMarkerSql } from './audit-sources.ts';

export interface RetireDuplicateFactOptions {
  sourceId: string;
  duplicateId: number;
  survivingId: number;
  allowCrossEntity?: boolean;
  worldOnly?: boolean;
  excludePrivate?: boolean;
  memberPage?: string | null;
}

export interface RetireDuplicateFactResult {
  retired: boolean;
  retiredId: number;
  survivingId: number;
  reason?: string;
}

interface DuplicateTargetRow {
  id: number | string;
  fact: string;
  fact_hash: string;
  kind: string;
  valid_from: Date | string | null;
  visibility: FactVisibility;
  entity_slug: string | null;
  attributed_to: string | null;
  source_markdown_slug: string | null;
  source_window: unknown;
  write_origin: unknown;
}

/**
 * Carry over independent page/window provenance (`source_markdown_slug`,
 * `source_window`, and `write_origin.support_evidence`) from retiring DB-only
 * duplicate fact rows onto `survivingId` inside the caller's transaction.
 */
export async function carryOverDuplicateSupport(
  tx: BrainEngine,
  sourceId: string,
  survivingId: number,
  retiredIds: readonly number[],
): Promise<void> {
  if (!retiredIds.length || typeof tx.executeRaw !== 'function') return;
  const retiredSet = new Set(retiredIds);
  const lockIds = [...new Set([...retiredIds, survivingId])].sort((a, b) => a - b);
  const rows = await tx.executeRaw<{
    id: number | string;
    visibility: FactVisibility;
    source_markdown_slug: string | null;
    source_window: unknown;
    write_origin: unknown;
  }>(
    `SELECT id, visibility, source_markdown_slug, source_window, write_origin
       FROM facts
      WHERE source_id = $1 AND id = ANY($2::bigint[])
        AND expired_at IS NULL AND superseded_by IS NULL
      ORDER BY id
      FOR UPDATE`,
    [sourceId, lockIds],
  );
  const attachments: SupportAttachment[] = [];
  for (const dup of rows) {
    if (!retiredSet.has(Number(dup.id))) continue;
    if (dup.source_markdown_slug) {
      let win: SourceWindow | null = null;
      if (dup.source_window !== null && dup.source_window !== undefined) {
        try { win = parseSourceWindow(dup.source_window); } catch { win = null; }
      }
      attachments.push({ factId: survivingId, slug: dup.source_markdown_slug, window: win, visibility: dup.visibility });
    }
    for (const entry of readSupportEvidence(dup.write_origin)) {
      attachments.push({ factId: survivingId, slug: entry.slug, window: entry.window ?? null, visibility: entry.visibility ?? dup.visibility });
    }
  }
  if (attachments.length) {
    await recordSupportEvidence(tx, sourceId, attachments);
  }
}

/**
 * Retire a single surplus duplicate fact row onto `survivingId` without writing
 * any `fact_withdrawals` tombstone.
 */
export async function retireDuplicateFact(
  engine: BrainEngine,
  opts: RetireDuplicateFactOptions,
): Promise<RetireDuplicateFactResult> {
  const { sourceId, duplicateId, survivingId } = opts;
  if (!Number.isSafeInteger(duplicateId) || !Number.isSafeInteger(survivingId) || duplicateId <= 0 || survivingId <= 0) {
    return { retired: false, retiredId: duplicateId, survivingId, reason: 'invalid fact id' };
  }
  if (duplicateId === survivingId) {
    return { retired: false, retiredId: duplicateId, survivingId, reason: 'cannot retire a fact as a duplicate of itself' };
  }
  const vetoMode = await readDedupVetoMode(engine);
  const worldOnly = opts.worldOnly === true;
  const admitSql = `AND ($3::boolean = false OR visibility = 'world' OR (visibility = 'private' AND source_markdown_slug = $4::text))${opts.excludePrivate ? ` AND ${remoteProvenanceFloorSql('facts')}` : ''}`;

  return maintenanceTransaction(engine, async tx => {
    const ids = [duplicateId, survivingId].sort((a, b) => a - b);
    const rows = await tx.executeRaw<DuplicateTargetRow>(
      `SELECT id, fact, gbrain_fact_fingerprint(fact) AS fact_hash, kind, valid_from, visibility,
              entity_slug, attributed_to, source_markdown_slug, source_window, write_origin
         FROM facts
        WHERE source_id = $1 AND id = ANY($2::bigint[])
          AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())
          AND superseded_by IS NULL
          AND NOT ${outcomeMarkerSql('facts')}
          ${admitSql}
        ORDER BY id
        FOR UPDATE`,
      [sourceId, ids, worldOnly, opts.memberPage ?? null],
    );
    const dup = rows.find(r => Number(r.id) === duplicateId);
    const survivor = rows.find(r => Number(r.id) === survivingId);
    if (!dup || !survivor) {
      return { retired: false, retiredId: duplicateId, survivingId, reason: 'both duplicate and surviving facts must be active and readable' };
    }
    if (dup.visibility !== survivor.visibility) {
      return { retired: false, retiredId: duplicateId, survivingId, reason: 'visibility mismatch between duplicate and surviving fact' };
    }
    if (dup.fact_hash !== survivor.fact_hash) {
      return { retired: false, retiredId: duplicateId, survivingId, reason: 'facts do not share an exact normalized fingerprint' };
    }
    if (!opts.allowCrossEntity && (dup.entity_slug ?? null) !== (survivor.entity_slug ?? null)) {
      return { retired: false, retiredId: duplicateId, survivingId, reason: 'entity mismatch between duplicate and surviving fact' };
    }
    if (dup.attributed_to && survivor.attributed_to && dup.attributed_to !== survivor.attributed_to) {
      return { retired: false, retiredId: duplicateId, survivingId, reason: 'speaker attribution mismatch between duplicate and surviving fact' };
    }
    const guard = evaluateExactDedupGuard(dup, survivor, { vetoMode });
    if (!guard.allowed) {
      return {
        retired: false,
        retiredId: duplicateId,
        survivingId,
        reason: guard.reason === 'distinct_event_date'
          ? 'distinct dated events must not be collapsed'
          : 'facts are semantically distinct under dedup veto',
      };
    }

    // Carry over any independent page/window support from the retiring copy onto the survivor.
    const attachments: SupportAttachment[] = [];
    if (dup.source_markdown_slug) {
      let win: SourceWindow | null = null;
      if (dup.source_window !== null && dup.source_window !== undefined) {
        try { win = parseSourceWindow(dup.source_window); } catch { win = null; }
      }
      attachments.push({ factId: survivingId, slug: dup.source_markdown_slug, window: win, visibility: dup.visibility });
    }
    for (const entry of readSupportEvidence(dup.write_origin)) {
      attachments.push({ factId: survivingId, slug: entry.slug, window: entry.window ?? null, visibility: entry.visibility ?? dup.visibility });
    }
    if (attachments.length) {
      await recordSupportEvidence(tx, sourceId, attachments);
    }

    const retiredIds = await tx.supersedeDuplicateFacts(sourceId, [duplicateId], survivingId, dup.visibility, dup.fact_hash);
    if (!retiredIds.includes(duplicateId)) {
      return { retired: false, retiredId: duplicateId, survivingId, reason: 'duplicate row was already retired or changed concurrently' };
    }
    return { retired: true, retiredId: duplicateId, survivingId };
  });
}
