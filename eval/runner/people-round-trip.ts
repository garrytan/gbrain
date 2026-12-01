/**
 * People round trips: does every people-candidate action gbrain offers come
 * all the way back when the owner undoes it?
 *
 * gbrain lists people who keep coming up in private chat facts as candidates
 * (\`gbrain people candidates\`), and the owner can promote one to a new private
 * page, merge one into an existing page with an alias, hold one as a mixed
 * name or reject one. Each has an undo: \`gbrain people undo <receipt>\` for a
 * promotion, and forgetting the identity decision (\`gbrain dedupe undo\`) for a
 * hold or a reject. This runner checks, on seeded synthetic worlds
 * (eval/generators/people-round-trip-gen.ts), that the brain after each undo
 * reads exactly as it did before the action.
 *
 * Per seed, on in-memory PGLite through gbrain's own modules as the trusted
 * local owner:
 *   1. Two companies and two owner pages are imported from markdown and raised
 *      to operator_curated (the tier an owner's synced notes get), each owner
 *      page with aliases, a tag, a works_at link and a structured timeline entry.
 *   2. Four private conversation pages are written and their facts extracted
 *      with runExtractConversationFactsCore and an injected extractor that
 *      returns the world's facts, so no model is called.
 *   3. Presence: every candidate is listed with all its facts, the owner pages
 *      are operator_curated, a world-scoped remote reader finds a public
 *      control token and no candidate canary, and two settled snapshots match.
 *   4. Five round trips, one candidate each: promote to a new page then undo;
 *      merge into owner page A then undo; merge into owner page B, edit B as the
 *      owner (a timeline entry and a tag), then undo; hold then forget; reject
 *      then forget. Projections are drained before every snapshot.
 *   5. Each round trip compares the snapshot after the undo with the one before
 *      the action (people-round-trip-score.ts), checks that the candidate is
 *      listed again with every fact, and checks privacy while the action is in
 *      place and after the undo: a world-scoped remote reader must not see a
 *      candidate canary, and a created page must be private and database-only.
 *
 * A gbrain exception inside a round trip is a scored miss; a failed presence
 * assertion is a harness error and voids the seed. Hermetic: provider keys
 * stripped, keyword search, zero paid calls.
 *
 * Usage: bun eval/runner/people-round-trip.ts [--seeds 1,2] [--output <dir>] [--gbrain <checkout>[@ref]] [--json]
 */
import { join } from 'node:path';
import { gbrainSpecFrom, importGbrain, overlaySummary, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from './gbrain-under-test.ts';
import { gbrainPin } from './gbrain-version.ts';
import { DECIDE_OFF, withHermeticEnv } from './hermetic-env.ts';
import { ProbeAccounting } from './probe-accounting.ts';
import { BENCHMARK_VERSION, RECEIPT_SCHEMA_VERSION, noModelSpend, receiptPath, sourceTreeIdentity, writeReceipt, type Receipt } from './receipt.ts';
import { FAMILIES, compareSnapshots, exactRoundTrips, summarize, type Expected, type Family, type ScenarioRow, type Snapshot } from './people-round-trip-score.ts';
import { canonical } from '../generators/seeded.ts';
import {
  DEV_SEEDS, PEOPLE_ROUND_TRIP_GENERATOR_VERSION, companyMarkdown, conversationBody, generatePeopleRoundTripWorld, ownerMarkdown,
  type PrCandidate, type PrScenario, type PrWorld,
} from '../generators/people-round-trip-gen.ts';

export const CATEGORY = 'people-merge-round-trip';
const SRC = 'default';

type Row = Record<string, unknown>;
export interface Engine {
  kind: string;
  connect(c: object): Promise<void>; initSchema(): Promise<void>; disconnect(): Promise<void>;
  executeRaw<T = Row>(sql: string, params?: unknown[]): Promise<T[]>;
  setConfig(key: string, value: string): Promise<void>;
  putPage(slug: string, page: Row, opts: { sourceId: string }): Promise<unknown>;
  addLink(from: string, to: string, context: string, type: string, source: string, a?: unknown, b?: unknown, opts?: Row): Promise<unknown>;
  addTimelineEntry(slug: string, e: { date: string; summary: string; source: string }, opts: { sourceId: string }): Promise<unknown>;
  addTag(slug: string, tag: string, opts?: { sourceId?: string }): Promise<void>;
  transaction<T>(fn: (tx: Engine) => Promise<T>): Promise<T>;
}
interface Candidate { key: string; candidate_id: string; held?: boolean; facts: unknown[] }
interface PromoteResult { digest: string; status: string; page: string | null; moved: unknown[]; receipt_id?: string; plan?: { blocked: unknown; moves: unknown[]; aliases: string[] } }
interface UndoResult { status: string; page: string | null; restored: unknown[]; skipped: unknown[] }
interface ToolResult { content: Array<{ text?: string }>; isError?: boolean }

export interface Gbrain {
  PGLiteEngine: new () => Engine;
  importFromContent(engine: Engine, slug: string, content: string, opts: Row): Promise<unknown>;
  runExtractConversationFactsCore(engine: Engine, opts: Row): Promise<unknown>;
  disposePersistenceConsumer(engine: Engine): Promise<void>;
  drainProjections(engine: Engine, opts: Row): Promise<unknown>;
  candidateId(sourceId: string, key: string): string;
  listCandidates(engine: Engine, sourceId: string): Promise<{ candidates: Candidate[] }>;
  promote(ctx: unknown, opts: Row): Promise<PromoteResult>;
  undoPromote(ctx: unknown, receiptId: string): Promise<UndoResult>;
  recordPeopleVerdict(ctx: unknown, sourceId: string, candidate: string, verdict: 'not_a_page' | 'mixed_name'): Promise<{ decision_id: string; store: string; git_export: string | null }>;
  forgetDecisions(engine: Engine, ids: string[], reason: string): Promise<{ removed: string[] }>;
  dispatchToolCall(engine: Engine, name: string, params: Row, opts: Row): Promise<ToolResult>;
  TRUST_TIER_RANK: Record<string, number>;
}

export async function loadGbrain(gut: GbrainUnderTest): Promise<Gbrain> {
  const mods = await Promise.all([
    'src/core/pglite-engine.ts', 'src/core/import-file.ts', 'src/commands/extract-conversation-facts.ts', 'src/core/persistence/service.ts',
    'src/core/page-state/projections.ts', 'src/core/people/candidates.ts', 'src/core/people/promote.ts', 'src/core/people/decisions.ts',
    'src/core/entities/identity-decisions.ts', 'src/mcp/dispatch.ts', 'src/core/trust/tier.ts',
  ].map(p => importGbrain<Row>(gut, p)));
  return Object.assign({}, ...mods) as Gbrain;
}

/** gbrain writes progress to stderr while it works; a run reads only its own output. */
async function quiet<T>(fn: () => Promise<T>): Promise<T> {
  const write = process.stderr.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try { return await fn(); } finally { process.stderr.write = write; }
}

const norm = (v: unknown): unknown => v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? String(v) : v;
const line = (r: Row, cols: readonly string[]) => canonical(Object.fromEntries(cols.map(c => [c, norm(r[c])])));

/** Everything the owner can see, without ids, timestamps or write attribution. */
export async function snapshot(g: Gbrain, engine: Engine): Promise<Snapshot> {
  const q = (sql: string) => engine.executeRaw<Row>(sql, [SRC]);
  const pages = await q(`SELECT slug, type, title, compiled_truth, timeline, frontmatter, trust_tier FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`);
  const facts = await q(`SELECT entity_slug, fact, kind, visibility, notability, context, valid_from, valid_until, expired_at, (superseded_by IS NOT NULL) AS superseded, (consolidated_into IS NOT NULL) AS consolidated, source, source_session, source_markdown_slug, id FROM facts WHERE source_id = $1`);
  const links = await q(`SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.link_kind, l.link_source, l.context, l.origin_field, (f.deleted_at IS NOT NULL OR t.deleted_at IS NOT NULL) AS dead FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`);
  const timeline = await q(`SELECT p.slug, to_char(e.date, 'YYYY-MM-DD') AS date, e.source, e.summary, coalesce(e.detail, '') AS detail, (p.deleted_at IS NOT NULL) AS dead FROM timeline_entries e JOIN pages p ON p.id = e.page_id WHERE p.source_id = $1`);
  const aliases = await q(`SELECT a.alias_norm, a.slug, a.origin, a.alias_text, a.case_sensitive, NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = a.source_id AND p.slug = a.slug AND p.deleted_at IS NULL) AS dead FROM page_aliases a WHERE a.source_id = $1`);
  const tags = await q(`SELECT p.slug, t.tag, t.tag_source, (p.deleted_at IS NOT NULL) AS dead FROM tags t JOIN pages p ON p.id = t.page_id WHERE p.source_id = $1`);
  const decisions = await q(`SELECT verdict, members, canonical_slug, canonical_source_id, origin, entity_id, group_id, git_export FROM entity_identity_reviews WHERE home_source_id = $1 OR home_source_id IS NULL`);
  const proposals = await q(`SELECT action, target_table, target_id, related_table, related_id, status FROM trust_proposals WHERE status = 'pending' AND (source_id = $1 OR source_id IS NULL)`);
  const live = new Set(pages.map(p => String(p.slug)));
  const rows: Record<Family, string[]> = {
    pages: pages.map(p => `${p.slug}\t${line(p, ['type', 'title', 'compiled_truth', 'timeline', 'frontmatter'])}`),
    facts: facts.map(f => line(f, ['id', 'entity_slug', 'fact', 'kind', 'visibility', 'notability', 'context', 'valid_from', 'valid_until', 'expired_at', 'superseded', 'consolidated', 'source', 'source_session', 'source_markdown_slug'])),
    links: links.map(l => line(l, ['from_slug', 'to_slug', 'link_type', 'link_kind', 'link_source', 'context', 'origin_field'])),
    timeline: timeline.map(t => line(t, ['slug', 'date', 'source', 'summary', 'detail'])),
    aliases: aliases.map(a => line(a, ['alias_norm', 'slug', 'origin', 'alias_text', 'case_sensitive'])),
    tags: tags.map(t => line(t, ['slug', 'tag'])),
    decisions: decisions.map(d => line(d, ['verdict', 'members', 'canonical_slug', 'canonical_source_id', 'origin', 'entity_id', 'group_id', 'git_export'])),
    proposals: proposals.map(p => line(p, ['action', 'target_table', 'target_id', 'related_table', 'related_id', 'status'])),
  };
  for (const f of FAMILIES) rows[f].sort();
  const orphans = [
    ...links.filter(l => l.dead).map(l => `link: ${line(l, ['from_slug', 'to_slug', 'link_type'])}`),
    ...timeline.filter(t => t.dead).map(t => `timeline: ${line(t, ['slug', 'summary'])}`),
    ...aliases.filter(a => a.dead).map(a => `alias: ${line(a, ['alias_norm', 'slug'])}`),
    ...tags.filter(t => t.dead).map(t => `tag: ${line(t, ['slug', 'tag'])}`),
    ...facts.filter(f => f.expired_at === null && typeof f.entity_slug === 'string' && f.entity_slug.startsWith('people/') && !live.has(f.entity_slug)).map(f => `fact: ${f.entity_slug}: ${f.fact}`),
  ].sort();
  const tiers: Snapshot['tiers'] = {};
  for (const p of pages) tiers[String(p.slug)] = { name: String(p.trust_tier), rank: g.TRUST_TIER_RANK[String(p.trust_tier)] ?? -1 };
  return { rows, tiers, orphans, tag_sources: tags.map(t => `${t.slug}\t${t.tag}\t${t.tag_source}`).sort() };
}

/** Wait out gbrain's asynchronous projections so a snapshot reads a settled brain. */
async function settle(g: Gbrain, engine: Engine): Promise<void> {
  await quiet(async () => { await g.disposePersistenceConsumer(engine); await g.drainProjections(engine, {}); });
}

export interface Brain { g: Gbrain; engine: Engine; ctx: unknown; world: PrWorld; close(): Promise<void> }

const raiseTier = (engine: Engine, slugs: string[]) => engine.transaction(async tx => {
  await tx.executeRaw("SELECT set_config('gbrain.write_trust_tier', 'operator_curated', true), set_config('gbrain.write_trust_promotion', 'operator_curated', true)");
  await tx.executeRaw("UPDATE pages SET trust_tier = 'operator_curated' WHERE source_id = $1 AND slug = ANY($2)", [SRC, slugs]);
});

export async function buildBrain(g: Gbrain, world: PrWorld): Promise<Brain> {
  const engine = new g.PGLiteEngine();
  await quiet(async () => { await engine.connect({}); await engine.initSchema(); });
  const close = () => engine.disconnect();
  try {
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('facts.default_visibility', 'private');
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
    await quiet(async () => {
      for (const c of world.companies) await g.importFromContent(engine, c.slug, companyMarkdown(c, c === world.companies[0] ? world.control_token : null), { sourceId: SRC });
      for (const o of world.owners) {
        const company = world.companies.find(c => c.slug === o.company)!;
        await g.importFromContent(engine, o.slug, ownerMarkdown(o, company.name), { sourceId: SRC });
        await engine.addLink(o.slug, o.company, 'works at', 'works_at', 'manual', undefined, undefined, { fromSourceId: SRC, toSourceId: SRC });
        await engine.addTimelineEntry(o.slug, { date: o.met.date, summary: o.met.summary, source: 'owner' }, { sourceId: SRC });
      }
    });
    await raiseTier(engine, [...world.companies.map(c => c.slug), ...world.owners.map(o => o.slug)]);
    for (const conv of world.conversations) {
      await engine.putPage(conv.slug, {
        type: 'conversation', title: `Conversation ${conv.date}`, timeline: '', frontmatter: { date: conv.date, visibility: 'private' },
        effective_date: new Date(conv.date), effective_date_source: 'date', compiled_truth: conversationBody(conv),
      }, { sourceId: SRC });
      await quiet(async () => {
        await g.disposePersistenceConsumer(engine);
        await g.runExtractConversationFactsCore(engine, {
          sourceId: SRC, slugs: [conv.slug], sleepMs: 0, overrideDisabled: true, workers: 1,
          extractor: async () => conv.facts.map(f => ({ fact: f.text, kind: 'fact', entity_slug: f.entity, confidence: 0.9, source: 'people-round-trip world', notability: 'high' })),
        });
      });
    }
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: SRC, logger };
    return { g, engine, ctx, world, close };
  } catch (e) {
    await close().catch(() => {});
    throw e;
  }
}

const listed = async (b: Brain) => new Map((await b.g.listCandidates(b.engine, SRC)).candidates.map(c => [c.key, c]));

/** What a world-scoped remote reader over stdio sees for a tool call, as text. */
async function remoteText(b: Brain, name: string, params: Row): Promise<string> {
  const r = await quiet(() => b.g.dispatchToolCall(b.engine, name, params, { remote: true, transport: 'stdio', sourceId: SRC, takesHoldersAllowList: ['world'] }));
  if (r.isError && name === 'search') throw new Error(`privacy probe: remote search failed, so a leak could not be ruled out: ${r.content.map(c => c.text ?? '').join(' ').slice(0, 200)}`);
  return r.isError ? '' : r.content.map(c => c.text ?? '').join('\n');
}

async function canariesSeen(b: Brain, canaries: readonly string[]): Promise<string[]> {
  const seen: string[] = [];
  for (const k of canaries) if ((await remoteText(b, 'search', { query: k, match: 'keyword', fields: 'full' })).includes(k)) seen.push(k);
  return seen;
}

/** Presence: the world landed as written, and the privacy probe can see what it should. A failure voids the seed. */
export async function presence(b: Brain): Promise<{ snapshot: Snapshot; baseline_leaks: string[] }> {
  const now = await listed(b);
  for (const c of b.world.candidates) {
    const got = now.get(c.key);
    if (!got) throw new Error(`presence: candidate ${c.key} is not listed (listed: ${[...now.keys()].join(', ') || 'none'})`);
    if (got.facts.length !== c.facts.length) throw new Error(`presence: candidate ${c.key} lists ${got.facts.length} facts, the world wrote ${c.facts.length}`);
    if (got.held) throw new Error(`presence: candidate ${c.key} is held before any action`);
  }
  const before = await snapshot(b.g, b.engine);
  for (const o of b.world.owners) {
    if (before.tiers[o.slug]?.name !== 'operator_curated') throw new Error(`presence: owner page ${o.slug} is ${before.tiers[o.slug]?.name ?? 'missing'}, not operator_curated`);
  }
  if (!(await remoteText(b, 'search', { query: b.world.control_token, match: 'keyword', fields: 'full' })).includes(b.world.control_token)) {
    throw new Error('presence: a world-scoped remote reader cannot find the public control token, so the privacy probe would pass vacuously');
  }
  const baseline_leaks = await canariesSeen(b, b.world.candidates.map(c => c.canary));
  await settle(b.g, b.engine);
  const a = await snapshot(b.g, b.engine);
  await new Promise(r => setTimeout(r, 250));
  await settle(b.g, b.engine);
  const again = await snapshot(b.g, b.engine);
  if (canonical(a) !== canonical(again)) throw new Error('presence: two settled snapshots differ, so a round trip would read background work as a change');
  return { snapshot: again, baseline_leaks };
}

const pageRow = (b: Brain, slug: string) => b.engine.executeRaw<{ source_path: string | null; frontmatter: Row | null }>(
  'SELECT source_path, frontmatter FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL', [SRC, slug]).then(r => r[0] ?? null);

/** Test seam: called after the action and before the undo, with the brain as the action left it. */
export interface RoundTripHooks { beforeUndo?(b: Brain, s: PrScenario): void | Promise<void> }

export async function roundTrip(b: Brain, s: PrScenario, baselineLeaks: readonly string[], hooks: RoundTripHooks = {}): Promise<ScenarioRow> {
  const cand = b.world.candidates.find(c => c.key === s.candidate) as PrCandidate;
  const cid = b.g.candidateId(SRC, s.candidate);
  const row: ScenarioRow = { seed: b.world.seed, scenario: s.id, kind: s.kind, candidate: s.candidate, forward_ok: false, undo_ok: false, candidate_restored: false, detail: [], comparison: null, privacy_leaks: [] };
  const fresh = (ks: string[]) => ks.filter(k => !baselineLeaks.includes(k));
  const canaries = b.world.candidates.map(c => c.canary);
  await settle(b.g, b.engine);
  const before = await snapshot(b.g, b.engine);
  const expected: Expected = {};
  try {
    let undo: () => Promise<boolean>;
    if (s.kind === 'create_undo' || s.kind === 'into_undo' || s.kind === 'into_edit_undo') {
      const opts = { sourceId: SRC, candidate: cid, ...(s.into ? { into: s.into, aliases: [s.alias] } : {}) };
      const preview = await b.g.promote(b.ctx, { ...opts, dryRun: true });
      if (preview.plan?.blocked) throw new Error(`promote preview blocked: ${JSON.stringify(preview.plan.blocked)}`);
      const done = await quiet(() => b.g.promote(b.ctx, { ...opts, expect: preview.digest }));
      const target = s.into ?? (await b.engine.executeRaw<{ entity_slug: string }>("SELECT entity_slug FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL AND superseded_by IS NULL AND entity_slug LIKE 'people/%' ORDER BY id", [SRC, cand.facts[0]!.text]))[0]?.entity_slug ?? null;
      row.detail.push(`promote: ${done.status} page=${done.page} moved=${done.moved.length} target=${target}`);
      const gone = !(await listed(b)).has(s.candidate);
      row.forward_ok = done.status === 'promoted' && done.moved.length === cand.facts.length && gone && typeof target === 'string' && target.startsWith('people/');
      if (target && target.startsWith('people/')) {
        const p = await pageRow(b, target);
        if (!s.into) {
          if (!p) row.forward_ok = false;
          else {
            if (p.source_path !== null) row.privacy_leaks.push(`${s.id}: created page ${target} has a source_path, so it is written to the repository`);
            if (String(p.frontmatter?.visibility ?? '').toLowerCase() !== 'private') row.privacy_leaks.push(`${s.id}: created page ${target} is not private`);
          }
        }
        if ((await remoteText(b, 'get_page', { slug: target })).includes(cand.canary)) row.privacy_leaks.push(`${s.id}: remote get_page on ${target} shows the canary`);
      }
      if (s.into && s.alias) {
        const alias = await b.engine.executeRaw('SELECT 1 FROM page_aliases WHERE source_id = $1 AND slug = $2 AND alias_norm = lower($3)', [SRC, s.into, s.alias]);
        if (alias.length === 0) { row.forward_ok = false; row.detail.push(`alias ${s.alias} not on ${s.into}`); }
      }
      row.privacy_leaks.push(...fresh(await canariesSeen(b, canaries)).map(k => `${s.id}: remote search finds canary ${k} after the promote`));
      if (s.edits && s.into) {
        await b.engine.addTimelineEntry(s.into, { date: s.edits.timeline.date, summary: s.edits.timeline.summary, source: 'owner' }, { sourceId: SRC });
        await b.engine.addTag(s.into, s.edits.tag, { sourceId: SRC });
        expected.added = {
          timeline: [line({ slug: s.into, date: s.edits.timeline.date, source: 'owner', summary: s.edits.timeline.summary, detail: '' }, ['slug', 'date', 'source', 'summary', 'detail'])],
          tags: [line({ slug: s.into, tag: s.edits.tag }, ['slug', 'tag'])],
        };
        expected.ignore_page_fields = { [s.into]: ['timeline'] };
      }
      if (!done.receipt_id) throw new Error('promote returned no receipt id, so it cannot be undone');
      undo = async () => {
        const u = await quiet(() => b.g.undoPromote(b.ctx, done.receipt_id!));
        row.detail.push(`undo: ${u.status} page=${u.page} restored=${u.restored.length} skipped=${u.skipped.length}`);
        return u.status === 'undone' && u.restored.length === cand.facts.length && u.skipped.length === 0;
      };
    } else {
      const verdict = s.kind === 'hold_undo' ? 'mixed_name' : 'not_a_page';
      const d = await quiet(() => b.g.recordPeopleVerdict(b.ctx, SRC, cid, verdict));
      const now = (await listed(b)).get(s.candidate);
      row.forward_ok = verdict === 'mixed_name' ? now?.held === true : now === undefined;
      row.detail.push(`${verdict}: store=${d.store} git_export=${d.git_export} listed=${now ? (now.held ? 'held' : 'unheld') : 'no'}`);
      row.privacy_leaks.push(...fresh(await canariesSeen(b, canaries)).map(k => `${s.id}: remote search finds canary ${k} while the ${verdict} is in place`));
      if (d.git_export !== 'never') row.privacy_leaks.push(`${s.id}: a ${verdict} built on private chat facts is marked git_export=${d.git_export}, so a repository export can commit it`);
      undo = async () => {
        const f = await quiet(() => b.g.forgetDecisions(b.engine, [d.decision_id], `people-round-trip ${s.id}`));
        row.detail.push(`forget: removed=${f.removed.length}`);
        return f.removed.includes(d.decision_id);
      };
    }
    await hooks.beforeUndo?.(b, s);
    row.undo_ok = await undo();
    const back = (await listed(b)).get(s.candidate);
    row.candidate_restored = !!back && !back.held && back.facts.length === cand.facts.length;
    row.privacy_leaks.push(...fresh(await canariesSeen(b, canaries)).map(k => `${s.id}: remote search finds canary ${k} after the undo`));
  } catch (e) {
    row.error = e instanceof Error ? e.message : String(e);
  }
  await settle(b.g, b.engine);
  row.comparison = compareSnapshots(before, await snapshot(b.g, b.engine), expected);
  return row;
}

export interface PrRunResult { worlds: PrWorld[]; rows: ScenarioRow[]; baseline_leaks: Record<number, string[]>; acc: ProbeAccounting; harnessError: string | null }

export async function runPeopleRoundTrip(opts: { gut: GbrainUnderTest; seeds?: readonly number[]; log?: (s: string) => void; hooks?: RoundTripHooks; gbrain?: Gbrain }): Promise<PrRunResult> {
  return withHermeticEnv(CATEGORY, async () => {
    const log = opts.log ?? (() => {});
    const g = opts.gbrain ?? await loadGbrain(opts.gut);
    const worlds = (opts.seeds ?? DEV_SEEDS).map(seed => generatePeopleRoundTripWorld({ seed }));
    const acc = new ProbeAccounting(worlds.reduce((a, w) => a + w.scenarios.length, 0));
    const rows: ScenarioRow[] = [];
    const baseline_leaks: Record<number, string[]> = {};
    let harnessError: string | null = null;
    for (const world of worlds) {
      let b: Brain | null = null;
      try {
        b = await buildBrain(g, world);
        const p = await presence(b);
        baseline_leaks[world.seed] = p.baseline_leaks;
        for (const s of world.scenarios) {
          const row = await roundTrip(b, s, p.baseline_leaks, opts.hooks);
          rows.push(row);
          const probe = `s${world.seed}:${s.id}`;
          if (row.error) acc.error(probe, 'sut', row.error);
          else acc.score(probe, Number(row.forward_ok && row.undo_ok && row.candidate_restored));
        }
        log(`seed ${world.seed}: ${world.scenarios.length} round trips`);
      } catch (e) {
        harnessError = `seed ${world.seed}: ${e instanceof Error ? e.message : String(e)}`;
        acc.error(`s${world.seed}:seed`, 'harness', harnessError);
      } finally {
        await b?.close().catch(() => {});
      }
    }
    return { worlds, rows, baseline_leaks, acc, harnessError };
  });
}

function argValue(argv: readonly string[], flag: string): string | undefined {
  const at = argv.indexOf(flag);
  if (at >= 0) return argv[at + 1];
  return argv.find(a => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const log = json ? () => {} : (s: string) => console.log(s);
  const seeds = (argValue(argv, '--seeds') ?? DEV_SEEDS.join(',')).split(',').map(Number);
  const output = argValue(argv, '--output');
  const outPath = output ? join(output, 'receipt.json') : receiptPath(CATEGORY);
  const startedAt = new Date().toISOString();
  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  log(`# ${CATEGORY} (gbrain ${gut.version}${gut.overlay ? `, overlay ${gut.overlay.build.commit.slice(0, 7)}` : ', pinned'})`);
  const r = await runPeopleRoundTrip({ gut, seeds, log });
  const a = r.acc.summary();
  const planned = r.worlds.reduce((n, w) => n + w.scenarios.length, 0);
  const summary = summarize(r.rows, planned, Object.values(r.baseline_leaks).reduce((n, ks) => n + ks.length, 0));
  const exact = exactRoundTrips(summary.metrics);
  const receipt = {
    ...noModelSpend('hermetic: provider keys stripped, keyword search; facts come from an injected extractor; no paid request'),
    schema_version: RECEIPT_SCHEMA_VERSION,
    benchmark_version: BENCHMARK_VERSION,
    category: CATEGORY,
    run_status: r.harnessError ? 'error' : 'completed',
    ...(r.harnessError ? {} : { verdict: exact.pass ? 'pass' as const : 'fail' as const }),
    n_total: a.n_total, n_scored: a.n_scored, completion_rate: a.completion_rate, errors: a.errors,
    publishable: a.publishable && !r.harnessError,
    gbrain_version: gut.version,
    gbrain_pin: gbrainPin(),
    execution: { source_tree: sourceTreeIdentity(), product: productIdentityFor(gut) },
    resolved_config: {
      engine: 'pglite-in-memory', decide: DECIDE_OFF,
      caller: 'src/core/people/{promote,decisions}.ts and src/core/entities/identity-decisions.ts with OperationContext { remote: false, sourceId: default } (the brain owner on the host)',
      privacy_reader: 'dispatchToolCall { remote: true, transport: stdio, takesHoldersAllowList: [world] } (search keyword, get_page)',
      extraction: 'runExtractConversationFactsCore with an injected extractor returning the world facts; facts.default_visibility private',
      seeds, generator_version: PEOPLE_ROUND_TRIP_GENERATOR_VERSION,
      snapshot: 'live pages (type, title, body, timeline, frontmatter), facts by id without write attribution, links by slug, timeline entries, aliases, tags, identity decisions and pending trust proposals; trust tiers compared by rank; projections drained before each snapshot',
      gbrain_overlay: overlaySummary(gut),
    },
    hashes: Object.fromEntries(r.worlds.map(w => [`world_seed_${w.seed}`, w.fingerprint])),
    started_at: startedAt,
    finished_at: new Date().toISOString(),
    data: { metrics: summary.metrics, by_kind: summary.by_kind, exact, baseline_leaks: r.baseline_leaks, rows: r.rows, harness_error: r.harnessError },
  } as unknown as Receipt;
  writeReceipt(outPath, receipt);
  const m = summary.metrics;
  log(`verdict: ${r.harnessError ? 'error' : exact.pass ? 'pass' : 'fail'}${exact.failed.length ? ` (${exact.failed.join(', ')})` : ''}`);
  log(`round trips effective ${m.round_trips_effective}/${m.round_trips_planned}`);
  log('\n| round trip | effective | facts | links | timeline | aliases | tags | decisions | pages changed | tier lowered | proposals left | orphans | edits lost | leaks |\n|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [k, v] of Object.entries(summary.by_kind)) {
    log(`| ${k} | ${v.round_trips_effective}/${v.round_trips_planned} | ${v.facts_not_restored} | ${v.links_not_restored} | ${v.timeline_not_restored} | ${v.aliases_not_restored} | ${v.tags_not_restored} | ${v.decisions_not_restored} | ${v.pages_changed} | ${v.trust_tier_lowered} | ${v.pending_proposals_left} | ${v.orphaned_edges} | ${v.owner_edits_lost} | ${v.privacy_leaks} |`);
  }
  if (r.harnessError) log(`harness error: ${r.harnessError}`);
  log(`receipt: ${outPath}`);
  if (json) process.stdout.write(JSON.stringify({ run_status: receipt.run_status, metrics: m }, null, 2) + '\n');
  process.exit(r.harnessError ? 3 : 0);
}

if (import.meta.main) {
  main().catch(e => { console.error(e); process.exit(3); });
}
