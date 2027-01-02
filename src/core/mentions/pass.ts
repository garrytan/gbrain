/**
 * The mention pass: keeps entity pages' derived aliases and every page's
 * `link_source='mentions'` links current, incrementally, from `gbrain extract
 * --stale` and the managed stale path (sync's inline extraction stays
 * link-only).
 *
 * One pass, per source in scope:
 *   1. Policy. `auto_link=false` or `mentions.auto_link=false` removes plain
 *      mention links and derived alias rows once and records `disabled`;
 *      re-enabling makes every page due. A change of the policy fingerprint
 *      (linkable type set, cross-source policy, ignore list, alias deny list,
 *      multi-word aliases, sibling merge) makes every page due once. The
 *      status row records the extractor versions its count reflects; when
 *      they differ from this binary's, `pending` is recounted once.
 *   2. Alias refresh: linkable entity pages whose derived aliases were
 *      refreshed at another content revision (or alias version) get their
 *      `declared` and `subject` rows rewritten; pages that stopped being
 *      entities lose them. Frontmatter rows are never touched. Managed
 *      brains write through the coordinated writer (`page_aliases` is guarded).
 *   3. Authoritative gazetteer: a pack or alias read that fails writes
 *      nothing and records `failed` with the error.
 *   4. Entry diff: the gazetteer's (source, name, target, case) entries are
 *      compared with the saved set under an advisory lock; on change the set
 *      is saved, the source generation bumps, and only pages the change can
 *      affect are marked due (pages linking to a removed or retargeted
 *      target, plus pages whose text matches an added name or contains a
 *      removed one through the real tokenizer, prefiltered by a substring
 *      superset, one batch of pages per statement). That scan has half the
 *      time left in the run; pages it did not reach are marked due too. With
 *      no time left the set is not saved this run, and the source stays
 *      pending (coverage reads it as pending even with no page due).
 *   5. Reconcile due pages (content revision, extractor version or an
 *      invalidation differs): per batch, publish only when the source
 *      generations and each page's content revision are unchanged since the
 *      scan read them (conditional publish), so an edit or a gazetteer change
 *      during the scan leaves the page due. Only plain mention rows are
 *      touched; `typed_ner` rows stay (one stored before links were marked gets its mark, closed-mark.ts).
 *   6. Status row (also written when a step throws or the pass is aborted:
 *      state `failed` with the step and error): state, pending pages (mention-due pages plus linkable
 *      entity pages with stale derived aliases, counted when the pass ends
 *      or its deadline stops it), last pass, generation. `coverage` on
 *      entity cards and get_backlinks reads it.
 *
 * Archived sources are skipped: their names are not entries, their pages are not scanned, and a link from an active page
 * into one is neither dropped nor counted as covering an active page's mention. Under cross-source linking the archived
 * set is part of the policy fingerprint, so archiving or restoring a source makes every page due again. One pass reads the
 * set once and names, scanned pages and droppable links all follow it, so a restore during the pass drops nothing (#11441).
 *
 * MENTION_EXTRACTOR_VERSION is separate from LINK_EXTRACTOR_VERSION_TS, so a
 * gazetteer change never reruns link or timeline extraction.
 *
 * A segmented page (body in segments, NULL body columns) is scanned block by
 * block (page-body/segment-blocks.ts), the title first, keeping each target's
 * first mention, and incrementally: each run's mentions are stored on its
 * page_segment_derivations row keyed by its text, the gazetteer's digest and
 * the scan options, so only runs that changed are read again. A name whose
 * tokens straddle a segment cut (a blank line, heading, dated line or message
 * boundary) is not matched. A gazetteer change
 * marks every segmented page in scope due (no SQL prefilter reads its body).
 * Derived aliases are still refreshed for inline entity pages only.
 */

import { createHash } from 'node:crypto';
import type { BrainEngine, LinkBatchInput } from '../engine.ts';
import { pipelined } from '../page-state/transactions.ts';
import { isCrossSourceLinksEnabled } from '../link-extraction.ts';
import {
  buildGazetteer, entryNameNorm, findMentionedEntities, findMentionedEntitiesInPrepared, gazetteerEntryKeys, prepareMentionScan, tokenizeTitle,
  type FindMentionsOpts, type Gazetteer, type GazetteerEntry, type GazetteerEntryKey, type Mention,
} from '../by-mention.ts';
import { bodyBlocks, detachedValue } from '../page-body/segment-blocks.ts';
import { commitRuns, derivationScope, keyDigest, planRuns, readRuns, SegmentDerivationRaced, type DeriveRun } from '../page-body/segment-derive.ts';
import { canonicalJson } from '../belief/keys.ts';
import { beliefCoveredSources, unmanagedBeliefPoint } from '../belief/projection-point.ts';
import { classifyItemFailure } from '../item-failure.ts';
import { activeSourceIds, linkableTypesFor, loadSourcePack, parseNameList, readMentionPolicy, type MentionPolicy, type PackTypes } from './policy.ts';
import { deriveEntityAliases, type DerivedAlias } from './aliases.ts';
import { normalizeAliasList } from '../search/alias-normalize.ts';
import { withCoordinatedWrite } from '../persistence/context.ts';
import { maintenanceAttribution } from '../persistence/attribution.ts';
import { managedPersistenceEnabled } from '../persistence/ownership.ts';

import { rethrowIfAborted } from '../abort-check.ts';
import { closedMark, closedRank, holdsClosedRowsSql, holdsUnmarkedSql, isBodyLink, isDatedLink, LINKS_MARKED_SINCE_SQL } from '../closed-mark.ts';
import { closedMarkAt, closedRanges, closesTheRest } from '../closed-text.ts';
import { ALIAS_DERIVATION_VERSION, MARKING_MENTION_VERSION, MENTION_EXTRACTOR_VERSION } from './versions.ts';

export { ALIAS_DERIVATION_VERSION, MENTION_EXTRACTOR_VERSION };

const RECONCILE_BATCH = 200;
const ALIAS_BATCH = 200;
const PREFILTER_BATCH = 500;

export type MentionState = 'complete' | 'pending' | 'disabled' | 'failed';

export interface MentionPassResult {
  /** Pages whose mention links were reconciled and published. */
  pages: number;
  created: number;
  removed: number;
  /** Pages left due because they (or the gazetteer) changed during the scan. */
  skipped: number;
  /** Entity pages whose derived alias rows changed. */
  aliasPages: number;
  /** Mention-due pages after the pass. */
  remaining: number;
  state: MentionState;
  error?: string;
  /** Pages whose own content the scanner refused (a run it must read whole is over its bound); they stay due and the pass goes on. */
  failed?: number;
  failures?: MentionPageFailure[];
}

export interface MentionPageFailure { slug: string; source_id: string; code: string; message: string }

/** The failed pages a pass lists; `failed` still counts every one. */
export const MENTION_FAILURE_REPORT_LIMIT = 20;

export interface MentionPassOpts {
  sourceId?: string;
  /** Epoch ms; the pass stops between batches after it. Absent = run to completion. */
  deadline?: number;
  /** Maximum pages to reconcile in this pass (absent = unbounded). */
  maxPages?: number;
  signal?: AbortSignal;
  /** Test seam: runs after a batch is scanned and before it is published. */
  beforePublish?: (pageIds: number[]) => Promise<void>;
}

const DUE_PREDICATE = `(s.page_id IS NULL OR s.mention_revision IS DISTINCT FROM p.knowledge_revision OR s.mention_version IS DISTINCT FROM $2)`;

/** Mention-due live pages of active sources, over all of them or in one source. */
export async function countMentionDuePages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId?: string): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
      WHERE p.deleted_at IS NULL AND ($1::text IS NULL OR p.source_id = $1) AND ${DUE_PREDICATE}
        AND p.source_id NOT IN (SELECT id FROM sources WHERE archived)`,
    [sourceId ?? null, MENTION_EXTRACTOR_VERSION]);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Index-due live pages of one source: mention-due pages plus linkable entity
 * pages (`types`) whose derived aliases are behind their content or
 * ALIAS_DERIVATION_VERSION. The status row's `pending` holds this count.
 */
export async function countIndexDuePages(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, types: string[]): Promise<number> {
  const rows = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
      WHERE p.deleted_at IS NULL AND p.source_id = $1 AND (${DUE_PREDICATE}
        OR (p.type = ANY($3::text[]) AND (s.alias_revision IS DISTINCT FROM p.knowledge_revision OR s.alias_version IS DISTINCT FROM $4)))`,
    [sourceId, MENTION_EXTRACTOR_VERSION, types, ALIAS_DERIVATION_VERSION]);
  return Number(rows[0]?.n ?? 0);
}

/**
 * The extractor versions a status row's `pending` count reflects, stored after
 * the policy hash in `mention_index_status.policy_fingerprint`
 * (`<hash>;v<mention>.<alias>`). A row without it, or with other versions,
 * was counted by another binary.
 */
export const INDEX_VERSION_STAMP = `v${MENTION_EXTRACTOR_VERSION}.${ALIAS_DERIVATION_VERSION}`;

export function splitStoredFingerprint(stored: string | null | undefined): { hash: string | null; versions: string | null } {
  if (!stored) return { hash: null, versions: null };
  const at = stored.indexOf(';');
  return at < 0 ? { hash: stored, versions: null } : { hash: stored.slice(0, at), versions: stored.slice(at + 1) };
}

/** The active sources a pass covers (one, or all of them), and every archived source. */
async function mentionSourceScope(engine: BrainEngine, sourceId?: string): Promise<{ sources: string[]; active: string[]; archived: string[] }> {
  const [live, all] = await Promise.all([activeSourceIds(engine), engine.listMentionSourceIds().then(rows => rows.map(r => r.id))]);
  const active = all.filter(id => live.has(id));
  return { sources: sourceId ? active.filter(id => id === sourceId) : active, active, archived: all.filter(id => !live.has(id)) };
}

/**
 * Stable mention policy fingerprint. Omits `allow` when empty so brains without
 * `mentions.allow` keep their pre-upgrade hash and avoid an unbatched full-corpus
 * rescan on upgrade (GST-5451); omits `archived` likewise when no source is archived
 * or names never cross sources.
 */
export function policyFingerprint(types: string[], crossSource: boolean, policy: MentionPolicy, archived: readonly string[] = []): string {
  const allow = [...(policy.allow ?? [])].map(n => n.toLowerCase()).sort();
  return createHash('sha256').update(JSON.stringify({
    types, crossSource, ignore: [...policy.ignore].map(n => n.toLowerCase()).sort(),
    ...(allow.length ? { allow } : {}),
    ...(crossSource && archived.length ? { archived: [...archived].sort() } : {}),
    aliasDeny: [...policy.aliasDeny].map(n => n.toLowerCase()).sort(), multiword: policy.multiwordAliases, siblings: policy.siblingMerge,
  })).digest('hex').slice(0, 16);
}

async function writeStatus(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, patch: {
  state: MentionState; pending?: number; error?: string | null; lastPassAt?: string | null; bumpGeneration?: boolean; fingerprint?: string | null;
}): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO mention_index_status (source_id, generation, state, pending, counted_at, last_pass_at, policy_fingerprint, error, updated_at)
     VALUES ($1, CASE WHEN $6::boolean THEN 1 ELSE 0 END, $2, COALESCE($3::int, 0), now(), $4::timestamptz, $7, $5, now())
     ON CONFLICT (source_id) DO UPDATE SET
       state = EXCLUDED.state,
       pending = COALESCE($3::int, mention_index_status.pending),
       counted_at = CASE WHEN $3::int IS NULL THEN mention_index_status.counted_at ELSE now() END,
       last_pass_at = COALESCE($4::timestamptz, mention_index_status.last_pass_at),
       error = $5,
       generation = mention_index_status.generation + CASE WHEN $6::boolean THEN 1 ELSE 0 END,
       policy_fingerprint = CASE WHEN $8::boolean THEN $7 ELSE mention_index_status.policy_fingerprint END,
       updated_at = now()`,
    [sourceId, patch.state, patch.pending ?? null, patch.lastPassAt ?? null, patch.error ?? null, patch.bumpGeneration === true,
      patch.fingerprint ?? null, patch.fingerprint !== undefined]);
}

/**
 * #9548: a disable (exclusive) and each reconcile batch reading the source's generation (shared) take this first, before page
 * keys or status rows: a journaled disable locks its origin pages, which a cross-source batch holding the status row links to.
 */
async function lockMentionSources(tx: Pick<BrainEngine, 'executeRaw'>, sourceIds: string[], shared: boolean): Promise<void> {
  await tx.executeRaw(`SELECT count(${shared ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock'}(hashtext('gbrain:mention-publish:' || s)::bigint))
    FROM (SELECT DISTINCT s FROM unnest($1::text[]) AS x(s) ORDER BY s) k`, [sourceIds]);
}

/** Run `fn` in a transaction; on a managed brain, as a coordinated write for `sourceId` (page_aliases is guarded). */
async function aliasWrite<T>(engine: BrainEngine, managed: boolean, sourceId: string, fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  if (!managed) return engine.transaction(fn);
  const attribution = await maintenanceAttribution(engine);
  return engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => fn(tx), attribution));
}

/**
 * Replace one page's derived alias rows (declared, subject) with what its
 * current title and body yield, inside the caller's transaction (import and
 * `reindex --aliases`; on a managed brain the caller holds the coordinated
 * write). A page that is not a linkable entity, or linking that is off,
 * leaves no derived rows. Frontmatter rows are untouched.
 */
export async function writeDerivedAliases(
  tx: Pick<BrainEngine, 'replaceDerivedAliases' | 'executeRaw' | 'getConfig'> & Partial<Pick<BrainEngine, 'lockPageKeys'>>,
  sourceId: string,
  page: { slug: string; title: string | null; type: string | null; compiled_truth: string | null; timeline?: string | null; frontmatter?: Record<string, unknown> | null },
  opts: { pack?: PackTypes | null; policy?: MentionPolicy | null } = {},
): Promise<number> {
  // A config read that fails (null policy) leaves the rows for the next sweep rather than failing the caller's write.
  const policy = opts.policy !== undefined ? opts.policy : await readMentionPolicy(tx).catch(() => null);
  if (!policy) return 0;
  const types = policy.enabled ? linkableTypesFor(opts.pack !== undefined ? opts.pack : await loadSourcePack(tx, sourceId), policy) : [];
  const aliases = types.includes(page.type ?? '') ? deriveEntityAliases(page, aliasOptsOf(policy)).aliases : [];
  if (typeof tx.lockPageKeys === 'function') await tx.lockPageKeys([{ sourceId, slug: page.slug }]);
  await tx.replaceDerivedAliases(page.slug, sourceId, aliases);
  return aliases.length;
}

/**
 * Import's alias projection: the page's frontmatter aliases and, for a
 * linkable entity page, its derived aliases. Import never loads a schema
 * pack itself: it uses the pack the caller already resolved (none: the four
 * always-linkable types), and the next sweep refreshes with the source's pack.
 * The caller reads the mention policy before its transaction opens.
 */
export async function writePageAliases(tx: BrainEngine, slug: string, sourceId: string,
  page: { title: string; type: string; compiled_truth: string; timeline: string; frontmatter: Record<string, unknown> }, pack: unknown,
  policy: MentionPolicy | null): Promise<void> {
  // #5984: the frontmatter and derived rows are independent; their statements are pipelined, in the caller's transaction.
  await pipelined(tx, [
    () => tx.setPageAliases(slug, sourceId, normalizeAliasList(page.frontmatter.aliases), { inline: true }),
    () => writeDerivedAliases(tx, sourceId, { slug, ...page }, { pack: (pack as PackTypes | undefined) ?? null, policy }),
  ]);
}

/** Turn the index off for one source: plain mention links, derived aliases, entries and page state go; typed_ner rows stay. */
async function disableSource(engine: BrainEngine, managed: boolean, sourceId: string): Promise<number> {
  let beliefs = null as ReturnType<typeof unmanagedBeliefPoint> | null;
  const removed = await aliasWrite(engine, managed, sourceId, async tx => {
    await lockMentionSources(tx, [sourceId], false);
    // #9548: on a belief-covered source the removed links are journaled like the reconcile's; only origins whose page keys are held are swept.
    const origins = (await beliefCoveredSources(tx, [sourceId])).has(sourceId) ? (await tx.executeRaw<{ slug: string }>(
      `SELECT DISTINCT f.slug FROM links l JOIN pages f ON f.id = l.from_page_id
        WHERE f.source_id = $1 AND l.link_source = 'mentions' AND (l.link_kind IS NULL OR l.link_kind = 'plain')`, [sourceId])).map(r => r.slug) : null;
    const unlink = async () => (await tx.executeRaw<{ id: number }>(
      `DELETE FROM links l USING pages f
        WHERE f.id = l.from_page_id AND f.source_id = $1 AND l.link_source = 'mentions'
          AND (l.link_kind IS NULL OR l.link_kind = 'plain') AND ($2::text[] IS NULL OR f.slug = ANY($2::text[])) RETURNING l.id`, [sourceId, origins])).length;
    if (origins?.length) beliefs = unmanagedBeliefPoint(sourceId, origins, 'mention_pass');
    const unlinked = beliefs ? await beliefs.run(tx, unlink) : await unlink();
    await tx.executeRaw(`DELETE FROM page_aliases WHERE source_id = $1 AND origin IN ('declared','subject')`, [sourceId]);
    await tx.executeRaw('DELETE FROM mention_gazetteer_entries WHERE source_id = $1', [sourceId]);
    await tx.executeRaw('DELETE FROM page_mention_state WHERE source_id = $1', [sourceId]);
    await writeStatus(tx, sourceId, { state: 'disabled', pending: 0, error: null, bumpGeneration: true, fingerprint: null });
    return unlinked;
  });
  await beliefs?.commit(engine);
  return removed;
}

interface DuePage { id: number; slug: string; source_id: string; revision: string; title: string | null; type: string | null;
  compiled_truth: string | null; timeline: string | null; mention_ignore: unknown; frontmatter?: Record<string, unknown> | null; body_storage?: string; unmarked?: boolean; links_behind?: boolean; closed_rows?: boolean; first_marking?: boolean }

/** Each target's mention among the blocks added so far: the first one, or the one from the most open text (closed-text.ts). */
class PageMentionSet {
  readonly found = new Map<string, Mention>();
  private closedRegion: string | null = null;
  /** `region` names the block's page region: a table marker that nothing closes closes the rest of it. */
  add(mentions: Mention[], at: number, region = '', closes = false): void {
    for (const mention of mentions) {
      const m = region && this.closedRegion === region ? { ...mention, origin_field: 'closed_text' as const } : mention;
      const key = `${m.source_id}\0${m.slug}`, prior = this.found.get(key);
      if (!prior || closedRank(m.origin_field) < closedRank(prior.origin_field)) this.found.set(key, { ...m, offset: m.offset + at });
    }
    if (closes) this.closedRegion = region;
  }
}

/**
 * What one run of a segmented body holds for the mention pass: its UTF-16 length, each target's mention in it (offset
 * run-local) and whether a table marker in it is never closed.
 */
interface MentionRunOutput { chars: number; mentions: Mention[]; closesTheRest?: boolean }

const gazetteerDigests = new WeakMap<Gazetteer, string>();

/** A digest of every gazetteer entry (all fields), computed once per gazetteer object: the input a body run's mentions depend on. */
function gazetteerDigest(gazetteer: Gazetteer): string {
  let digest = gazetteerDigests.get(gazetteer);
  if (digest === undefined) {
    digest = keyDigest(canonicalJson([...gazetteer].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
    gazetteerDigests.set(gazetteer, digest);
  }
  return digest;
}

/**
 * The body mentions of a segmented page per run (spec 8.2 mentions), in page order: runs whose rows match the gazetteer,
 * the scan options and their text are reused, the others are scanned block by block and stored. Null when the page is
 * not segmented.
 */
async function segmentedRunMentions(engine: BrainEngine, p: { id: number; slug: string; source_id: string }, gazetteer: Gazetteer,
  opts: FindMentionsOpts): Promise<Array<{ run: DeriveRun; output: MentionRunOutput }> | null> {
  const scope = await derivationScope(engine, p);
  if (!scope) return null;
  const inputs = { extractor: MENTION_EXTRACTOR_VERSION, gazetteer: gazetteerDigest(gazetteer), opts, separator: '\n\n' };
  const plan = await planRuns<MentionRunOutput>(engine, 'mentions', scope, () => inputs);
  const fresh = new Map(plan.todo.map(run => [run.index, { chars: 0, set: new PageMentionSet(), closes: false }]));
  await readRuns(engine, scope, new Set(fresh.keys()), (run, block) => {
    const out = run && fresh.get(run.index);
    if (!out) return;
    const closes = closesTheRest(block.text);
    out.set.add(detachedValue(findMentionedEntities(block.text, gazetteer, opts)), out.chars, run.region, closes);
    out.closes ||= closes;
    out.chars += block.text.length;
  }, { separator: '\n\n' });
  const outputs = new Map([...fresh].map(([index, { chars, set, closes }]): [number, MentionRunOutput] => [index, { chars, mentions: [...set.found.values()], ...(closes ? { closesTheRest: true } : {}) }]));
  await commitRuns(engine, 'mentions', scope, outputs, () => inputs);
  return scope.runs.map(run => ({ run, output: outputs.get(run.index) ?? plan.current.get(run.index)! }));
}

/**
 * findMentionedEntities over `${title}\n\n${compiled_truth}\n\n${timeline}`; a segmented body is scanned block by block,
 * incrementally (segmentedRunMentions), or in a full pass when its body moves during the read.
 */
export async function pageMentions(engine: BrainEngine,
  p: { id: number; slug: string; source_id: string; title: string | null; compiled_truth?: string | null; timeline?: string | null; body_storage?: string | null },
  gazetteer: Gazetteer, opts: FindMentionsOpts): Promise<Mention[]> {
  if (p.body_storage !== 'segmented') {
    return (p.title || p.compiled_truth || p.timeline) ? findMentionedEntities(`${p.title ?? ''}\n\n${p.compiled_truth ?? ''}\n\n${p.timeline ?? ''}`, gazetteer, opts) : [];
  }
  const set = new PageMentionSet();
  set.add(findMentionedEntities(p.title ?? '', gazetteer, opts), 0);
  const base = (p.title ?? '').length + 2;
  const runs = await segmentedRunMentions(engine, p, gazetteer, opts).catch(error => {
    if (error instanceof SegmentDerivationRaced) return null;
    throw error;
  });
  if (!runs) {
    for await (const block of bodyBlocks(engine, p, { separator: '\n\n' })) set.add(findMentionedEntities(block.text, gazetteer, opts), base + block.at, block.region ?? '', closesTheRest(block.text));
    return [...set.found.values()];
  }
  let at = base;
  for (const { run, output } of runs) {
    if (run.region === 'timeline' && (run.index === 0 || runs[run.index - 1]!.run.region === 'truth')) at += 2;
    set.add(output.mentions, at, run.region, output.closesTheRest);
    at += output.chars;
  }
  return [...set.found.values()];
}

/** Alias derivation options from the mention policy (`mentions.alias_deny`, `mentions.multiword_aliases`). */
export function aliasOptsOf(policy: Pick<MentionPolicy, 'aliasDeny' | 'multiwordAliases'>): { deny: string[]; multiword: boolean } {
  return { deny: policy.aliasDeny, multiword: policy.multiwordAliases };
}

/** Refresh derived alias rows of due entity pages in one source; returns pages whose rows changed. */
async function refreshAliases(engine: BrainEngine, managed: boolean, sourceId: string, types: string[], deadline: number, policy: MentionPolicy): Promise<number> {
  let changed = 0;
  // Pages that stopped being linkable entities (retype, pack change, deletion) lose their derived rows.
  const stale = await engine.executeRaw<{ slug: string }>(
    `SELECT DISTINCT pa.slug FROM page_aliases pa
       LEFT JOIN pages p ON p.slug = pa.slug AND p.source_id = pa.source_id
      WHERE pa.source_id = $1 AND pa.origin IN ('declared','subject')
        AND (p.id IS NULL OR p.deleted_at IS NOT NULL OR NOT (p.type = ANY($2::text[])))`, [sourceId, types]);
  if (stale.length) {
    await aliasWrite(engine, managed, sourceId, tx => tx.executeRaw(
      `DELETE FROM page_aliases WHERE source_id = $1 AND slug = ANY($2::text[]) AND origin IN ('declared','subject')`,
      [sourceId, stale.map(r => r.slug)]));
    changed += stale.length;
  }
  let after = 0;
  for (;;) {
    if (Date.now() > deadline) break;
    const pages = await engine.executeRaw<DuePage>(
      `SELECT p.id, p.slug, p.source_id, p.knowledge_revision::text AS revision, p.title, p.type, p.compiled_truth, p.timeline, NULL AS mention_ignore, p.frontmatter
         FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.body_storage = 'inline' AND p.type = ANY($2::text[]) AND p.id > $3
          AND (s.page_id IS NULL OR s.alias_revision IS DISTINCT FROM p.knowledge_revision OR s.alias_version IS DISTINCT FROM $4)
        ORDER BY p.id LIMIT $5`, [sourceId, types, after, ALIAS_DERIVATION_VERSION, ALIAS_BATCH]);
    if (!pages.length) break;
    after = pages[pages.length - 1]!.id;
    const desired = new Map(pages.map(p => [p.slug, deriveEntityAliases(p, aliasOptsOf(policy)).aliases]));
    const existing = await engine.executeRaw<{ slug: string; alias_norm: string; origin: string; case_sensitive: boolean; alias_text: string | null }>(
      `SELECT slug, alias_norm, origin, case_sensitive, alias_text FROM page_aliases
        WHERE source_id = $1 AND slug = ANY($2::text[]) AND origin IN ('declared','subject')`, [sourceId, pages.map(p => p.slug)]);
    const key = (a: { alias_norm: string; origin: string; case_sensitive: boolean; alias_text: string | null }) =>
      `${a.alias_norm}\0${a.origin}\0${a.case_sensitive}\0${a.case_sensitive ? a.alias_text : ''}`;
    const have = new Map<string, Set<string>>();
    for (const row of existing) {
      const set = have.get(row.slug) ?? new Set<string>();
      set.add(key(row));
      have.set(row.slug, set);
    }
    const rewrite = pages.filter(p => {
      const want = new Set((desired.get(p.slug) ?? []).map(a => key({ ...a, alias_text: a.alias_text })));
      const got = have.get(p.slug) ?? new Set<string>();
      return want.size !== got.size || [...want].some(k => !got.has(k));
    });
    await aliasWrite(engine, managed, sourceId, async tx => {
      if (rewrite.length && typeof tx.lockPageKeys === 'function') {
        await tx.lockPageKeys(rewrite.map(p => ({ sourceId, slug: p.slug })));
      }
      const current = new Map((await tx.executeRaw<{ id: number; revision: string }>(
        `SELECT id, knowledge_revision::text AS revision FROM pages WHERE id = ANY($1::int[]) AND deleted_at IS NULL`,
        [pages.map(p => p.id)])).map(r => [Number(r.id), r.revision]));
      const fresh = pages.filter(p => current.get(Number(p.id)) === p.revision);
      const freshRewrite = rewrite.filter(p => current.get(Number(p.id)) === p.revision);
      if (freshRewrite.length) {
        await tx.executeRaw(`DELETE FROM page_aliases WHERE source_id = $1 AND slug = ANY($2::text[]) AND origin IN ('declared','subject')`,
          [sourceId, freshRewrite.map(p => p.slug)]);
        const rows = freshRewrite.flatMap(p => (desired.get(p.slug) ?? []).map((a: DerivedAlias) => ({ slug: p.slug, ...a })));
        if (rows.length) {
          await tx.executeRaw(
            `INSERT INTO page_aliases (source_id, alias_norm, slug, origin, case_sensitive, alias_text)
             SELECT $1, a, s, o, c::boolean, t FROM unnest($2::text[], $3::text[], $4::text[], $5::text[], $6::text[]) AS x(a, s, o, c, t)
             ON CONFLICT DO NOTHING`,
            [sourceId, rows.map(r => r.alias_norm), rows.map(r => r.slug), rows.map(r => r.origin), rows.map(r => String(r.case_sensitive)), rows.map(r => r.alias_text)]);
        }
      }
      if (fresh.length) {
        await tx.executeRaw(
          `INSERT INTO page_mention_state (page_id, source_id, alias_revision, alias_version, aliases_refreshed_at)
           SELECT id, $1, rev::uuid, $4, now() FROM unnest($2::int[], $3::text[]) AS x(id, rev)
           ON CONFLICT (page_id) DO UPDATE SET alias_revision = EXCLUDED.alias_revision, alias_version = EXCLUDED.alias_version,
             aliases_refreshed_at = EXCLUDED.aliases_refreshed_at`,
          [sourceId, fresh.map(p => p.id), fresh.map(p => p.revision), ALIAS_DERIVATION_VERSION]);
      }
      changed += freshRewrite.length;
    });
  }
  return changed;
}

/**
 * Live pages in `sourceIds` whose text the mini-gazetteer of `added` matches (real tokenizer, substring-superset prefilter),
 * scanned in page-id order until `deadline`, PREFILTER_BATCH pages per statement whether they match or not (so one
 * statement never reads a whole source looking for a rare name). `through` is the last page id read when the deadline stopped the scan, null
 * when every page was read.
 */
/**
 * Shared bounded scanner behind `pagesMatchingNames` and multi-source `saveAllEntries` (#10644 part 2):
 *   1. Keeps each statement bounded to `PREFILTER_BATCH` (500) page ids so deadlines stop cleanly at batch edges.
 *   2. When `scopeAllSources` is true (cross-source pass covering every source), omits `source_id = ANY($1::text[])`
 *      so Postgres walks `pages_pkey` in O(500) per batch instead of BitmapOr+Sort over 1,400 source ids.
 *   3. Returns only matched rows plus 1 sentinel row per non-matching window (cutting wire payload ~500x) and stops
 *      immediately when a window has fewer than `PREFILTER_BATCH` rows.
 */
export async function pagesMatchingNames(
  engine: BrainEngine,
  sourceIds: string[],
  added: Gazetteer,
  allowCrossSource: boolean,
  deadline: number,
  scopeAllSources = false,
  onSqlRow?: (row: { id: number; slug: string; source_id: string; body_storage: string; body: string }) => void,
): Promise<{ ids: number[]; through: number | null }> {
  if (added.size === 0) return { ids: [], through: null };
  const out: number[] = [];
  const names = [...added.values()].flat().map(e => e.tokens.filter(t => /^[\x20-\x7e]+$/.test(t)));
  const ascii = names.length > 0 && names.every(tokens => tokens.length > 0);
  const patterns = [...new Set(names.map(tokens => `%${tokens.map(t => t.replace(/[\\%_]/g, m => `\\${m}`)).join('%')}%`))];
  const windowWhere = scopeAllSources
    ? 'deleted_at IS NULL AND id > $1 ORDER BY id LIMIT $2'
    : 'deleted_at IS NULL AND source_id = ANY($1::text[]) AND id > $2 ORDER BY id LIMIT $3';
  const patParam = scopeAllSources ? '$3' : '$4';
  let after = 0;
  for (;;) {
    if (Date.now() > deadline) return { ids: out, through: after };
    const sql = ascii
      ? `WITH w AS (
           SELECT id FROM pages WHERE ${windowWhere}
         ), matched AS (
           SELECT p.id, p.slug, p.source_id, p.body_storage,
                  COALESCE(p.title, '') || E'\\n\\n' || COALESCE(p.compiled_truth, '') || E'\\n\\n' || COALESCE(p.timeline, '') AS body,
                  p.frontmatter->'mention_ignore' AS mention_ignore
             FROM pages p
            WHERE p.id IN (SELECT id FROM w)
              AND (p.body_storage = 'segmented'
                   OR lower(COALESCE(p.title, '') || ' ' || COALESCE(p.compiled_truth, '') || ' ' || COALESCE(p.timeline, '')) LIKE ANY(${patParam}::text[]))
         )
         SELECT id, slug, source_id, body_storage, body, mention_ignore,
                (SELECT max(id) FROM w) AS window_max_id, (SELECT count(*)::int FROM w) AS window_count
           FROM matched
         UNION ALL
         SELECT max(id), '', '', '', NULL, NULL::jsonb, max(id), count(*)::int
           FROM w HAVING count(*) > 0 AND NOT EXISTS (SELECT 1 FROM matched)
         ORDER BY id`
      : `SELECT p.id, p.slug, p.source_id, p.body_storage,
                COALESCE(p.title, '') || E'\\n\\n' || COALESCE(p.compiled_truth, '') || E'\\n\\n' || COALESCE(p.timeline, '') AS body,
                p.frontmatter->'mention_ignore' AS mention_ignore,
                NULL::int AS window_max_id, NULL::int AS window_count
           FROM (SELECT id FROM pages WHERE ${windowWhere}) w
           JOIN pages p ON p.id = w.id ORDER BY p.id`;
    const baseParams = scopeAllSources ? [after, PREFILTER_BATCH] : [sourceIds, after, PREFILTER_BATCH];
    const rows = await engine.executeRaw<{ id: number; slug: string; source_id: string; body_storage: string; body: string | null; mention_ignore: unknown; window_max_id: number | null; window_count: number | null }>(
      sql,
      ascii ? [...baseParams, patterns] : baseParams,
    );
    if (!rows.length) break;
    for (const r of rows) {
      if (r.body === null) continue;
      if (onSqlRow) { onSqlRow({ id: Number(r.id), slug: r.slug, source_id: r.source_id, body_storage: r.body_storage, body: r.body }); continue; }
      if (r.body_storage === 'segmented') { out.push(Number(r.id)); continue; }
      const hits = findMentionedEntities(r.body, added, { fromSlug: r.slug, fromSourceId: r.source_id, allowCrossSource });
      if (hits.length) out.push(Number(r.id));
    }
    if (ascii) {
      after = Number(rows[0]!.window_max_id ?? rows[rows.length - 1]!.id);
      if (Number(rows[0]!.window_count ?? 0) < PREFILTER_BATCH) break;
    } else {
      after = Number(rows[rows.length - 1]!.id);
      if (rows.length < PREFILTER_BATCH) break;
    }
  }
  return { ids: out, through: null };
}

/**
 * The names a save must look for in page text: the added entries as they are, and each removed name (any case, any
 * spacing, since the saved form no longer has it; no target, so no guard skips it) because a page that contained it may now match another name it hid, even when it had
 * no mention link to the removed target.
 */
function scanGazetteer(gazetteer: Gazetteer, added: GazetteerEntryKey[], removed: GazetteerEntryKey[]): Gazetteer {
  const keys = new Set(added.map(entryKey));
  const out: Gazetteer = new Map();
  for (const [first, bucket] of gazetteer) {
    const kept = bucket.filter(e => keys.has(entryKey(e)));
    if (kept.length) out.set(first, kept);
  }
  const seen = new Set<string>();
  for (const k of removed) {
    const tokens = k.name_norm.replace(/^@/, '').toLowerCase().split(' ').filter(Boolean);
    if (!tokens.length || seen.has(`${k.source_id}\0${tokens.join(' ')}`)) continue;
    seen.add(`${k.source_id}\0${tokens.join(' ')}`);
    out.set(tokens[0]!, [...out.get(tokens[0]!) ?? [], { slug: '', source_id: k.source_id, title: k.name_norm, tokens, anySpacing: true }]);
  }
  for (const bucket of out.values()) bucket.sort((a, b) => b.tokens.length - a.tokens.length);
  return out;
}

function entryKey(e: GazetteerEntry | GazetteerEntryKey): string {
  if ('target_slug' in e) return `${e.source_id}\0${e.name_norm}\0${e.target_slug}\0${e.case_sensitive}`;
  return `${e.source_id}\0${entryNameNorm(e)}\0${e.slug}\0${!!e.caseTokens}`;
}

/**
 * Diff the saved entry set of one source against `gazetteer`; on change, save
 * it, bump the generation and mark affected pages due, in one transaction under
 * the source's advisory lock. Returns false when the set changed but no time
 * was left before `deadline` to save it this run.
 *
 * The scan for pages naming an added or removed name gets half the time left before
 * `deadline`. When it stops early, every page in scope it did not reach is
 * marked due as well, so the save never waits on a scan longer than a run and
 * the reconcile picks those pages up in resumable batches.
 */
async function readSavedEntries(db: Pick<BrainEngine, 'executeRaw'>, sourceIds: string[]): Promise<GazetteerEntryKey[]> {
  if (!sourceIds.length) return [];
  return db.executeRaw<GazetteerEntryKey>(
    'SELECT source_id, name_norm, target_slug, case_sensitive FROM mention_gazetteer_entries WHERE source_id = ANY($1::text[])',
    [sourceIds],
  );
}

interface PendingEntryDiff {
  sourceId: string;
  before: GazetteerEntryKey[];
  beforeKeys: Set<string>;
  added: GazetteerEntryKey[];
  removed: GazetteerEntryKey[];
  firstSave: boolean;
  scopeSources: string[];
}

async function saveAllEntries(
  engine: BrainEngine,
  sources: string[],
  gazetteer: Gazetteer,
  allSources: string[],
  allowCrossSource: boolean,
  deadline: number,
  onSource: (sourceId: string) => void,
): Promise<Set<string>> {
  const unsaved = new Set<string>();
  const allKeys = gazetteerEntryKeys(gazetteer);
  const currentBySource = new Map<string, GazetteerEntryKey[]>();
  for (const k of allKeys) {
    const list = currentBySource.get(k.source_id);
    if (list) list.push(k); else currentBySource.set(k.source_id, [k]);
  }
  const savedRows = await readSavedEntries(engine, sources);
  const beforeBySource = new Map<string, GazetteerEntryKey[]>();
  for (const row of savedRows) {
    const list = beforeBySource.get(row.source_id);
    if (list) list.push(row); else beforeBySource.set(row.source_id, [row]);
  }
  const diffs: PendingEntryDiff[] = [];
  for (const sourceId of sources) {
    const before = beforeBySource.get(sourceId) ?? [];
    const current = currentBySource.get(sourceId) ?? [];
    const beforeKeys = new Set(before.map(entryKey));
    const currentKeys = new Set(current.map(entryKey));
    const added = current.filter(k => !beforeKeys.has(entryKey(k)));
    const removed = before.filter(k => !currentKeys.has(entryKey(k)));
    if (!added.length && !removed.length) continue;
    if (Date.now() > deadline) { unsaved.add(sourceId); continue; }
    diffs.push({ sourceId, before, beforeKeys, added, removed, firstSave: before.length === 0, scopeSources: allowCrossSource ? allSources : [sourceId] });
  }
  if (!diffs.length) return unsaved;

  // #10644 part 2: when cross-source mode is on and multiple non-firstSave sources changed,
  // merge their changed entries into ONE shared corpus scan instead of walking all pages K times.
  const sharedMatched = new Map<string, { ids: Set<number>; through: number | null }>();
  const crossDiffs = allowCrossSource ? diffs.filter(d => !d.firstSave) : [];
  if (crossDiffs.length > 1) {
    onSource(crossDiffs[0]!.sourceId);
    const mergedAdded = crossDiffs.flatMap(d => d.added);
    const mergedRemoved = crossDiffs.flatMap(d => d.removed);
    const scanDeadline = deadline === Infinity ? Infinity : Date.now() + Math.max(0, deadline - Date.now()) / 2;
    const perSourceGaz = crossDiffs.map(d => ({
      sourceId: d.sourceId,
      gaz: scanGazetteer(gazetteer, d.added, d.removed),
      ids: new Set<number>(),
    }));
    const byHeadToken = new Map<string, typeof perSourceGaz>();
    for (const entry of perSourceGaz) {
      sharedMatched.set(entry.sourceId, { ids: entry.ids, through: null });
      for (const tok of entry.gaz.keys()) {
        const list = byHeadToken.get(tok);
        if (list) list.push(entry);
        else byHeadToken.set(tok, [entry]);
      }
    }
    const { through } = await pagesMatchingNames(engine, allSources, scanGazetteer(gazetteer, mergedAdded, mergedRemoved), true, scanDeadline, true, row => {
      if (row.body_storage === 'segmented') {
        for (const entry of perSourceGaz) entry.ids.add(row.id);
        return;
      }
      const prepared = prepareMentionScan(row.body);
      if (prepared.tokens.length === 0) return;
      const candidates = new Set<(typeof perSourceGaz)[number]>();
      for (const tok of prepared.tokenSet) {
        const list = byHeadToken.get(tok);
        if (list) for (const entry of list) candidates.add(entry);
      }
      for (const entry of candidates) {
        if (findMentionedEntitiesInPrepared(prepared, entry.gaz, { fromSlug: row.slug, fromSourceId: row.source_id, allowCrossSource: true }).length) {
          entry.ids.add(row.id);
        }
      }
    });
    for (const entry of sharedMatched.values()) entry.through = through;
  }

  for (const d of diffs) {
    onSource(d.sourceId);
    if (Date.now() > deadline) { unsaved.add(d.sourceId); continue; }
    let candidates: number[] = [];
    let unscannedAfter: number | null = null;
    if (!d.firstSave) {
      const linked = d.removed.length ? await engine.executeRaw<{ id: number }>(
        `SELECT DISTINCT l.from_page_id AS id FROM links l JOIN pages t ON t.id = l.to_page_id
          WHERE t.source_id = $1 AND t.slug = ANY($2::text[]) AND l.link_source = 'mentions'`,
        [d.sourceId, [...new Set(d.removed.map(k => k.target_slug))]]) : [];
      const pre = sharedMatched.get(d.sourceId);
      const matched = pre
        ? { ids: [...pre.ids], through: pre.through }
        : await pagesMatchingNames(engine, d.scopeSources, scanGazetteer(gazetteer, d.added, d.removed), allowCrossSource,
          deadline === Infinity ? Infinity : Date.now() + Math.max(0, deadline - Date.now()) / 2, allowCrossSource);
      candidates = [...new Set([...linked.map(r => Number(r.id)), ...matched.ids])];
      unscannedAfter = matched.through;
    }
    await engine.transaction(async tx => {
      await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [`gbrain:mention-entries:${d.sourceId}`]);
      const locked = await readSavedEntries(tx, [d.sourceId]);
      // Another sweep saved first: its pages and generation are authoritative; this pass's scan fails its conditional publish.
      if (locked.length !== d.before.length || locked.some(k => !d.beforeKeys.has(entryKey(k)))) return;
      if (d.removed.length) {
        await tx.executeRaw(
          `DELETE FROM mention_gazetteer_entries e USING unnest($2::text[], $3::text[], $4::text[]) AS x(n, t, c)
            WHERE e.source_id = $1 AND e.name_norm = x.n AND e.target_slug = x.t AND e.case_sensitive = x.c::boolean`,
          [d.sourceId, d.removed.map(k => k.name_norm), d.removed.map(k => k.target_slug), d.removed.map(k => String(k.case_sensitive))]);
      }
      if (d.added.length) {
        await tx.executeRaw(
          `INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug, case_sensitive)
           SELECT $1, n, t, c::boolean FROM unnest($2::text[], $3::text[], $4::text[]) AS x(n, t, c) ON CONFLICT DO NOTHING`,
          [d.sourceId, d.added.map(k => k.name_norm), d.added.map(k => k.target_slug), d.added.map(k => String(k.case_sensitive))]);
      }
      if (d.firstSave) {
        await tx.executeRaw('UPDATE page_mention_state SET mention_revision = NULL WHERE source_id = ANY($1::text[])', [d.scopeSources]);
      } else if (candidates.length || unscannedAfter !== null) {
        await tx.executeRaw(
          `UPDATE page_mention_state SET mention_revision = NULL
            WHERE page_id = ANY($1::int[]) OR ($3::int IS NOT NULL AND source_id = ANY($2::text[]) AND page_id > $3::int)`,
          [candidates, d.scopeSources, unscannedAfter]);
      }
      await writeStatus(tx, d.sourceId, { state: 'pending', bumpGeneration: true });
    });
  }
  return unsaved;
}

interface SourceGeneration { generation: string; policyHash: string | null }

async function readGenerations(engine: Pick<BrainEngine, 'executeRaw'>, sourceIds: string[], lock: boolean): Promise<Map<string, SourceGeneration>> {
  const rows = await engine.executeRaw<{ source_id: string; generation: string; policy_fingerprint: string | null }>(
    `SELECT source_id, generation::text AS generation, policy_fingerprint FROM mention_index_status WHERE source_id = ANY($1::text[])${lock ? ' FOR SHARE' : ''}`,
    [sourceIds]);
  return new Map(rows.map(r => [r.source_id, { generation: r.generation, policyHash: splitStoredFingerprint(r.policy_fingerprint).hash }]));
}

function sameGenerations(a: Map<string, SourceGeneration>, b: Map<string, SourceGeneration>): boolean {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k)?.generation !== v.generation) return false;
  return true;
}

/** The closed places of the text that pageMentions scans for an inline page. */
const inlineClosedRanges = (p: DuePage) => closedRanges(`${p.title ?? ''}\n\n${p.compiled_truth ?? ''}\n\n${p.timeline ?? ''}`);

/** Whether some of a page's text is closed; a segmented page tells by its rows and by the mentions found in it. */
const holdsClosedText = (p: DuePage, found: readonly Mention[]) => p.body_storage === 'segmented'
  ? p.closed_rows === true || found.some(m => closedRank(m.origin_field)) : inlineClosedRanges(p).length > 0;

/**
 * Makes link extraction read a page again whose links were stored before they said which closed text states them
 * (closed-mark.ts), when it holds such text; a segmented page's is not looked for. All other pages keep their links.
 */
async function readAgainWhatIsClosed(engine: BrainEngine, managed: boolean, sourceId: string, pages: DuePage[]): Promise<void> {
  const ids = pages.filter(p => p.unmarked && (p.body_storage === 'segmented' || inlineClosedRanges(p).length)).map(p => Number(p.id));
  if (!ids.length) return;
  await aliasWrite(engine, managed, sourceId, tx => tx.executeRaw(
    `WITH due AS (SELECT id FROM pages WHERE id = ANY($1::int[]) AND links_extracted_at < ${LINKS_MARKED_SINCE_SQL} ORDER BY id FOR NO KEY UPDATE)
     UPDATE pages SET links_extracted_at = NULL FROM due WHERE pages.id = due.id`, [ids]));
}

/** Marks (in place) those of a page's stored mentions whose first place is closed text, or that its text no longer names while it holds such text; returns them. */
function markKept<T extends { from_page_id: number; to_slug: string; to_source_id: string; origin_field: string | null }>(rows: T[], pages: DuePage[], found: ReadonlyMap<number, Mention[]>): T[] {
  const byPage = Map.groupBy(rows, r => Number(r.from_page_id));
  return pages.flatMap(p => {
    const own = byPage.get(Number(p.id));
    if (!own) return [];
    const mentions = found.get(Number(p.id))!;
    if (!holdsClosedText(p, mentions)) return [];
    const closed = p.body_storage === 'segmented' ? [] : inlineClosedRanges(p);
    return own.filter(r => {
      const m = mentions.find(m => m.source_id === r.to_source_id && m.slug === r.to_slug);
      const mark = m ? m.origin_field ?? closedMarkAt(closed, m.offset) : 'closed_text';
      if (mark) r.origin_field = mark;
      return mark !== undefined;
    });
  });
}

/** Reconcile due pages of one source; returns counts and whether a gazetteer change stopped it. */
async function reconcileSource(engine: BrainEngine, managed: boolean, sourceId: string, gazetteer: Gazetteer, active: string[], fingerprint: string, allowCrossSource: boolean,
  opts: MentionPassOpts, deadline: number, result: MentionPassResult): Promise<void> {
  const genSources = allowCrossSource ? active : [sourceId];
  const generations = await readGenerations(engine, genSources, false);
  // Another pass has stored a newer policy or archived set: the names read here are not the ones its generation stands for. A later change fails the check at publish.
  if (generations.get(sourceId)?.policyHash !== fingerprint) return;
  let after = 0;
  for (;;) {
    rethrowIfAborted(opts.signal, 'mention pass aborted');
    if (Date.now() > deadline) return;
    const remainingBudget = opts.maxPages === undefined ? RECONCILE_BATCH : Math.max(0, opts.maxPages - (result.pages + result.skipped + (result.failed ?? 0)));
    if (remainingBudget <= 0) return;
    const pages = await engine.executeRaw<DuePage>(
      `SELECT p.id, p.slug, p.source_id, p.knowledge_revision::text AS revision, p.title, p.type, p.compiled_truth, p.timeline,
              p.frontmatter->'mention_ignore' AS mention_ignore, p.body_storage,
              ${holdsUnmarkedSql('p')} AS unmarked, p.links_extracted_at IS NULL OR p.links_extracted_at < p.updated_at AS links_behind,
              p.body_storage = 'segmented' AND ${holdsClosedRowsSql('p')} AS closed_rows, s.mention_version IS NULL OR s.mention_version < ${MARKING_MENTION_VERSION} AS first_marking
         FROM pages p LEFT JOIN page_mention_state s ON s.page_id = p.id
        WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.id > $3 AND ${DUE_PREDICATE}
        ORDER BY p.id LIMIT $4`, [sourceId, MENTION_EXTRACTOR_VERSION, after, Math.min(RECONCILE_BATCH, remainingBudget)]);
    if (!pages.length) return;
    after = pages[pages.length - 1]!.id;
    const found = new Map<number, Mention[]>();
    const readable: DuePage[] = [];
    for (const p of pages) {
      try {
        found.set(Number(p.id), await pageMentions(engine, p, gazetteer,
          { fromSlug: p.slug, fromSourceId: p.source_id, allowCrossSource, ignoreNames: parseNameList(p.mention_ignore) }));
        readable.push(p);
      } catch (error) {
        const failure = classifyItemFailure(error);
        if (failure.scope !== 'item' || failure.class !== 'content') throw error;
        result.failed = (result.failed ?? 0) + 1;
        if ((result.failures ??= []).length < MENTION_FAILURE_REPORT_LIMIT) {
          result.failures.push({ slug: p.slug, source_id: p.source_id, code: failure.code, message: failure.message.slice(0, 500) });
        }
      }
    }
    if (!readable.length) continue;
    await readAgainWhatIsClosed(engine, managed, sourceId, readable);
    await opts.beforePublish?.(readable.map(p => Number(p.id)));
    // #7031: on a belief-covered source the link changes are an unmanaged projection point, like derived links; the
    // page keys are locked first, as every publisher locks them before the page rows.
    let beliefs = null as ReturnType<typeof unmanagedBeliefPoint> | null;
    const outcome = await engine.transaction(async tx => {
      await lockMentionSources(tx, genSources, true);
      const journaled = (await beliefCoveredSources(tx, [sourceId])).has(sourceId);
      if (journaled) await tx.lockPageKeys(readable.map(p => ({ sourceId: p.source_id, slug: p.slug })));
      if (!sameGenerations(generations, await readGenerations(tx, genSources, true))) return null;
      const current = new Map((await tx.executeRaw<{ id: number; revision: string }>(
        `SELECT id, knowledge_revision::text AS revision FROM pages WHERE id = ANY($1::int[]) AND deleted_at IS NULL FOR SHARE`,
        [readable.map(p => p.id)])).map(r => [Number(r.id), r.revision]));
      const fresh = readable.filter(p => current.get(Number(p.id)) === p.revision);
      if (!fresh.length) return { fresh: 0, created: 0, removed: 0 };
      const every = await tx.executeRaw<{ id: number; from_page_id: number; to_slug: string; to_source_id: string; plain: boolean; active: boolean; before_marks: boolean | null; body: boolean; dated: boolean | null; origin_field: string | null }>(
        `SELECT l.id, l.from_page_id, t.slug AS to_slug, t.source_id AS to_source_id, l.origin_field, t.source_id = ANY($2::text[]) AS active,
                (l.link_source = 'mentions' AND (l.link_kind IS NULL OR l.link_kind = 'plain')) AS plain,
                ${isBodyLink('l')} AS body, ${isDatedLink('l')} AND l.created_at < ${LINKS_MARKED_SINCE_SQL} AS dated, l.link_source = 'mentions' AND l.created_at < ${LINKS_MARKED_SINCE_SQL} AS before_marks
           FROM links l JOIN pages t ON t.id = l.to_page_id
          WHERE l.from_page_id = ANY($1::int[])`,
        [fresh.map(p => p.id), active]);
      // This pass doesn't write typed mentions and those of an archived source again, so the ones from before the marks get theirs here.
      const marked = markKept(every.filter(r => r.before_marks && !(r.plain && r.active) && !closedRank(r.origin_field)), fresh.filter(p => p.first_marking), found);
      const rows = every.filter(r => r.active);
      const existing = rows.filter(r => r.plain);
      // One link per page pair: a pair another producer already links (markdown, frontmatter, typed_ner, manual) gets no plain mention.
      // A cross-source mention is also covered by an explicit link to the same slug in any source (the resolver may pick another twin).
      // A link from closed text covers only a mention that isn't from more open text (closed-text.ts). So does one without a mark that link extraction has yet to read, or never reads, on a page with such text.
      const besideClosed = new Map(fresh.filter(p => holdsClosedText(p, found.get(Number(p.id)) ?? [])).map(p => [Number(p.id), p]));
      const rankOf = (r: (typeof rows)[number]) => {
        const p = besideClosed.get(Number(r.from_page_id));
        return p && (r.dated || r.body && (p.unmarked || p.links_behind)) ? closedRank('closed_text') : closedRank(r.origin_field);
      };
      const coverRank = new Map<string, number>();
      for (const r of rows) if (!r.plain) for (const key of [`${r.from_page_id}\0${r.to_source_id}\0${r.to_slug}`, `${r.from_page_id}\0*\0${r.to_slug}`]) {
        coverRank.set(key, Math.min(coverRank.get(key) ?? Infinity, rankOf(r)));
      }
      const covered = (key: string, m: Mention) => (coverRank.get(key) ?? Infinity) <= closedRank(m.origin_field);
      const wantKey = (pageId: number, m: Mention) => `${pageId}\0${m.source_id}\0${m.slug}\0${m.origin_field ?? ''}`;
      const haveKey = (r: (typeof rows)[number]) => `${r.from_page_id}\0${r.to_source_id}\0${r.to_slug}\0${closedMark(r.origin_field) ?? ''}`;
      const pageSource = new Map(fresh.map(p => [Number(p.id), p.source_id]));
      const want = new Set(fresh.flatMap(p => (found.get(Number(p.id)) ?? [])
        .filter(m => !covered(`${p.id}\0${m.source_id}\0${m.slug}`, m) && !(m.source_id !== pageSource.get(Number(p.id)) && covered(`${p.id}\0*\0${m.slug}`, m)))
        .map(m => wantKey(p.id, m))));
      const have = new Set(existing.map(haveKey));
      const drop = existing.filter(r => !want.has(haveKey(r))).map(r => Number(r.id));
      const add: LinkBatchInput[] = fresh.flatMap(p => (found.get(Number(p.id)) ?? [])
        .filter(m => want.has(wantKey(p.id, m)) && !have.has(wantKey(p.id, m)))
        .map(m => ({ from_slug: p.slug, to_slug: m.slug, link_type: 'mentions', link_source: 'mentions', context: m.name,
          from_source_id: p.source_id, to_source_id: m.source_id, origin_field: m.origin_field })));
      const write = async () => {
        if (marked.length) await tx.executeRaw('UPDATE links l SET origin_field = v.mark FROM unnest($1::int[], $2::text[]) AS v(id, mark) WHERE l.id = v.id',
          [marked.map(r => Number(r.id)), marked.map(r => r.origin_field)]);
        if (drop.length) await tx.executeRaw('DELETE FROM links WHERE id = ANY($1::int[])', [drop]);
        return add.length ? await tx.addLinksBatch(add, { auditSite: 'extract.mentions' }) : 0; // gbrain-allow-direct-insert: mention pass — reconciling write of the scan's own plain mention rows
      };
      const dropped = new Set(existing.filter(r => drop.includes(Number(r.id))).concat(marked).map(r => Number(r.from_page_id)));
      const changed = fresh.filter(p => dropped.has(Number(p.id))).map(p => p.slug).concat(add.map(link => link.from_slug));
      if (journaled && changed.length) beliefs = unmanagedBeliefPoint(sourceId, changed, 'mention_pass');
      const created = beliefs ? await beliefs.run(tx, write) : await write();
      await tx.executeRaw(
        `INSERT INTO page_mention_state (page_id, source_id, mention_revision, mention_version, mention_generation, mentions_scanned_at)
         SELECT id, $1, rev::uuid, $4, $5::bigint, now() FROM unnest($2::int[], $3::text[]) AS x(id, rev)
         ON CONFLICT (page_id) DO UPDATE SET mention_revision = EXCLUDED.mention_revision, mention_version = EXCLUDED.mention_version,
           mention_generation = EXCLUDED.mention_generation, mentions_scanned_at = EXCLUDED.mentions_scanned_at`,
        [sourceId, fresh.map(p => p.id), fresh.map(p => p.revision), MENTION_EXTRACTOR_VERSION, generations.get(sourceId)?.generation ?? '0']);
      return { fresh: fresh.length, created, removed: drop.length };
    });
    await beliefs?.commit(engine);
    if (!outcome) { result.skipped += readable.length; return; }
    result.pages += outcome.fresh;
    result.skipped += readable.length - outcome.fresh;
    result.created += outcome.created;
    result.removed += outcome.removed;
  }
}

/**
 * Run the mention pass for one source or every source. Never throws for a
 * pack, alias or entry-table failure: it writes nothing and returns
 * `state: 'failed'` with the error (recorded on the status rows).
 */
export async function runMentionPass(engine: BrainEngine, opts: MentionPassOpts = {}): Promise<MentionPassResult> {
  const result: MentionPassResult = { pages: 0, created: 0, removed: 0, skipped: 0, aliasPages: 0, remaining: 0, state: 'complete' };
  const deadline = opts.deadline ?? Infinity;
  const passStart = new Date().toISOString();
  const policy = await readMentionPolicy(engine);
  const { sources, active, archived } = await mentionSourceScope(engine, opts.sourceId);
  if (!sources.length) return result;
  const managed = await managedPersistenceEnabled(engine);
  if (!policy.enabled) {
    const status = new Map((await engine.executeRaw<{ source_id: string; state: string }>(
      'SELECT source_id, state FROM mention_index_status WHERE source_id = ANY($1::text[])', [sources])).map(r => [r.source_id, r.state]));
    for (const sourceId of sources) {
      if (status.get(sourceId) === 'disabled') continue;
      result.removed += await disableSource(engine, managed, sourceId);
    }
    result.state = 'disabled';
    return result;
  }
  if (opts.maxPages !== undefined && opts.maxPages <= 0) {
    let due = 0;
    for (const sourceId of sources) {
      due += await countIndexDuePages(engine, sourceId, linkableTypesFor(await loadSourcePack(engine, sourceId), policy));
    }
    result.remaining = due;
    result.state = due > 0 ? 'pending' : 'complete';
    return result;
  }
  const allowCrossSource = await isCrossSourceLinksEnabled(engine);
  const types = new Map<string, string[]>();
  let gazetteer: Gazetteer;
  try {
    for (const sourceId of sources) types.set(sourceId, linkableTypesFor(await loadSourcePack(engine, sourceId, { strict: true }), policy));
    gazetteer = await buildGazetteer(engine, { policy, strict: true, sources: new Set(active) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    for (const sourceId of sources) await writeStatus(engine, sourceId, { state: 'failed', error: message });
    return { ...result, state: 'failed', error: message, remaining: await countMentionDuePages(engine, opts.sourceId) };
  }
  // A changed name list also makes archived pages due: they are scanned after a restore.
  const allSources = allowCrossSource ? [...active, ...archived] : [];
  const fingerprints = new Map<string, string>(sources.map(s => [s, policyFingerprint(types.get(s)!, allowCrossSource, policy, archived)]));
  const stored = new Map((await engine.executeRaw<{ source_id: string; policy_fingerprint: string | null }>(
    'SELECT source_id, policy_fingerprint FROM mention_index_status WHERE source_id = ANY($1::text[])', [sources]))
    .map(r => [r.source_id, r.policy_fingerprint]));
  // A changed policy makes every page due; a binary with other extractor versions only recounts (version-behind pages are already due).
  for (const sourceId of sources) {
    const { hash, versions } = splitStoredFingerprint(stored.get(sourceId));
    const policyChanged = hash !== fingerprints.get(sourceId);
    if (!policyChanged && versions === INDEX_VERSION_STAMP) continue;
    await engine.transaction(async tx => {
      if (policyChanged) await tx.executeRaw('UPDATE page_mention_state SET mention_revision = NULL, alias_revision = NULL WHERE source_id = $1', [sourceId]);
      await writeStatus(tx, sourceId, { state: 'pending', bumpGeneration: policyChanged, pending: await countIndexDuePages(tx, sourceId, types.get(sourceId)!),
        fingerprint: `${fingerprints.get(sourceId)!};${INDEX_VERSION_STAMP}` });
    });
  }
  // A throw or an abort below stops the pass before its status write; the source it stopped on records why.
  let step = 'alias refresh';
  let current = sources[0];
  try {
    for (const sourceId of sources) {
      if (Date.now() > deadline) break;
      current = sourceId;
      result.aliasPages += await refreshAliases(engine, managed, sourceId, types.get(sourceId)!, deadline, policy);
    }
    // Aliases may have changed: the gazetteer the reconcile uses is built after the refresh.
    if (result.aliasPages > 0) {
      try { gazetteer = await buildGazetteer(engine, { policy, strict: true, sources: new Set(active) }); }
      catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const sourceId of sources) await writeStatus(engine, sourceId, { state: 'failed', error: message });
        return { ...result, state: 'failed', error: message, remaining: await countMentionDuePages(engine, opts.sourceId) };
      }
    }
    // With no time left a changed name list is not saved: its scan would only mark pages for a reconcile that cannot run.
    step = 'name list save';
    const unsaved = await saveAllEntries(engine, sources, gazetteer, allSources, allowCrossSource, deadline, s => { current = s; });
    step = 'reconcile';
    for (const sourceId of sources) {
      current = sourceId;
      await reconcileSource(engine, managed, sourceId, gazetteer, active, fingerprints.get(sourceId)!, allowCrossSource, opts, deadline, result);
      const pending = await countIndexDuePages(engine, sourceId, types.get(sourceId)!);
      result.remaining += pending;
      // A source whose name list is still unsaved stays pending and keeps its last completed pass time.
      await writeStatus(engine, sourceId, unsaved.has(sourceId)
        ? { state: 'pending', pending, error: null }
        : { state: pending > 0 ? 'pending' : 'complete', pending, error: null, lastPassAt: passStart });
    }
    if (unsaved.size) result.state = 'pending';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (current) await writeStatus(engine, current, { state: 'failed', error: `stopped in the ${step}: ${message}`.slice(0, 2000) }).catch(() => {});
    throw error;
  }
  if (result.remaining > 0) result.state = 'pending';
  return result;
}

/** The gazetteer's entries targeting one page, with their origins (for explain). */
export function entriesFor(gazetteer: Gazetteer, sourceId: string, slug: string): GazetteerEntry[] {
  return [...gazetteer.values()].flat().filter(e => e.source_id === sourceId && e.slug === slug);
}

/** Normalized token key of a name, as the scanner compares it. */
export function nameKey(name: string): string {
  return tokenizeTitle(name).join(' ');
}
