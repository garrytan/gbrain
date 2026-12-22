/**
 * GBRA-161 doctor checks over the generation ledger (docs/architecture/generations.md). All are `WAVE_CHECKS` entries
 * and read-only.
 *
 * - `generation_retirements`: items live generations retired inside the restore window (`generations.restore_days`),
 *   which `gbrain repair generations --mode restore` can bring back. Retiring what a complete successor no longer has is
 *   the normal path, so this is `ok` with the counts and the read-only preview; it never warns by itself.
 * - `generation_held`: results the primitive held instead of publishing (shrunk, oversize, valve, no_proof, ...). The
 *   previous generation stays live and nothing was retired; `warn` names each reason and the preview that lists them.
 *   Releasable reasons take `--mode release-held` after the user agrees; the others clear when the producer's input
 *   gives the proof it lacked.
 * - `takes_not_stored` (#13283): rows of a page's takes section that are not stored, because a take the section never
 *   listed has their number. Each is named with a free number until a write of its page stores it or finds it gone.
 * - `generation_pending` (GBRA-161 PR 1b, managed sources): items an activated generation still waits on a member
 *   request for (`retire_pending` retirements and pending overwrites, still live), which the next extraction run of the
 *   source resumes, and orphan candidates: pages a `create` member wrote for an activation that never happened, listed
 *   with their activation id and never retired automatically. Either warns; nothing here writes.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import { readGenerationsConfig } from '../../../core/generations/config.ts';
import type { HeldReason } from '../../../core/generations/contract.ts';
import { listHeldGenerationsForInspect, listOrphanedOriginHoldRows, ORPHANED_ORIGIN_KINDS } from '../../../core/engine-sql/generation-holds.ts';
import { evaluateHeldRefusals, generationsPreviewArgv } from '../../../core/generations/repair.ts';
import { listOrphanCandidates, listPendingMembers } from '../../../core/generations/managed.ts';
import { fenceHoldEntries, listOrphanedFenceHolds } from '../../../core/generations/fence.ts';
import { listUnstoredTakes, unstoredTakeLine } from '../../../core/generations/fence-evidence.ts';
import { managedPersistenceEnabled } from '../../../core/persistence/ownership.ts';

const DOCS = 'docs/guides/repair.md#generations';

async function activeSources(engine: BrainEngine, sourceIds?: string[]): Promise<string[]> {
  return sourceIds ?? (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived IS NOT TRUE ORDER BY id')).map(row => row.id);
}

export async function generationRetirementsCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  try {
    const sources = await activeSources(engine, sourceIds);
    const { restoreDays } = await readGenerationsConfig(engine);
    const rows = await engine.executeRaw<{ source_id: string; kind: string; keys: number; items: number; oldest: string | null }>(`
      SELECT g.source_id, g.kind, count(DISTINCT g.id)::int AS keys, count(*)::int AS items, min(g.created_at)::text AS oldest
        FROM derived_generations g JOIN derived_generation_items i ON i.generation_id=g.id AND i.action='retired'
       WHERE g.source_id=ANY($1::text[]) AND g.state='live' AND g.created_at >= now() - interval '1 day' * $2
       GROUP BY g.source_id, g.kind ORDER BY g.source_id, g.kind`, [sources, restoreDays]);
    const bySource = rows.map(row => ({ ...row, keys: Number(row.keys), items: Number(row.items) }));
    const items = bySource.reduce((sum, row) => sum + row.items, 0);
    const details = { items, keys: bySource.reduce((sum, row) => sum + row.keys, 0), restore_days: restoreDays, by_source: bySource, repair: 'generations', docs: DOCS };
    if (!items) return { name: 'generation_retirements', status: 'ok', details, message: `No live generation retired items in the last ${restoreDays} day(s).` };
    const first = bySource[0]!;
    const preview = generationsPreviewArgv({ kind: first.kind, sourceId: first.source_id });
    return { name: 'generation_retirements', status: 'ok', details,
      message: `${items} derived item(s) were retired by ${details.keys} live generation(s) in the last ${restoreDays} day(s) `
        + `(${bySource.map(row => `${row.source_id}/${row.kind}: ${row.items}`).join('; ')}); each is restorable until the purge hold ends. `
        + `Preview a restore with ${preview.join(' ')} (read-only).` };
  } catch (error) {
    return { name: 'generation_retirements', status: 'warn', details: { items: 'unknown' },
      message: `Generation retirements could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}

export async function generationHeldCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  try {
    const sources = await activeSources(engine, sourceIds);
    const heldRows = await listHeldGenerationsForInspect(engine.executeRaw.bind(engine), sources);
    if (!heldRows.length) {
      return {
        name: 'generation_held',
        status: 'ok',
        details: { count: 0, releasable: 0, by_reason: [], repair: 'generations', docs: DOCS },
        message: 'No derived generation is held.',
      };
    }
    const config = await readGenerationsConfig(engine);
    const managed = await managedPersistenceEnabled(engine);
    const refusals = await evaluateHeldRefusals(engine, heldRows, { managed, maxItems: config.maxItems });

    const groups = new Map<string, { source_id: string; kind: string; held_reason: HeldReason; count: number; oldest: string | null; releasableCount: number }>();
    for (const row of heldRows) {
      const groupKey = `${row.source_id}\u0000${row.kind}\u0000${row.held_reason}`;
      const existing = groups.get(groupKey);
      const isReleasable = refusals.get(row.id) === null;
      if (existing) {
        existing.count += 1;
        if (isReleasable) existing.releasableCount += 1;
        if (existing.oldest === null || row.created_at < existing.oldest) existing.oldest = row.created_at;
      } else {
        groups.set(groupKey, {
          source_id: row.source_id,
          kind: row.kind,
          held_reason: row.held_reason as HeldReason,
          count: 1,
          oldest: row.created_at,
          releasableCount: isReleasable ? 1 : 0,
        });
      }
    }
    const byReason = [...groups.values()]
      .sort((a, b) => a.source_id.localeCompare(b.source_id) || a.kind.localeCompare(b.kind) || a.held_reason.localeCompare(b.held_reason))
      .map(({ releasableCount, ...rest }) => ({ ...rest, releasable: releasableCount > 0 }));
    const releasableRows = heldRows.filter(row => refusals.get(row.id) === null);
    const count = heldRows.length;
    const details = { count, releasable: releasableRows.length, by_reason: byReason, repair: 'generations', docs: DOCS };

    const orphanedFences = await listOrphanedFenceHolds(engine, sources);
    const fences = await fenceHoldEntries(engine, sources, { excludeOrphaned: true });
    const orphanedOrigins = await listOrphanedOriginHoldRows(engine.executeRaw.bind(engine), sources, ORPHANED_ORIGIN_KINDS);
    const orphanDetails = {
      ...(orphanedFences.length ? {
        orphaned_fence_holds: orphanedFences.length,
        orphaned_fence_holds_sample: orphanedFences.slice(0, 20).map(({ id: _id, hold_id: _holdId, ...hold }) => hold),
      } : {}),
      ...(orphanedOrigins.length ? {
        orphaned_origin_holds: orphanedOrigins.length,
        orphaned_origin_holds_sample: orphanedOrigins.slice(0, 20).map(row => ({
          source_id: row.source_id,
          kind: row.kind,
          slug: row.origin_slug,
          reason: row.held_reason,
          since: row.created_at,
        })),
      } : {}),
    };
    const summary = byReason.map(row => `${row.source_id}/${row.kind} ${row.held_reason}: ${row.count}`).join('; ');
    const orphanedOriginNote = () => {
      if (!orphanedOrigins.length) return '';
      const first = orphanedOrigins[0]!;
      const preview = generationsPreviewArgv({ kind: first.kind, sourceId: first.source_id }, 'cleanup', { held: true });
      return ` Additionally, ${orphanedOrigins.length} orphaned origin hold(s) belong to physically purged pages; preview cleanup with ${preview.join(' ')} (read-only).`;
    };

    if (fences.length) {
      const fence = fences[0]!;
      const orphanPreview = orphanedFences.length
        ? generationsPreviewArgv({ kind: orphanedFences[0]!.kind, sourceId: orphanedFences[0]!.source_id }, 'cleanup') : null;
      const orphanNote = (orphanPreview
        ? ` Additionally, ${orphanedFences.length} orphaned fence hold(s) belong to purged pages with no remaining rows; preview cleanup with ${orphanPreview.join(' ')} (read-only).` : '')
        + orphanedOriginNote();
      return { name: 'generation_held', status: 'warn', details: { ...details, ...orphanDetails, fence_holds: fences.map(({ fix: _fix, ...hold }) => hold) },
        message: `${count} derived result(s) were held instead of published (${summary}); `
          + 'the previous generation of each key stays live and nothing was retired. '
          + `${fences.length} page(s) lost a facts or takes fence (first: ${fence.slug} in ${fence.source_id}, ${fence.kind} ${fence.reason}, ${fence.rows} row(s) kept); `
          + `whether to restore the section or retire its rows is the user's decision.${orphanNote}`,
        fix: fence.fix };
    }
    if (orphanedFences.length) {
      const firstOrphan = orphanedFences[0]!;
      const preview = generationsPreviewArgv({ kind: firstOrphan.kind, sourceId: firstOrphan.source_id }, 'cleanup');
      return { name: 'generation_held', status: 'warn', details: { ...details, ...orphanDetails },
        message: `${count} derived result(s) were held instead of published (${summary}); `
          + `${orphanedFences.length} orphaned fence hold(s) belong to purged pages with no remaining rows (first: ${firstOrphan.slug} in ${firstOrphan.source_id}, ${firstOrphan.kind} ${firstOrphan.reason}). `
          + `Preview cleanup with ${preview.join(' ')} (read-only).${orphanedOriginNote()}`,
        fix: agentFix(preview, 'Lists each orphaned fence hold whose page and rows no longer exist and prints the preview-bound cleanup command; it writes nothing.', 'generation_held', { docs: DOCS }) };
    }
    if (releasableRows.length) {
      const first = releasableRows[0]!;
      const preview = generationsPreviewArgv({ kind: first.kind, sourceId: first.source_id }, 'release-held');
      return { name: 'generation_held', status: 'warn', details: { ...details, ...orphanDetails },
        message: `${count} derived result(s) were held instead of published (${summary}); `
          + 'the previous generation of each key stays live and nothing was retired. '
          + `Preview ${releasableRows.length} releasable held result(s) with ${preview.join(' ')} (read-only); release only after the user agrees.${orphanedOriginNote()}`,
        fix: agentFix(preview, 'Lists each held result with its reason, attempts and item count and prints the apply command bound to that set; it writes nothing. '
          + 'Releasing is the user\'s call: show them the preview before running the apply.', 'generation_held', { docs: DOCS }) };
    }
    if (orphanedOrigins.length) {
      const firstOrphan = orphanedOrigins[0]!;
      const preview = generationsPreviewArgv({ kind: firstOrphan.kind, sourceId: firstOrphan.source_id }, 'cleanup', { held: true });
      return { name: 'generation_held', status: 'warn', details: { ...details, ...orphanDetails },
        message: `${count} derived result(s) were held instead of published (${summary}); `
          + `${orphanedOrigins.length} orphaned origin hold(s) belong to physically purged pages (first: ${firstOrphan.origin_slug} in ${firstOrphan.source_id}, ${firstOrphan.kind} ${firstOrphan.held_reason}). `
          + `Preview cleanup with ${preview.join(' ')} (read-only).`,
        fix: agentFix(preview, 'Lists each orphaned origin hold whose page was physically purged and prints the preview-bound cleanup command; it writes nothing.', 'generation_held', { docs: DOCS }) };
    }
    const refusalReasons = [...new Set(heldRows.map(row => {
      const text = refusals.get(row.id) ?? '';
      const idx = text.indexOf(': ');
      return idx >= 0 ? text.slice(idx + 2) : text;
    }).filter(Boolean))].slice(0, 4);
    return { name: 'generation_held', status: 'warn', details,
      message: `${count} derived result(s) were held instead of published (${summary}), but none are releasable right now (${refusalReasons.join('; ')}). `
        + 'The previous generation of each key stays live and nothing was retired; these holds clear when their origin page or setting allows the producer to publish a valid successor.' };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    return { name: 'generation_held', status: 'warn', details: { count: 'unknown' },
      message: `Held generations could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}

export async function takesNotStoredCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const docs = 'docs/guides/memory-boundaries.md#takes-not-stored';
  try {
    const { count, rows } = await listUnstoredTakes(engine, await activeSources(engine, sourceIds));
    if (!count) return { name: 'takes_not_stored', status: 'ok', details: { count: 0, rows: [], docs }, message: 'Every takes section row gbrain read is stored.' };
    const first = rows[0]!;
    return { name: 'takes_not_stored', status: 'warn', details: { count, rows, docs },
      message: `${count} row(s) of takes sections are not stored, because another stored take has their number; nothing was deleted and no page was changed. ${unstoredTakeLine(first.slug, first.source_id, first)}`,
      fix: { consent: [], actor: 'user', requires_exclusive: false, ask_user: true,
        why: `The takes section of ${first.slug} (source ${first.source_id}) lists row #${first.row_num}, and number ${first.row_num} belongs to a take that is stored only in the database. gbrain kept that take and did not store the row. `
          + `Edit the page: give the row a free number, such as ${first.free_row_num}, then sync the page and run gbrain takes rebuild ${first.slug} --source-id ${first.source_id}. If the row should not be kept, take it out of the section instead.`,
        user_message: `Row #${first.row_num} in the takes section of ${first.slug} isn't stored, because its number belongs to another take. May I renumber it to ${first.free_row_num}? Both takes are then kept.`,
        verify: { argv: ['gbrain', 'doctor', '--only', 'takes_not_stored', '--json'] }, docs } };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    return { name: 'takes_not_stored', status: 'warn', details: { count: 'unknown' },
      message: `Takes section rows that are not stored could not be listed: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}

export async function generationPendingCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  try {
    const sources = await activeSources(engine, sourceIds);
    const pending = await listPendingMembers(engine, sources);
    const orphans = await listOrphanCandidates(engine, sources);
    const count = (rows: Array<{ source_id: string; kind: string }>) => [...rows.reduce((acc, row) => acc.set(`${row.source_id}/${row.kind}`, (acc.get(`${row.source_id}/${row.kind}`) ?? 0) + 1), new Map<string, number>())]
      .map(([group, n]) => `${group}: ${n}`).join('; ');
    const details = { pending: pending.length, retire_pending: pending.filter(row => row.action === 'retire').length, orphans: orphans.length,
      pending_items: pending.slice(0, 20).map(row => ({ source_id: row.source_id, kind: row.kind, slug: row.slug, action: row.action, activation_id: row.activation_id })),
      orphan_candidates: orphans.slice(0, 20).map(row => ({ source_id: row.source_id, kind: row.kind, slug: row.slug, activation_id: row.activation_id })), docs: DOCS };
    if (!pending.length && !orphans.length) return { name: 'generation_pending', status: 'ok', details, message: 'No activated generation waits on a member request, and no orphan candidate exists.' };
    const parts = [
      ...(pending.length ? [`${pending.length} item(s) of activated generations wait on their member request (${count(pending)}; ${details.retire_pending} retire_pending, still live). `
        + 'The next extraction run of each source resumes them; a page edited since keeps its content.'] : []),
      ...(orphans.length ? [`${orphans.length} orphan candidate(s): pages written for an activation that never happened (${orphans.slice(0, 5).map(row => `${row.source_id}:${row.slug} activation ${row.activation_id}`).join('; ')}). `
        + 'They are never retired automatically; whether to keep or delete each is the user\'s decision.'] : []),
    ];
    const first = orphans[0] ?? pending[0]!;
    const preview = generationsPreviewArgv({ kind: first.kind, sourceId: first.source_id }, 'cleanup');
    return { name: 'generation_pending', status: 'warn', details, message: `${parts.join(' ')} List them with ${preview.join(' ')} (read-only).`,
      fix: agentFix(preview, 'Lists each pending member and orphan candidate with its activation id; it writes nothing. Pending members resume on the next extraction run; orphan candidates stay until the user decides.',
        'generation_pending', { docs: DOCS }) };
  } catch (error) {
    return { name: 'generation_pending', status: 'warn', details: { pending: 'unknown' },
      message: `Pending generation members could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}
