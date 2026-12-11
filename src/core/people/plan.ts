/**
 * #9906: the plan of one `gbrain people promote`, the one computation its dry run and the promote share, and the digest
 * the owner approves with --expect. The digest covers the selected fact rows' snapshots (id and revision) and every
 * intended change (target, title, type, aliases, each row's move, each row left out and why), so a changed --facts, a row
 * edited, withdrawn or moved since the preview, or a different target or alias list gives a different digest.
 *
 * Rules the plan enforces before anything is written:
 * - create needs the target slug absent (no page, live or deleted, except a page an undone promote of this candidate
 *   created, soft-deleted and left empty: UNDONE_TOMBSTONE_SQL); --into needs a live person page, bound to the revision the preview read;
 * - a first name or a relationship needs --slug and --name; a merge suggestion or an ambiguous name needs --into or --slug;
 *   a duplicate check that did not finish blocks;
 * - a held (mixed-name) candidate moves only the rows --facts names, and never to a page that would adopt the held key
 *   (its basename, its title's slug or one of its aliases is the key);
 * - only owner-approved aliases (--alias) are written; each must appear in a fact the promote moves or be the candidate's
 *   name and must not already name another page; model suggestions and the model's label are shown apart;
 * - world facts never move to a private page (world-to-private exclusion), and rows the assistant or a third party said,
 *   or rows on a holding page, are listed as not movable; a plan with nothing movable writes nothing;
 * - readers (readersWiden): the page must not be readable by anyone who cannot read every contributing fact.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { isMissingSchemaObject, normalizeSlug } from '../utils.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { slugify } from '../entities/resolve.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { resolvePersonTypes } from '../schema-pack/entity-types.ts';
import { appendContextNote } from '../facts/subject-infer.ts';
import { PROMOTE_NOTE } from '../facts/conversation-relink-carry.ts';
import type { GBrainConfig } from '../config.ts';
import { classifyBrainAudience } from '../facts/writeback-audience.ts';
import { derivationPrivateSql } from '../search/private-visibility.ts';
import { findCandidate, type CandidateFact, type DiscoveryPath, type PeopleCandidate } from './candidates.ts';
import { PEOPLE_DOCS } from './access.ts';

export type MoveIneligible = 'world_to_private' | 'private_to_world' | 'not_user_attributed' | 'holding_row' | 'not_selected';
export interface PlannedMove {
  id: number;
  path: DiscoveryPath;
  page: string;
  revision: string;
  from_entity: string | null;
  from_context: string | null;
  to_context: string;
}
export interface PromoteOptions {
  sourceId: string;
  candidate: string;
  into?: string;
  /** Target source holding (or receiving) the person page; defaults to checking `sourceId` then `default` for `--into`. */
  intoSource?: string;
  /** Opt-in page visibility for `create` mode: `world` is admitted strictly when `brain.audience=personal` and all selected facts are `world`. */
  visibility?: 'private' | 'world';
  /** Optional host file config mirror for `brain.audience` resolution. */
  config?: GBrainConfig | null;
  slug?: string;
  name?: string;
  aliases?: string[];
  facts?: number[];
  /** The candidate already read (the list plans each listed candidate); else it is looked up by `candidate`. */
  found?: PeopleCandidate;
}
export interface PromotePlan {
  receipt_id: string;
  digest: string;
  source_id: string;
  source_incarnation: string;
  candidate_id: string;
  key: string;
  kind: PeopleCandidate['kind'];
  held: boolean;
  mode: 'create' | 'into';
  target: string;
  target_source_id: string;
  target_source_incarnation?: string;
  target_revision: string | null;
  target_private: boolean;
  title: string;
  type: string;
  aliases: string[];
  suggested_aliases: string[];
  /** The model check's label for the current evidence (advisory), or null. */
  label: string | null;
  conversations: string[];
  moves: PlannedMove[];
  ineligible: Array<{ id: number; reason: MoveIneligible }>;
  duplicate: PeopleCandidate['duplicate'];
  /** Set when the plan cannot be applied: the refusal promote throws (the dry run prints it). */
  blocked: { reason: string; message: string; suggestion: string } | null;
}

export { PROMOTE_NOTE };

/** SQL: page `p` is the tombstone an undo of candidate $3 left at its target: soft-deleted, still empty, with an undone receipt for it. */
export const UNDONE_TOMBSTONE_SQL = `p.deleted_at IS NOT NULL AND COALESCE(btrim(p.compiled_truth), '') = '' AND COALESCE(btrim(p.timeline), '') = ''
  AND COALESCE(p.body_bytes, 0) = 0 AND COALESCE(p.frontmatter->>'promoted_from_candidate', '') = $3
  AND EXISTS (SELECT 1 FROM people_promotion_receipts u WHERE COALESCE(u.plan->>'target_source_id', u.source_id) = p.source_id AND u.candidate_id = $3 AND u.target_slug = p.slug AND u.state = 'undone')`;

/** A uuid-shaped request id from a digest of its parts (the conversation relink's shape), stable across a resume. */
export function stableRequestId(parts: unknown[]): string {
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function planDigest(p: Omit<PromotePlan, 'receipt_id' | 'digest' | 'blocked' | 'suggested_aliases' | 'label' | 'conversations' | 'duplicate'>): string {
  return createHash('sha256').update(JSON.stringify(['people-promote-v1', p.source_id, p.source_incarnation, p.candidate_id, p.mode, p.target,
    p.target_revision, p.target_private, p.title, p.type, [...p.aliases].sort(), p.held,
    p.moves.map(m => [m.id, m.revision, m.from_entity, m.page, m.to_context]), p.ineligible.map(i => [i.id, i.reason]),
    ...(p.target_source_id !== p.source_id ? [p.target_source_id, p.target_source_incarnation ?? ''] : [])])).digest('hex').slice(0, 16);
}

const refuse = (reason: string, message: string, suggestion: string) => ({ reason, message, suggestion });

/** True strictly when `brain.audience` is explicitly declared `personal` (never heuristic-only, shared or unknown). */
export async function isDeclaredPersonalBrain(engine: BrainEngine, fileCfg?: GBrainConfig | null): Promise<{ ok: boolean; audience: string }> {
  const res = await classifyBrainAudience(engine, fileCfg);
  const declared = res.reasons.includes('declared: brain.audience=personal');
  return { ok: res.audience === 'personal' && !res.unproven && declared, audience: declared ? 'personal' : res.audience === 'shared' ? 'shared' : 'undeclared' };
}

async function personType(engine: BrainEngine, sourceId: string): Promise<{ type: string; types: string[] }> {
  const r = await resolvePersonTypes(engine, [sourceId]);
  const types = r.filter.per_source.find(s => s.source_id === sourceId)?.types ?? r.filter.types ?? [];
  return { type: types.includes('person') || !types.length ? 'person' : types[0]!, types: types.length ? types : ['person'] };
}

/**
 * Whether the page would be readable by someone who cannot read every contributing fact: a private fact, or any fact
 * from a conversation page fact reads treat as private (derivationPrivateSql, deleted rows included), on a page that is not private; a credential that reads private pages in this source or the target source (a private-facts grant never reads chat facts:
 * grantedPrivateFactSql leaves out transcript-lane rows, so no credential but the owner reads the evidence); a contributing conversation
 * page with its own readers (readable_by) or a folder rule the target page is not under.
 */
export async function readersWiden(engine: BrainEngine, sourceId: string, target: string, targetPrivate: boolean,
  facts: ReadonlyArray<Pick<CandidateFact, 'visibility' | 'page'>>, targetSourceId = sourceId): Promise<string | null> {
  if (!facts.length) return null;
  const pages = [...new Set(facts.map(f => f.page))];
  const privatePages = new Set((await engine.executeRaw<{ slug: string }>(`SELECT DISTINCT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[])
      AND ${derivationPrivateSql('p')}`, [sourceId, pages])).map(r => r.slug));
  const anyPrivate = facts.some(f => f.visibility === 'private' || privatePages.has(f.page));
  if (anyPrivate && !targetPrivate) return `${target} is not private, so readers who cannot read private facts or private conversations would read names taken from them`;
  const crossSource = targetSourceId !== sourceId;
  if (anyPrivate || crossSource) {
    // One fail-closed credential check covering BOTH:
    // (1) anyPrivate: any live token/client with private_pages='granted_sources' that may read sourceId or targetSourceId;
    // (2) crossSource: any live token/client that may read targetSourceId without provably reading evidence sourceId.
    const [cred] = await engine.executeRaw<{ label: string; kind: 'private' | 'cross_source' }>(`
      SELECT label, kind FROM (
        SELECT 'token ' || name AS label, 'private'::text AS kind FROM access_tokens t
         WHERE $3::boolean AND revoked_at IS NULL AND private_pages = 'granted_sources'
           AND COALESCE(source_grant, '') <> 'none'
           AND (source_id IN ($1, $2) OR $1 = ANY(COALESCE(federated_read, '{}')) OR $2 = ANY(COALESCE(federated_read, '{}'))
             OR source_grant IS NOT NULL OR (source_id IS NULL AND federated_read IS NULL)
             OR (to_jsonb(t)->>'read_shared_revision' IS NOT NULL AND to_jsonb(t)->>'read_shared_revision' = to_jsonb(t)->>'grant_revision'))
        UNION ALL
        SELECT 'OAuth client ' || client_id AS label, 'private'::text AS kind FROM oauth_clients c
         WHERE $3::boolean AND deleted_at IS NULL AND private_pages = 'granted_sources'
           AND COALESCE(source_grant, '') <> 'none'
           AND (source_id IN ($1, $2) OR $1 = ANY(COALESCE(federated_read, '{}')) OR $2 = ANY(COALESCE(federated_read, '{}'))
             OR source_grant IS NOT NULL OR (source_id IS NULL AND federated_read IS NULL)
             OR (to_jsonb(c)->>'read_shared_revision' IS NOT NULL AND to_jsonb(c)->>'read_shared_revision' = to_jsonb(c)->>'grant_revision'))
        UNION ALL
        SELECT 'token ' || name AS label, 'cross_source'::text AS kind FROM access_tokens t
         WHERE $4::boolean AND revoked_at IS NULL AND COALESCE(source_grant, '') <> 'none'
           AND (source_id = $2 OR $2 = ANY(COALESCE(federated_read, '{}'))
             OR (source_id IS NULL AND cardinality(COALESCE(federated_read, '{}')) = 0)
             OR (source_grant IS NULL AND to_jsonb(t)->'permissions' IS NOT NULL)
             OR (to_jsonb(t)->>'read_shared_revision' IS NOT NULL AND to_jsonb(t)->>'read_shared_revision' = to_jsonb(t)->>'grant_revision'))
           AND NOT (source_id = $1 OR $1 = ANY(COALESCE(federated_read, '{}'))
             OR (source_grant = 'default' AND source_id IS NULL AND cardinality(COALESCE(federated_read, '{}')) = 0))
        UNION ALL
        SELECT 'OAuth client ' || client_id AS label, 'cross_source'::text AS kind FROM oauth_clients c
         WHERE $4::boolean AND deleted_at IS NULL AND COALESCE(source_grant, '') <> 'none'
           AND (source_id = $2 OR $2 = ANY(COALESCE(federated_read, '{}'))
             OR (source_id IS NULL AND cardinality(COALESCE(federated_read, '{}')) = 0)
             OR (to_jsonb(c)->>'read_shared_revision' IS NOT NULL AND to_jsonb(c)->>'read_shared_revision' = to_jsonb(c)->>'grant_revision'))
           AND NOT (source_id = $1 OR $1 = ANY(COALESCE(federated_read, '{}'))
             OR (source_id IS NULL AND cardinality(COALESCE(federated_read, '{}')) = 0 AND source_grant IS NULL))
      ) q LIMIT 1`, [sourceId, targetSourceId, anyPrivate, crossSource]);
    if (cred) {
      return cred.kind === 'private'
        ? `${cred.label} reads private pages in source ${targetSourceId} but no credential reads chat facts, so it would read names taken from private facts`
        : `${cred.label} reads source ${targetSourceId} without provably reading evidence source ${sourceId}, so cross-source publication would disclose names or aliases to a wider audience`;
    }
  }
  const [narrow] = await engine.executeRaw<{ slug: string }>(`SELECT p.slug FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[])
      AND (p.page_readers IS NOT NULL OR NOT COALESCE(gbrain_access_folder_rules(p.source_id, p.slug), '{}') <@ COALESCE(gbrain_access_folder_rules($4, $3), '{}'))
    ORDER BY p.slug LIMIT 1`, [sourceId, pages, target, targetSourceId]);
  return narrow ? `conversation ${narrow.slug} has narrower readers (readable_by or a folder rule) than ${target}` : null;
}

/** Whether a page at `slug` titled `title` with `aliases` would be found for `key` by name: its basename, title or an alias is the key. */
export function adoptsKey(key: string, slug: string, title: string, aliases: readonly string[]): boolean {
  const base = key.split('/').pop()!;
  return slug.split('/').pop() === base || slugify(title) === base || aliases.some(a => slugify(a) === base);
}

export async function planPromote(engine: BrainEngine, opts: PromoteOptions): Promise<PromotePlan> {
  const c = opts.found ?? await findCandidate(engine, opts.sourceId, opts.candidate, { targetSourceId: opts.intoSource });
  if (!c) {
    throw opError('people_candidate_not_found', `No live chat fact in source ${opts.sourceId} names candidate ${opts.candidate}, so nothing was planned.`,
      `List candidates with gbrain people candidates --source ${opts.sourceId}; a candidate id is 16 hex characters.`, { docs: `${PEOPLE_DOCS}#promote` });
  }
  const source = await engine.readSourceIncarnation(opts.sourceId);
  let blocked: PromotePlan['blocked'] = null;
  const block = (b: NonNullable<PromotePlan['blocked']>) => { blocked ??= b; };
  const mode: 'create' | 'into' = opts.into ? 'into' : 'create';
  let targetSourceId = opts.intoSource ?? opts.sourceId;
  if (opts.intoSource) {
    const targetSrc = await engine.readSourceRow(opts.intoSource);
    if (!targetSrc || targetSrc.archived) block(refuse('target_source_missing', `Source ${opts.intoSource} is not an active source.`, 'Pass --into-source with an active source id (gbrain sources list).'));
  }
  let target = normalizeSlug((opts.into ?? opts.slug ?? (c.kind === 'full_name' ? `people/${c.key}` : '')).trim());
  let title = opts.name?.trim() || (c.kind === 'full_name' ? c.name : '');
  let targetRevision: string | null = null;
  let targetPrivate = true;
  let existingAliases: string[] = [];
  const readTargetPage = (src: string) => engine.executeRaw<{ type: string; title: string | null; private: boolean; aliases: unknown }>(`SELECT p.type, p.title,
      COALESCE(lower(p.frontmatter->>'visibility') = 'private', false) AS private, p.frontmatter->'aliases' AS aliases
    FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`, [src, target]);
  if (mode === 'into') {
    let [page] = await readTargetPage(targetSourceId);
    if (!page && !opts.intoSource && opts.sourceId !== 'default') {
      const defSrc = await engine.readSourceRow('default');
      if (defSrc && !defSrc.archived) {
        const [defPage] = await readTargetPage('default');
        if (defPage) { page = defPage; targetSourceId = 'default'; }
      }
    }
    if (!page) {
      const searched = !opts.intoSource && opts.sourceId !== 'default' ? `source ${opts.sourceId} or default` : `source ${targetSourceId}`;
      block(refuse('target_missing', `${target} is not a live page in ${searched}.`, 'Pass --into with the slug of an existing person page (and --into-source <id> if it lives in another source), or omit --into to create one.'));
    } else {
      const { types } = await personType(engine, targetSourceId);
      if (!types.includes(page.type)) block(refuse('target_not_person', `${target} is a ${page.type} page, not a person page.`, 'Pass --into with a person page.'));
      targetRevision = (await engine.readPageSnapshot(target, { sourceId: targetSourceId }))?.revision ?? null;
      targetPrivate = page.private;
      if (opts.visibility === 'world' && targetPrivate) {
        block(refuse('visibility_mismatch', `${target} in source ${targetSourceId} is a private page; --visibility world cannot widen an existing private page.`, 'Omit --visibility world to merge into that private page, or target an existing world person page.'));
      } else if (opts.visibility === 'private' && !targetPrivate) {
        block(refuse('visibility_mismatch', `${target} in source ${targetSourceId} is a world page, not a private page.`, 'Omit --visibility private to merge into that world page, or target a private person page.'));
      }
      title = page.title ?? target;
      existingAliases = Array.isArray(page.aliases) ? page.aliases.filter((a): a is string => typeof a === 'string') : [];
    }
  } else {
    if (opts.visibility === 'world') {
      const aud = await isDeclaredPersonalBrain(engine, opts.config);
      if (!aud.ok) {
        block(refuse('visibility_world_requires_personal',
          `--visibility world requires an explicitly declared personal brain (brain.audience=personal; currently ${aud.audience}).`,
          'Declare a personal brain with gbrain config set brain.audience personal if only you use this brain. Otherwise omit --visibility world to create a private database-only page.'));
      }
      targetPrivate = false;
    }
    if (!target || !title) block(refuse('needs_slug_and_name', `${c.name} is a ${c.kind === 'relationship' ? 'relationship' : 'first name'} only, so gbrain will not name a page from it.`,
      'Pass --slug people/<name> and --name "<Full Name>" for the person it is, or --into an existing page.'));
    else if (!target.includes('/') || target.startsWith('.') || target.includes('..')) block(refuse('needs_slug_and_name', `${target} is not a page slug under a folder.`, 'Pass --slug people/<name>.'));
    else if ((await engine.executeRaw(`SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND NOT (${UNDONE_TOMBSTONE_SQL})`, [targetSourceId, target, c.candidate_id])).length) {
      block(refuse('target_exists', `A page ${target} already exists in source ${targetSourceId} (live or deleted).`, `Merge into it with --into ${target}${targetSourceId !== opts.sourceId ? ` --into-source ${targetSourceId}` : ''}, or pass another --slug.`));
    }
    if (!opts.slug && (c.duplicate.status === 'merge_suggestion' || c.duplicate.status === 'ambiguous')) {
      const intoHint = c.duplicate.source_id && c.duplicate.source_id !== opts.sourceId ? ` --into-source ${c.duplicate.source_id}` : '';
      block(refuse('duplicate_unresolved', `${c.name} already matches ${c.duplicate.pages.join(', ')}${c.duplicate.source_id && c.duplicate.source_id !== opts.sourceId ? ` in source ${c.duplicate.source_id}` : ''}.`, `Merge with --into ${c.duplicate.pages[0]}${intoHint}, or pass --slug to create a separate page on purpose.`));
    }
  }
  if (targetSourceId !== opts.sourceId && target) {
    const localNamesake = await engine.readPageSnapshot(target, { sourceId: opts.sourceId, includeDeleted: true });
    if (localNamesake) {
      block(refuse('target_exists', `Source ${opts.sourceId} already has a page ${target} (${localNamesake.page.deleted_at ? 'deleted' : 'live'}), so moving chat facts onto ${targetSourceId}:${target} would collide with that namesake.`,
        `Merge into ${opts.sourceId}'s own ${target}, or choose a distinct slug.`));
    }
  }
  const targetSourceIncarnation = targetSourceId === opts.sourceId
    ? (source?.incarnation ?? '')
    : ((await engine.readSourceIncarnation(targetSourceId))?.incarnation ?? '');
  const { type } = await personType(engine, targetSourceId);
  if (c.duplicate.status === 'check_incomplete') block(refuse('duplicate_check_incomplete', `The check for existing pages named ${c.name} did not finish.`, 'Run the command again.'));
  if (c.held && !opts.facts?.length) block(refuse('held_needs_facts', `${c.name} is held as a name two people share, so it is never moved whole.`, 'Pass --facts <id,id,...> naming the rows that are this person (gbrain people candidates --json lists them).'));
  const aliases = [...new Set((opts.aliases ?? []).map(a => a.trim()).filter(Boolean))].filter(a => !existingAliases.includes(a));
  if (c.held && target && title && adoptsKey(c.key, target, title, [...existingAliases, ...aliases])) {
    block(refuse('target_adopts_held_key', `${target} would be found by the held name ${c.name}, so the other person's rows would read as this page's.`,
      'Pick a slug and a title whose slug differ from the held name (for example add a distinguishing word), and no alias spelled like it.'));
  }
  for (const alias of aliases) {
    const [taken] = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM page_aliases WHERE source_id = $1 AND alias_norm = $2 AND slug <> $3
      UNION SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug <> $3 AND lower(title) = lower($4) LIMIT 1`,
      [targetSourceId, normalizeAlias(alias), target, alias]);
    if (taken) block(refuse('alias_collision', `Alias "${alias}" already names ${taken.slug}.`, 'Drop that alias, or merge with --into it.'));
  }
  const ids = new Set(c.facts.map(f => f.id));
  const unknown = (opts.facts ?? []).filter(id => !ids.has(id));
  if (unknown.length) block(refuse('facts_not_in_candidate', `Fact row(s) ${unknown.join(', ')} are not live rows of this candidate.`, 'Pass ids from gbrain people candidates --json.'));
  const selected = opts.facts?.length ? new Set(opts.facts) : ids;
  const moves: PlannedMove[] = [];
  const ineligible: PromotePlan['ineligible'] = [];
  const privateInWorld: number[] = [];
  for (const f of c.facts) {
    if (!selected.has(f.id)) continue;
    if (f.path === 'holding') { ineligible.push({ id: f.id, reason: 'holding_row' }); continue; }
    if (!f.user_attributed) { ineligible.push({ id: f.id, reason: 'not_user_attributed' }); continue; }
    if (f.visibility === 'world' && targetPrivate) { ineligible.push({ id: f.id, reason: 'world_to_private' }); continue; }
    if (f.visibility === 'private' && !targetPrivate && mode === 'create') {
      ineligible.push({ id: f.id, reason: 'private_to_world' });
      privateInWorld.push(f.id);
      continue;
    }
    moves.push({ id: f.id, path: f.path, page: f.page, revision: f.revision, from_entity: f.entity_slug, from_context: null, to_context: '' });
  }
  if (privateInWorld.length) {
    block(refuse('private_fact_in_world_promote',
      `Cannot create a world page because selected fact(s) ${privateInWorld.join(', ')} are private; private facts never widen to a world page.`,
      'Pass --facts with only world fact ids, or omit --visibility world to create a private database-only page.'));
  }
  const claims = c.facts.filter(f => moves.some(m => m.id === f.id)).map(f => f.fact.toLowerCase());
  for (const alias of aliases) {
    if (alias.toLowerCase() !== c.name.toLowerCase() && !claims.some(t => t.includes(alias.toLowerCase()))) {
      block(refuse('alias_without_evidence', `Alias "${alias}" appears in none of the facts this promote moves.`, 'Pass only aliases the moved facts use.'));
    }
  }
  if (moves.length) {
    const ctx = new Map((await engine.executeRaw<{ id: number | string; context: string | null }>('SELECT id, context FROM facts WHERE source_id = $1 AND id = ANY($2::bigint[])',
      [opts.sourceId, moves.map(m => m.id)])).map(r => [Number(r.id), r.context]));
    for (const m of moves) { m.from_context = ctx.get(m.id) ?? null; m.to_context = appendContextNote(m.from_context, `${PROMOTE_NOTE} ${c.candidate_id}`); }
  } else {
    const onlyWorldToPrivate = ineligible.length > 0 && ineligible.every(i => i.reason === 'world_to_private');
    block(refuse('no_movable_rows', `None of the selected rows of ${c.name} can move to ${target || 'a page'}${ineligible.length ? ` (${[...new Set(ineligible.map(i => i.reason))].join(', ')})` : ''}, so no page is written.`,
      onlyWorldToPrivate
        ? 'World facts never move to a private page. On a personal brain (brain.audience=personal), pass --visibility world to create a world page, or merge into an existing world page with --into.'
        : 'World facts never move to a private page, and rows the assistant said or a holding page holds stay where they are.'));
  }
  if (target && moves.length) {
    const widen = await readersWiden(engine, opts.sourceId, target, targetPrivate, c.facts.filter(f => moves.some(m => m.id === f.id)), targetSourceId);
    if (widen) block(refuse('readers_widen', `Promote refused: ${widen}.`, 'Leave this candidate, or merge into a page with the same or narrower readers.'));
  }
  const [labelRow] = await engine.executeRaw<{ label: string; suggested_aliases: unknown }>(`SELECT label, suggested_aliases FROM people_candidate_labels
    WHERE source_id = $1 AND candidate_id = $2 AND evidence_hash = $3`, [opts.sourceId, c.candidate_id, c.evidence_hash]);
  const suggested = Array.isArray(labelRow?.suggested_aliases) ? (labelRow!.suggested_aliases as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const base = { source_id: opts.sourceId, source_incarnation: source?.incarnation ?? '', candidate_id: c.candidate_id, key: c.key, kind: c.kind, held: c.held,
    mode, target, target_source_id: targetSourceId, ...(targetSourceId !== opts.sourceId ? { target_source_incarnation: targetSourceIncarnation } : {}),
    target_revision: targetRevision, target_private: targetPrivate, title, type, aliases, moves, ineligible };
  const digest = planDigest(base);
  return { ...base, digest, receipt_id: digest, suggested_aliases: suggested.filter(s => !aliases.includes(s)), label: labelRow?.label ?? null, conversations: c.conversations, duplicate: c.duplicate, blocked };
}

export interface CrossSourcePromotionTarget {
  source_id: string;
  slug: string;
  target_source_id: string;
  target_live: boolean;
  target_deleted: boolean;
}

/**
 * #10842: resolves `(source_id, slug)` pairs that have NO local page in `source_id`
 * to their committed cross-source `people_promotion_receipts` target page, if any.
 */
export async function readCommittedCrossSourcePromotions(
  engine: BrainEngine,
  pairs: ReadonlyArray<{ source_id: string; slug: string }>,
): Promise<Map<string, CrossSourcePromotionTarget>> {
  const out = new Map<string, CrossSourcePromotionTarget>();
  if (!pairs.length || typeof engine.executeRaw !== 'function') return out;
  const dedup = [...new Map(pairs.map(p => [`${p.source_id}\u0000${p.slug}`, p])).values()];
  try {
    const rows = await engine.executeRaw<CrossSourcePromotionTarget>(
      `SELECT DISTINCT ON (r.source_id, r.target_slug)
         r.source_id,
         r.target_slug AS slug,
         COALESCE(r.plan->>'target_source_id', r.source_id) AS target_source_id,
         (p.id IS NOT NULL AND p.deleted_at IS NULL) AS target_live,
         (p.id IS NOT NULL AND p.deleted_at IS NOT NULL) AS target_deleted
       FROM people_promotion_receipts r
       JOIN unnest($1::text[], $2::text[]) AS q(source_id, slug)
         ON r.source_id = q.source_id AND r.target_slug = q.slug
       LEFT JOIN pages p
         ON p.source_id = COALESCE(r.plan->>'target_source_id', r.source_id)
        AND p.slug = r.target_slug
       WHERE r.state = 'committed'
         AND COALESCE(r.plan->>'target_source_id', r.source_id) <> r.source_id
         AND NOT EXISTS (SELECT 1 FROM pages lp WHERE lp.source_id = r.source_id AND lp.slug = r.target_slug)
       ORDER BY r.source_id, r.target_slug, r.updated_at DESC`,
      [dedup.map(p => p.source_id), dedup.map(p => p.slug)],
    );
    for (const r of rows) out.set(`${r.source_id}\u0000${r.slug}`, r);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (!isMissingSchemaObject(err, 'table', ['people_promotion_receipts'])) throw err;
  }
  return out;
}
