/**
 * #9906: `gbrain people candidates`, the free, read-only list of people who keep coming up in a source's chat facts and
 * have no page. Computed on every read, never stored. Three discovery paths, one bounded read per source:
 * - name_key: live conversation facts saved under a bare name key with no page at that key (facts.unbacked_entity_keys);
 *   a key the extractor made from a relationship (`user-s-sister`) joins that relationship's group;
 * - mention: live conversation facts with no person, grouped by the free name-mention pass (names.ts), marked
 *   first_name_only or relationship when that is all the claim says;
 * - holding: rows a holding page (memory/unattributed) holds for a bare name key on a strict git-canonical source.
 * Withdrawn facts never count (withdrawalCoversFactSql, in the same query), and neither do outcome markers. A conversation
 * counts once: imports by harness and session id, archive days and parts by the slug they share. Dates are the
 * conversation's own (the page's effective date), so a backdated event never stretches the span. A group is listed when it
 * reaches people.candidates.min_conversations (3), min_facts (5) and min_span_days (7); the rest are counted.
 *
 * Each candidate is checked against existing pages (resolveStrictEntityReference, the alias table and an exact title or
 * basename match): one page makes it a merge suggestion, two or more ambiguous, more than CROWDED_LIMIT crowded (counted,
 * not listed); a check that could not finish blocks promote. The owner is never a candidate; an assistant product name
 * is flagged. A "not a page" decision hides the candidate; a mixed-name hold lists it as held.
 * Trusted local owner only (access.ts): callers check before calling.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { AUDIT_ROW_SOURCES, outcomeMarkerSql } from '../facts/audit-sources.ts';
import { derivedConversationRow } from '../facts/conversation-relink.ts';
import { unbackedEntitySql } from '../facts/withdrawal-schema.ts';
import { withdrawalCoversFactSql } from '../access/member-facts.ts';
import { factFingerprintsLateralSql, notWithdrawnFactSql } from '../facts/withdrawal-join-sql.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { resolveStrictEntityReference, slugify } from '../entities/resolve.ts';
import { ownerIdentity } from '../identity/owner.ts';
import { ENTITY_LINKABLE_SQL } from '../facts/attribution.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { displayName, isAssistantName, nameMentions, relationshipOfKey, type CandidateKind } from './names.ts';

export const MIN_CONVERSATIONS_KEY = 'people.candidates.min_conversations';
export const MIN_FACTS_KEY = 'people.candidates.min_facts';
export const MIN_SPAN_DAYS_KEY = 'people.candidates.min_span_days';
/** Live facts one source read considers; reported when reached. */
export const PEOPLE_SCAN_ROWS = 50_000;
/** Milliseconds the name-mention pass may run per source; reported when reached. */
export const PEOPLE_SCAN_MS = 15_000;
/** More pages than this carrying a candidate's name: counted as crowded and not listed. */
export const CROWDED_LIMIT = 5;
/** Listed candidates checked against existing pages; the rest are cut from the list and counted. */
export const LIST_LIMIT = 200;
/** The identity-decision group ids of a people verdict. */
export const PEOPLE_DECISION = { not_a_page: 'people:not_a_page', mixed_name: 'people:mixed_name' } as const;

export type DiscoveryPath = 'name_key' | 'mention' | 'holding';
export interface CandidateFact {
  id: number;
  fact: string;
  entity_slug: string | null;
  /** The page the row sits on: the conversation page, or the holding page. */
  page: string;
  conversation: string;
  observed_at: string;
  visibility: 'private' | 'world';
  user_attributed: boolean;
  path: DiscoveryPath;
  /** Changes whenever the row's claim, subject, context or write changes. */
  revision: string;
  dimension: string | null;
  superseded_by: number | null;
}
export type DuplicateStatus = 'new' | 'merge_suggestion' | 'ambiguous' | 'crowded' | 'check_incomplete';
export interface PeopleCandidate {
  candidate_id: string;
  source_id: string;
  key: string;
  name: string;
  kind: CandidateKind;
  paths: Record<DiscoveryPath, number>;
  facts: CandidateFact[];
  conversations: string[];
  first_seen: string;
  last_seen: string;
  span_days: number;
  duplicate: { status: DuplicateStatus; pages: string[]; source_id?: string; matches?: Array<{ source_id: string; slug: string }>; near?: string; near_source_id?: string };
  flags: Array<'assistant_name'>;
  held: boolean;
  evidence_hash: string;
}
export interface CandidatesReport {
  source_id: string;
  thresholds: { min_conversations: number; min_facts: number; min_span_days: number };
  candidates: PeopleCandidate[];
  diagnostics: {
    facts_by_path: Record<DiscoveryPath, number>;
    linked_facts: number;
    conversations_without_facts: number;
    groups_below_threshold: number;
    rejected: number;
    owner_excluded: number;
    crowded: number;
    over_list_limit: number;
    bounded: Array<'row_cap' | 'time_cap'>;
  };
}

const LIVE = 'f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())';
const NOT_WITHDRAWN = notWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1', keyMatch: 'distinct' });

/** The stable, name-free id of a candidate: 16 hex of sha256 over the source and its key. */
export function candidateId(sourceId: string, key: string): string {
  return createHash('sha256').update(`people-candidate-v1\u0000${sourceId}\u0000${key}`).digest('hex').slice(0, 16);
}

/** The member an identity decision about a candidate names: a name-free, tilde-led slug no page can hold. */
export const candidateMember = (sourceId: string, id: string) => ({ source_id: sourceId, slug: `~people/${id}` });

/** sha256 over the facts' ids and revisions: changes when a row is added, withdrawn, purged, moved or edited. */
export function evidenceHash(facts: ReadonlyArray<Pick<CandidateFact, 'id' | 'revision'>>): string {
  return createHash('sha256').update([...facts].sort((a, b) => a.id - b.id).map(f => `${f.id}:${f.revision}`).join('\n')).digest('hex').slice(0, 32);
}

async function intConfig(engine: BrainEngine, key: string, fallback: number): Promise<number> {
  const n = Number.parseInt((await engine.getConfig(key)) ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** A fact row's revision (alias f): changes whenever its claim, subject, context, visibility, write, supersession or slot changes. */
export const FACT_REVISION_SQL = `md5(concat_ws('|', f.fact, COALESCE(f.entity_slug, ''), COALESCE(f.context, ''), f.visibility, COALESCE(f.last_written_at, f.created_at)::text, COALESCE(f.superseded_by::text, ''), COALESCE(f.dimension, '')))`;

/** The SQL select list and joins of a candidate fact row (alias f), shared by discovery and promote's recheck. */
export const CANDIDATE_FACT_SELECT = `SELECT f.id, f.fact, f.entity_slug, f.source_markdown_slug AS page, f.visibility, f.dimension, f.superseded_by,
    ${ENTITY_LINKABLE_SQL} AS user_attributed,
    ${FACT_REVISION_SQL} AS revision,
    COALESCE(p.effective_date, f.created_at)::text AS observed_at,
    CASE WHEN p.frontmatter->'transcript_import'->>'harness' IS NOT NULL AND p.frontmatter->'transcript_import'->>'session_id' IS NOT NULL
         THEN (p.frontmatter->'transcript_import'->>'harness') || ':' || (p.frontmatter->'transcript_import'->>'session_id')
         ELSE regexp_replace(f.source_markdown_slug, '-p[0-9]+$', '') END AS conversation,
    CASE WHEN ${holdingSlugSql('f.source_markdown_slug')} THEN 'holding' WHEN f.entity_slug IS NULL THEN 'mention' ELSE 'name_key' END AS path
  FROM facts f LEFT JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL ${factFingerprintsLateralSql('f', 'fp')}`;

/** The live, unwithdrawn rows any discovery path reads (alias f, $1 the source, $2 the audit sources); a deleted conversation's rows are not. */
export const CANDIDATE_FACT_WHERE = `f.source_id = $1 AND ${LIVE} AND NOT ${outcomeMarkerSql('f')} AND ${NOT_WITHDRAWN}
  AND NOT EXISTS (SELECT 1 FROM pages dp WHERE dp.source_id = f.source_id AND dp.slug = f.source_markdown_slug AND dp.deleted_at IS NOT NULL)
  AND ((${derivedConversationRow('$2')} AND NOT ${holdingSlugSql('f.source_markdown_slug')} AND (f.entity_slug IS NULL OR ${unbackedEntitySql('f')}))
    OR (${holdingSlugSql('f.source_markdown_slug')} AND f.entity_slug IS NOT NULL AND ${unbackedEntitySql('f')}))`;

interface RawFact { id: number | string; fact: string; entity_slug: string | null; page: string; visibility: 'private' | 'world'; dimension: string | null;
  superseded_by: number | string | null; user_attributed: boolean; revision: string; observed_at: string; conversation: string; path: DiscoveryPath;
  context?: string | null; live?: boolean }

export interface PromoteRecheckFact extends CandidateFact {
  context: string | null;
  live: boolean;
}

const toFact = (r: RawFact): CandidateFact => ({ id: Number(r.id), fact: r.fact, entity_slug: r.entity_slug, page: r.page, conversation: r.conversation,
  observed_at: r.observed_at, visibility: r.visibility, user_attributed: r.user_attributed === true, path: r.path, revision: r.revision,
  dimension: r.dimension, superseded_by: r.superseded_by === null ? null : Number(r.superseded_by) });

/**
 * Reads the rows of named fact ids in id order.
 * Default ('candidate') returns only rows still matching a live discovery path (synthesize).
 * 'promote_recheck' returns every requested row with live/withdrawn/context status so promote validates all planned
 * IDs, revisions, visibility, and resumed moves before writing or publishing any page.
 */
export async function readCandidateFacts(engine: BrainEngine, sourceId: string, ids: readonly number[]): Promise<CandidateFact[]>;
export async function readCandidateFacts(engine: BrainEngine, sourceId: string, ids: readonly number[], mode: 'promote_recheck'): Promise<PromoteRecheckFact[]>;
export async function readCandidateFacts(engine: BrainEngine, sourceId: string, ids: readonly number[], mode: 'candidate' | 'promote_recheck' = 'candidate'): Promise<CandidateFact[] | PromoteRecheckFact[]> {
  if (!ids.length) return [];
  const sql = mode === 'promote_recheck'
    ? `SELECT f.id, f.fact, f.entity_slug, f.source_markdown_slug AS page, f.visibility, f.dimension, f.superseded_by, f.context,
        ${ENTITY_LINKABLE_SQL} AS user_attributed, ${FACT_REVISION_SQL} AS revision,
        to_char(COALESCE(f.valid_from, f.created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS observed_at,
        '' AS conversation,
        CASE WHEN ${holdingSlugSql('f.source_markdown_slug')} THEN 'holding' WHEN f.entity_slug IS NULL THEN 'mention' ELSE 'name_key' END AS path,
        (${LIVE} AND NOT ${outcomeMarkerSql('f')} AND ${NOT_WITHDRAWN}
          AND NOT EXISTS (SELECT 1 FROM pages dp WHERE dp.source_id = f.source_id AND dp.slug = f.source_markdown_slug AND dp.deleted_at IS NOT NULL)) AS live
      FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
      WHERE f.source_id = $1 AND f.id = ANY($3::bigint[]) AND NOT (f.source = ANY($2::text[])) ORDER BY f.id`
    : `${CANDIDATE_FACT_SELECT} WHERE ${CANDIDATE_FACT_WHERE} AND f.id = ANY($3::bigint[]) ORDER BY f.id`;
  const rows = await engine.executeRaw<RawFact>(sql, [sourceId, [...AUDIT_ROW_SOURCES], [...ids]]);
  return mode === 'promote_recheck'
    ? rows.map(r => ({ ...toFact(r), context: r.context ?? null, live: r.live === true }))
    : rows.map(toFact);
}

interface Group { key: string; name: string; kind: CandidateKind; facts: Map<number, CandidateFact> }

/** Groups rows by the person they are about: the name key, the holding row's key, or each name the claim mentions. */
export function groupCandidateFacts(facts: readonly CandidateFact[], deadline = Infinity): { groups: Map<string, Group>; timedOut: boolean } {
  const groups = new Map<string, Group>();
  const put = (key: string, name: string, kind: CandidateKind, f: CandidateFact) => {
    const g = groups.get(key) ?? { key, name, kind, facts: new Map() };
    groups.set(key, g);
    g.facts.set(f.id, f);
  };
  let timedOut = false;
  for (const [i, f] of facts.entries()) {
    if (f.entity_slug) {
      const rel = relationshipOfKey(f.entity_slug);
      if (rel) put(rel.key, rel.name, rel.kind, f); else put(f.entity_slug, '', 'full_name', f);
      continue;
    }
    if (i % 500 === 0 && Date.now() > deadline) { timedOut = true; break; }
    for (const m of nameMentions(f.fact)) put(m.key, m.name, m.kind, f);
  }
  for (const g of groups.values()) if (g.kind === 'full_name') g.name = displayName(g.key, [...g.facts.values()].map(f => f.fact));
  return { groups, timedOut };
}

/** Builds one candidate from a group (no duplicate check yet). */
export function candidateOf(sourceId: string, g: Group, held: boolean): PeopleCandidate {
  const facts = [...g.facts.values()].sort((a, b) => a.id - b.id);
  const conversations = [...new Set(facts.map(f => f.conversation))].sort();
  const times = facts.map(f => Date.parse(f.observed_at)).filter(Number.isFinite).sort((a, b) => a - b);
  const first = times[0] ?? 0, last = times.at(-1) ?? 0;
  const paths: Record<DiscoveryPath, number> = { name_key: 0, mention: 0, holding: 0 };
  for (const f of facts) paths[f.path]++;
  return {
    candidate_id: candidateId(sourceId, g.key), source_id: sourceId, key: g.key, name: g.name, kind: g.kind, paths, facts, conversations,
    first_seen: new Date(first).toISOString(), last_seen: new Date(last).toISOString(), span_days: Math.floor((last - first) / 86_400_000),
    duplicate: { status: 'new', pages: [] }, flags: isAssistantName(g.key) ? ['assistant_name'] : [], held, evidence_hash: evidenceHash(facts),
  };
}

async function duplicateSources(engine: BrainEngine, sourceId: string, targetSourceId?: string): Promise<string[]> {
  const extra = targetSourceId && targetSourceId !== sourceId ? targetSourceId : sourceId !== 'default' ? 'default' : null;
  if (!extra) return [sourceId];
  const row = await engine.readSourceRow(extra);
  return row && !row.archived ? [sourceId, extra] : [sourceId];
}

/** The pages a candidate's name already names: exact basename or title, alias, or the strict resolver's answer. */
export async function duplicateCheck(engine: BrainEngine, c: Pick<PeopleCandidate, 'source_id' | 'key' | 'name' | 'kind'>,
  opts: { targetSourceId?: string } = {}): Promise<PeopleCandidate['duplicate']> {
  if (c.kind === 'relationship') return { status: 'new', pages: [] };
  try {
    const sources = await duplicateSources(engine, c.source_id, opts.targetSourceId);
    const base = c.key.split('/').pop()!;
    const matchMap = new Map<string, { source_id: string; slug: string }>();
    let strictAmbiguous = false;
    for (const src of sources) {
      const rows = await engine.executeRaw<{ slug: string }>(`SELECT DISTINCT p.slug FROM pages p
         WHERE p.source_id = $1 AND p.deleted_at IS NULL AND strpos(p.slug, '/') > 0
           AND (regexp_replace(p.slug, '^.*/', '') = $2 OR lower(p.title) = lower($3)
             OR EXISTS (SELECT 1 FROM page_aliases a WHERE a.source_id = p.source_id AND a.slug = p.slug AND a.alias_norm = $5))
         ORDER BY p.slug LIMIT $4`, [src, base, c.name, CROWDED_LIMIT + 1, normalizeAlias(c.name)]);
      for (const r of rows) matchMap.set(`${src}\u0000${r.slug}`, { source_id: src, slug: r.slug });
      if (matchMap.size > CROWDED_LIMIT) return { status: 'crowded', pages: [...matchMap.values()].slice(0, CROWDED_LIMIT).map(m => m.slug) };
      if (c.kind === 'full_name') {
        const strict = await resolveStrictEntityReference(engine, src, c.name, { sameName: true });
        if (strict.slug) matchMap.set(`${src}\u0000${strict.slug}`, { source_id: src, slug: strict.slug });
        else if ('miss' in strict && strict.miss === 'ambiguous') strictAmbiguous = true;
      }
    }
    const matches = [...matchMap.values()].sort((a, b) => (a.source_id === c.source_id ? 0 : 1) - (b.source_id === c.source_id ? 0 : 1)
      || a.source_id.localeCompare(b.source_id) || a.slug.localeCompare(b.slug));
    if (matches.length > CROWDED_LIMIT) return { status: 'crowded', pages: matches.slice(0, CROWDED_LIMIT).map(m => m.slug) };
    const cross = matches.some(m => m.source_id !== c.source_id);
    if (strictAmbiguous && matches.length < 2) {
      return { status: 'ambiguous', pages: [...new Set(matches.map(m => m.slug))].sort(), ...(cross ? { matches } : {}) };
    }
    if (matches.length === 1) {
      const m = matches[0]!;
      return { status: 'merge_suggestion', pages: [m.slug], ...(m.source_id !== c.source_id ? { source_id: m.source_id } : {}) };
    }
    if (matches.length > 1) {
      const distinctSources = [...new Set(matches.map(m => m.source_id))];
      return { status: 'ambiguous', pages: [...new Set(matches.map(m => m.slug))].sort(),
        ...(distinctSources.length === 1 && distinctSources[0] !== c.source_id ? { source_id: distinctSources[0] } : {}),
        ...(cross ? { matches } : {}) };
    }
    for (const src of sources) {
      const [near] = await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.type = 'person'
          AND similarity(lower(p.title), lower($2)) > 0.6 ORDER BY similarity(lower(p.title), lower($2)) DESC, p.slug LIMIT 1`, [src, c.name])
        .catch((err: unknown) => { rethrowCapabilityRefusal(err); return []; }); // silent-read-ok: the near-name hint is optional (pg_trgm may be missing)
      if (near) return { status: 'new', pages: [], near: near.slug, ...(src !== c.source_id ? { near_source_id: src } : {}) };
    }
    return { status: 'new', pages: [] };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { status: 'check_incomplete', pages: [] };
  }
}

/** The keys the brain owner answers to: their entity page's basename and title, never a candidate. */
async function ownerKeys(engine: BrainEngine): Promise<Set<string>> {
  const owner = await ownerIdentity(engine).catch(() => null);
  const keys = new Set<string>();
  if (!owner) return keys;
  keys.add(owner.entity.slug.split('/').pop()!);
  const [page] = await engine.executeRaw<{ title: string | null }>('SELECT title FROM pages WHERE slug = $1 AND deleted_at IS NULL LIMIT 1', [owner.entity.slug]);
  if (page?.title) keys.add(slugify(page.title));
  return keys;
}

/** The people verdicts recorded for a source's candidates, by candidate id. */
export async function peopleVerdicts(engine: BrainEngine, sourceId: string): Promise<Map<string, 'not_a_page' | 'mixed_name'>> {
  const out = new Map<string, 'not_a_page' | 'mixed_name'>();
  for (const d of (await engine.listIdentityDecisions()).decisions) {
    if (d.verdict !== 'different' || (d.group_id !== PEOPLE_DECISION.not_a_page && d.group_id !== PEOPLE_DECISION.mixed_name)) continue;
    const m = d.members.length === 1 && d.members[0]!.source_id === sourceId ? /^~people\/([0-9a-f]{16})$/.exec(d.members[0]!.slug) : null;
    if (m) out.set(m[1]!, d.group_id === PEOPLE_DECISION.not_a_page ? 'not_a_page' : 'mixed_name');
  }
  return out;
}

/** Every group of a source's candidate facts, before thresholds (promote and the model check read one by id). */
export async function readSourceGroups(engine: BrainEngine, sourceId: string): Promise<{ groups: Map<string, Group>; bounded: Array<'row_cap' | 'time_cap'>; facts: CandidateFact[] }> {
  const rows = await engine.executeRaw<RawFact>(`${CANDIDATE_FACT_SELECT} WHERE ${CANDIDATE_FACT_WHERE} ORDER BY f.id LIMIT $3`,
    [sourceId, [...AUDIT_ROW_SOURCES], PEOPLE_SCAN_ROWS + 1]);
  const bounded: Array<'row_cap' | 'time_cap'> = [];
  if (rows.length > PEOPLE_SCAN_ROWS) { bounded.push('row_cap'); rows.length = PEOPLE_SCAN_ROWS; }
  const facts = rows.map(toFact);
  const { groups, timedOut } = groupCandidateFacts(facts, Date.now() + PEOPLE_SCAN_MS);
  if (timedOut) bounded.push('time_cap');
  return { groups, bounded, facts };
}

/** One candidate by id or key, whatever its size (promote, hold, reject); null when no live fact names it. */
export async function findCandidate(engine: BrainEngine, sourceId: string, ref: string, opts: { targetSourceId?: string } = {}): Promise<PeopleCandidate | null> {
  const { groups } = await readSourceGroups(engine, sourceId);
  const verdicts = await peopleVerdicts(engine, sourceId);
  for (const g of groups.values()) {
    const id = candidateId(sourceId, g.key);
    if (ref === id || ref === g.key) {
      const c = candidateOf(sourceId, g, verdicts.get(id) === 'mixed_name');
      c.duplicate = await duplicateCheck(engine, c, opts);
      return c;
    }
  }
  return null;
}

export async function listCandidates(engine: BrainEngine, sourceId: string, opts: { targetSourceId?: string } = {}): Promise<CandidatesReport> {
  const thresholds = {
    min_conversations: await intConfig(engine, MIN_CONVERSATIONS_KEY, 3),
    min_facts: await intConfig(engine, MIN_FACTS_KEY, 5),
    min_span_days: await intConfig(engine, MIN_SPAN_DAYS_KEY, 7),
  };
  const { groups, bounded, facts } = await readSourceGroups(engine, sourceId);
  const verdicts = await peopleVerdicts(engine, sourceId);
  const owner = await ownerKeys(engine);
  const diagnostics: CandidatesReport['diagnostics'] = { facts_by_path: { name_key: 0, mention: 0, holding: 0 }, linked_facts: 0,
    conversations_without_facts: 0, groups_below_threshold: 0, rejected: 0, owner_excluded: 0, crowded: 0, over_list_limit: 0, bounded };
  for (const f of facts) diagnostics.facts_by_path[f.path]++;
  const listed: PeopleCandidate[] = [];
  for (const g of groups.values()) {
    const c = candidateOf(sourceId, g, verdicts.get(candidateId(sourceId, g.key)) === 'mixed_name');
    if (c.conversations.length < thresholds.min_conversations || c.facts.length < thresholds.min_facts || c.span_days < thresholds.min_span_days) {
      diagnostics.groups_below_threshold++;
      continue;
    }
    if (owner.has(c.key.split('/').pop()!)) { diagnostics.owner_excluded++; continue; }
    if (verdicts.get(c.candidate_id) === 'not_a_page') { diagnostics.rejected++; continue; }
    listed.push(c);
  }
  listed.sort((a, b) => b.conversations.length - a.conversations.length || b.facts.length - a.facts.length || b.last_seen.localeCompare(a.last_seen) || a.key.localeCompare(b.key));
  diagnostics.over_list_limit = Math.max(0, listed.length - LIST_LIMIT);
  const candidates: PeopleCandidate[] = [];
  for (const c of listed.slice(0, LIST_LIMIT)) {
    c.duplicate = await duplicateCheck(engine, c, opts);
    if (c.duplicate.status === 'crowded') { diagnostics.crowded++; continue; }
    candidates.push(c);
  }
  const [counts] = await engine.executeRaw<{ linked: number | string; unextracted: number | string }>(`SELECT
      (SELECT count(*) FROM facts f WHERE f.source_id = $1 AND ${LIVE} AND ${derivedConversationRow('$2')} AND f.entity_slug IS NOT NULL AND NOT ${unbackedEntitySql('f')}) AS linked,
      (SELECT count(*) FROM pages p WHERE p.source_id = $1 AND p.deleted_at IS NULL AND p.type = 'conversation'
         AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND f.source_markdown_slug = p.slug)) AS unextracted`,
  [sourceId, [...AUDIT_ROW_SOURCES]]);
  diagnostics.linked_facts = Number(counts?.linked ?? 0);
  diagnostics.conversations_without_facts = Number(counts?.unextracted ?? 0);
  return { source_id: sourceId, thresholds, candidates, diagnostics };
}
