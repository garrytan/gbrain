/**
 * Coverage intervals and the activation baseline (docs/designs/BELIEF_LEDGER.md
 * section 7.1). `enableBeliefLedger` appends `coverage.started`, then baselines
 * each page under its own page key (one snapshot `baseline` event, or one per
 * subject for a page over 1 MiB) and each database-only subject under its slug
 * key, then appends `coverage.complete`, whose recorded_at is the source's
 * watermark. A run is resumable: a page whose baseline for the current run
 * exists is skipped. `disableBeliefLedger` appends `coverage.stopped`; the next
 * enable starts a new interval with a new baseline.
 */
import { randomUUID } from 'node:crypto';
import { withLiveConfigReads } from '../config-snapshot.ts';
import type { BrainEngine } from '../engine.ts';
import { COVERAGE_KEY, pageKey } from './keys.ts';
import { appendBeliefEvents, markBeliefCommits, type BeliefEventDraft } from './append.ts';
import { coverageActive, currentStateHash, readLedgerSource } from './ledger.ts';
import { keyedSubjects, type Subject } from './subjects.ts';
import { readManagedMode } from '../persistence/managed-mode.ts';
import { validateSlug } from '../utils.ts';

export interface CoverageRun { runId: string; resumed: boolean; pages: number; complete: boolean; certified: boolean; unkeyable: string[]; restartsExhausted?: boolean }
const BASELINE_BATCH = 200;
const MAX_INVALIDATED_RESTARTS = 3;
const BASELINE_INVALIDATED_KEY_PREFIX = 'belief.baseline_invalidated_run.';

export const baselineInvalidatedConfigKey = (sourceId: string): string =>
  `${BASELINE_INVALIDATED_KEY_PREFIX}${sourceId}`;

/**
 * Records inside `tx` that an incomplete baseline run (`coverage.started`) was
 * modified by an unjournaled bulk derived-link prune (e.g. `prune-noisy-mentions`).
 * A subsequent `enableBeliefLedger` restarts from a fresh run under `sources FOR UPDATE`
 * so every page receives a consistent post-prune baseline cut with zero drift.
 */
export async function markIncompleteBaselineInvalidated(
  tx: Pick<BrainEngine, 'setConfig'>,
  sourceId: string,
  incarnation: string,
  coverageStartedId: number,
): Promise<void> {
  await tx.setConfig(baselineInvalidatedConfigKey(sourceId), `${incarnation}:${coverageStartedId}`);
}

async function readInvalidatedRun(tx: Pick<BrainEngine, 'getConfig'>, sourceId: string): Promise<string | null> {
  return withLiveConfigReads(() => tx.getConfig(baselineInvalidatedConfigKey(sourceId)));
}

async function clearInvalidatedRun(tx: Pick<BrainEngine, 'unsetConfig'>, sourceId: string): Promise<void> {
  await tx.unsetConfig(baselineInvalidatedConfigKey(sourceId));
}

type Coverage = { type: string; run: string | null; recorded_at: string; id: number };
type CoverageEventSpec = { eventType: string; cause: Record<string, unknown> };

/** The coverage state of the source's current incarnation: its newest coverage event other than `coverage.restored` (a restore never starts or stops recording). */
export async function latestCoverage(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string): Promise<Coverage | null> {
  const [row] = await engine.executeRaw<{ event_type: string; run: string | null; recorded_at: string; id: number }>(`SELECT e.event_type, e.cause->>'run' AS run, e.recorded_at, e.id
    FROM belief_events e JOIN sources s ON s.id = e.source_id AND s.incarnation = e.source_incarnation
    WHERE e.source_id = $1 AND e.subject_kind = 'coverage' AND e.subject_key = $2 AND e.event_type <> 'coverage.restored' ORDER BY e.id DESC LIMIT 1`, [sourceId, COVERAGE_KEY]);
  return row ? { type: row.event_type, run: row.run, recorded_at: new Date(row.recorded_at).toISOString(), id: Number(row.id) } : null;
}

/**
 * Appends the coverage event(s) `decide` picks from the state re-read under the source row FOR UPDATE (which every page-key
 * holder waits on), or nothing when it returns null. Multi-event transitions append sequentially so BIGSERIAL ids preserve
 * exact causal order (e.g. `coverage.stopped` before `coverage.started`).
 */
async function appendCoverage(engine: BrainEngine, sourceId: string,
  decide: (latest: Coverage | null, tx: BrainEngine, incarnation: string) => Promise<CoverageEventSpec | CoverageEventSpec[] | null>): Promise<{ latest: Coverage | null; appended: Record<string, unknown> | null; appendedType: string | null; incarnation: string }> {
  const publicationIds: string[] = [];
  const out = await engine.transaction(async tx => {
    publicationIds.length = 0;
    if (!(await tx.executeRaw('SELECT id FROM sources WHERE id = $1 FOR UPDATE', [sourceId])).length) throw new Error(`source not found: ${sourceId}`);
    const source = (await readLedgerSource(tx, sourceId))!;
    const latest = await latestCoverage(tx, sourceId);
    const next = await decide(latest, tx, source.incarnation);
    const events = next ? (Array.isArray(next) ? next : [next]) : [];
    if (!events.length) return { latest, appended: null, appendedType: null, incarnation: source.incarnation };
    for (const ev of events) {
      const publicationId = randomUUID();
      publicationIds.push(publicationId);
      await appendBeliefEvents(tx, [{ sourceId, incarnation: source.incarnation, lifetime: null, slug: '', subjectKind: 'coverage', subjectKey: COVERAGE_KEY,
        eventType: ev.eventType, trustTier: 'unknown', tierBasis: 'unknown', visibility: 'world', value: null, stateHash: '', cause: { op: ev.eventType, ...ev.cause } }],
      { publicationId, origin: 'live', purgesPossible: false });
    }
    const last = events.at(-1)!;
    return { latest, appended: last.cause, appendedType: last.eventType, incarnation: source.incarnation };
  });
  if (publicationIds.length) await markBeliefCommits(engine, publicationIds);
  return out;
}

/**
 * One page's baseline under its key, in the same form as a creation snapshot (or per subject when over 1 MiB).
 * 'baselined', 'nothing' (no state to baseline, already baselined, or recording stopped) or 'dropped' (drafts that appended nothing).
 */
async function baselinePage(engine: BrainEngine, sourceId: string, slug: string, runId: string): Promise<'baselined' | 'nothing' | 'dropped'> {
  const publicationId = randomUUID();
  const appended = await engine.transaction(async tx => {
    await tx.lockPageKeys([{ sourceId, slug }]);
    const source = await readLedgerSource(tx, sourceId);
    if (!source || !coverageActive(source.coverage)) return null;
    if (!await lacksBaseline(tx, sourceId, slug, runId)) return null;
    const { hash, state, lifetimes } = await currentStateHash(tx, sourceId, source.incarnation, slug);
    const page = state.pages.find(p => p.slug === slug);
    const subjects = keyedSubjects({ incarnation: source.incarnation, lifetimes, pagesBySlug: new Map(page ? [[slug, page]] : []) }, state,
      id => state.pages.find(p => p.id === id)?.visible === false ? 'private' : 'world').filter(s => s.stream === slug);
    const lifetime = page ? lifetimes.get(page.id)! : null;
    const cause = { op: 'baseline', run: runId };
    const drafts: BeliefEventDraft[] = [];
    const perSubject = (list: Subject[]) => list.map((s): BeliefEventDraft => ({ sourceId, incarnation: source.incarnation, lifetime: s.dbOnly && !page ? null : lifetime,
      slug, stream: slug, subjectKind: s.kind, subjectKey: s.key, eventType: 'baseline', trustTier: s.kind === 'link' || s.kind === 'link_transition' ? 'unknown' : s.tier,
      tierBasis: s.kind === 'link' || s.kind === 'link_transition' ? 'unknown' : 'row', visibility: s.visibility, value: s.value, stateHash: hash,
      claimFp: s.claimFp, validFrom: s.validFrom, validUntil: s.validUntil, cause: { ...cause, ...(s.rowNum != null ? { row: s.rowNum } : {}), label: s.label } }));
    if (page) {
      const bound = subjects.filter(s => !s.dbOnly);
      const counts = { facts: bound.filter(s => s.kind === 'fact').length, takes: bound.filter(s => s.kind === 'take').length,
        links: bound.filter(s => s.kind === 'link').length, link_transitions: bound.filter(s => s.kind === 'link_transition').length };
      drafts.push({ sourceId, incarnation: source.incarnation, lifetime, slug, stream: slug, subjectKind: 'page', subjectKey: pageKey(lifetime!), eventType: 'baseline',
        trustTier: page.tier, visibility: page.visible ? 'world' : 'private', value: { revision_after: page.revision, snapshot: !page.large, counts, ...(page.deleted ? { deleted: true } : {}) },
        stateHash: hash, cause });
      if (page.large) drafts.push(...perSubject(bound));
    }
    drafts.push(...perSubject(subjects.filter(s => s.dbOnly)));
    return drafts.length ? appendBeliefEvents(tx, drafts, { publicationId, origin: 'baseline', purgesPossible: source.purgesPossible }) : null;
  });
  if (appended) await markBeliefCommits(engine, [publicationId]);
  return appended === null ? 'nothing' : appended > 0 ? 'baselined' : 'dropped';
}

const lacksBaseline = async (engine: BrainEngine, sourceId: string, slug: string, runId: string) => !(await engine.executeRaw(`SELECT 1 FROM belief_events
  WHERE source_id = $1 AND slug = $2 AND event_type = 'baseline' AND cause->>'run' = $3 LIMIT 1`, [sourceId, slug, runId])).length;

/** Slugs of the source still lacking a baseline in this run: live and soft-deleted pages, then page-less database-only fact subjects. */
async function pendingSlugs(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, runId: string, after: string, skip: readonly string[]): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM (
      SELECT p.slug FROM pages p WHERE p.source_id = $1
      UNION SELECT f.entity_slug FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug IS NULL AND f.expired_at IS NULL AND f.entity_slug IS NOT NULL
      UNION SELECT f.source_markdown_slug FROM facts f WHERE f.source_id = $1 AND f.dimension IS NOT NULL AND f.row_num IS NULL AND f.expired_at IS NULL AND f.source_markdown_slug IS NOT NULL
    ) s WHERE s.slug > $3 AND NOT (s.slug = ANY($4::text[])) AND NOT EXISTS (SELECT 1 FROM belief_events e WHERE e.source_id = $1 AND e.slug = s.slug AND e.event_type = 'baseline' AND e.cause->>'run' = $2)
    ORDER BY s.slug LIMIT ${BASELINE_BATCH}`, [sourceId, runId, after, skip]);
  return rows.map(r => r.slug);
}

/**
 * Starts (or resumes) the source's run and baselines every pending slug. Start, completion and stop are decided under
 * the source row FOR UPDATE: a second enable resumes the open run, a disable during the walk ends it without a
 * `coverage.complete`, and the completion re-checks the pending set (a page renamed onto a slug the cursor already
 * passed is baselined before the watermark). A slug no page key can name, or whose baseline appended nothing, is left
 * out and listed in the completion (`unkeyable_slugs`, `unbaselined_slugs`).
 */
export async function enableBeliefLedger(engine: BrainEngine, sourceId: string): Promise<CoverageRun> {
  const start = await appendCoverage(engine, sourceId, async (latest, tx, incarnation) => {
    if (latest?.type === 'coverage.complete') return null;
    if (latest?.type === 'coverage.started') {
      const invalidated = await readInvalidatedRun(tx, sourceId);
      if (invalidated && invalidated === `${incarnation}:${latest.id}`) {
        await clearInvalidatedRun(tx, sourceId);
        return [
          { eventType: 'coverage.stopped', cause: { run: latest.run, reason: 'incomplete_baseline_restarted' } },
          { eventType: 'coverage.started', cause: { run: randomUUID() } },
        ];
      }
      return null;
    }
    await clearInvalidatedRun(tx, sourceId);
    return { eventType: 'coverage.started', cause: { run: randomUUID() } };
  });
  const certified = await readManagedMode(engine);
  if (start.latest?.type === 'coverage.complete') return { runId: start.latest.run ?? '', resumed: true, pages: 0, complete: true, certified, unkeyable: [] };
  let runId = start.appended ? String(start.appended.run) : start.latest!.run!;
  let resumed = !start.appended;
  let restarts = 0;
  let restartsExhausted = false;
  const unkeyable: string[] = [];
  const unbaselined: string[] = [];
  const attempted = new Set<string>();
  let pages = 0;
  for (let walk = 0; ; walk++) {
    const skip = () => walk ? [...unkeyable, ...attempted] : unkeyable;
    for (let after = '', slugs = await pendingSlugs(engine, sourceId, runId, after, skip()); slugs.length; slugs = await pendingSlugs(engine, sourceId, runId, after, skip())) {
      for (const slug of slugs) {
        try { validateSlug(slug); } catch { unkeyable.push(slug); continue; }
        attempted.add(slug);
        const outcome = await baselinePage(engine, sourceId, slug, runId);
        if (outcome === 'baselined') pages++;
        if (outcome === 'dropped') unbaselined.push(slug);
      }
      after = slugs[slugs.length - 1]!;
      const latest = await latestCoverage(engine, sourceId);
      if (latest?.type !== 'coverage.started' || latest.run !== runId) break;
      const invalidated = await readInvalidatedRun(engine, sourceId);
      if (invalidated && invalidated === `${start.incarnation}:${latest.id}`) break;
    }
    restartsExhausted = false;
    const end = await appendCoverage(engine, sourceId, async (latest, tx, incarnation) => {
      if (latest?.type !== 'coverage.started' || latest.run !== runId) return null;
      const invalidated = await readInvalidatedRun(tx, sourceId);
      if (invalidated && invalidated === `${incarnation}:${latest.id}`) {
        if (restarts >= MAX_INVALIDATED_RESTARTS) {
          restartsExhausted = true;
          return null;
        }
        await clearInvalidatedRun(tx, sourceId);
        return [
          { eventType: 'coverage.stopped', cause: { run: runId, reason: 'incomplete_baseline_restarted' } },
          { eventType: 'coverage.started', cause: { run: randomUUID() } },
        ];
      }
      if ((await pendingSlugs(tx, sourceId, runId, '', [...unkeyable, ...attempted])).length) return null;
      await clearInvalidatedRun(tx, sourceId);
      const [done] = await tx.executeRaw<{ n: number }>(`SELECT count(DISTINCT slug)::int AS n FROM belief_events WHERE source_id = $1 AND event_type = 'baseline' AND cause->>'run' = $2`,
        [sourceId, runId]);
      return { eventType: 'coverage.complete', cause: { run: runId, certified, pages: Number(done?.n ?? 0), ...(unkeyable.length ? { unkeyable_slugs: unkeyable } : {}),
        ...(unbaselined.length ? { unbaselined_slugs: unbaselined } : {}) } };
    });
    if (end.appendedType === 'coverage.started') {
      runId = String(end.appended!.run);
      resumed = false;
      restarts++;
      pages = 0;
      attempted.clear();
      unbaselined.length = 0;
      unkeyable.length = 0;
      walk = -1;
      continue;
    }
    if (restartsExhausted) {
      return { runId, resumed, pages, complete: false, certified: false, unkeyable, restartsExhausted: true };
    }
    const complete = end.appendedType === 'coverage.complete' || (end.latest?.type === 'coverage.complete' && end.latest.run === runId);
    if (complete || end.latest?.type !== 'coverage.started' || end.latest.run !== runId) {
      return { runId, resumed, pages, complete, certified: complete && certified, unkeyable };
    }
  }
}

export async function disableBeliefLedger(engine: BrainEngine, sourceId: string): Promise<boolean> {
  const out = await appendCoverage(engine, sourceId, async (latest, tx) => {
    if (!latest || latest.type === 'coverage.stopped') return null;
    await clearInvalidatedRun(tx, sourceId);
    return { eventType: 'coverage.stopped', cause: { run: latest.run } };
  });
  return !!out.appended;
}
