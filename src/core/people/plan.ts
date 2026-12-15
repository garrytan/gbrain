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
import type { GBrainConfig } from '../config.ts';
import { opError } from '../ops/contract.ts';
import { normalizeSlug } from '../utils.ts';
import { slugify } from '../entities/resolve.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { resolvePersonTypes } from '../schema-pack/entity-types.ts';
import { appendContextNote } from '../facts/subject-infer.ts';
import { PROMOTE_NOTE } from '../facts/conversation-relink-carry.ts';
import { derivationPrivateLineageSql, withoutCallerAccess, withSchemaVersion } from '../search/private-visibility.ts';
import { brainIsPersonal } from '../owned-folder/destination.ts';
import { ownerOnlyFactSql, ownerOnlyForm, ownerOnlyPageSql, sourceIsOwnerOnly } from '../access/owner-only.ts';
import { recordSchemaVersionIfKnown, schemaVersionSeen } from '../migrate-pending.ts';
import { guestSourceVerdict } from '../guests/note.ts';
import { findCandidate, readCandidateFacts, type CandidateFact, type DiscoveryPath, type PeopleCandidate } from './candidates.ts';
import { PEOPLE_DOCS } from './access.ts';

export type PromoteVisibility = 'private' | 'world';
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
  slug?: string;
  name?: string;
  aliases?: string[];
  facts?: number[];
  /** Target visibility in create mode (default 'private'); 'world' is opt-in on personal brains when all selected facts are already world. */
  visibility?: PromoteVisibility;
  /** Host config mirror for brain-audience classification when no DB brain.audience row is set. */
  config?: GBrainConfig | null;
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

/** SQL: page `p` is the tombstone an undo of candidate $3 left at its target with the same visibility ($4 = target_private): soft-deleted, still empty, with an undone receipt for it. */
export const UNDONE_TOMBSTONE_SQL = `p.deleted_at IS NOT NULL AND COALESCE(btrim(p.compiled_truth), '') = '' AND COALESCE(btrim(p.timeline), '') = ''
  AND COALESCE(p.body_bytes, 0) = 0 AND COALESCE(p.frontmatter->>'promoted_from_candidate', '') = $3
  AND COALESCE(lower(p.frontmatter->>'visibility') = 'private', false) = $4
  AND EXISTS (SELECT 1 FROM people_promotion_receipts u WHERE u.source_id = p.source_id AND u.candidate_id = $3 AND u.target_slug = p.slug AND u.state = 'undone')`;

/** A uuid-shaped request id from a digest of its parts (the conversation relink's shape), stable across a resume. */
export function stableRequestId(parts: unknown[]): string {
  const h = createHash('sha256').update(JSON.stringify(parts)).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function planDigest(p: Omit<PromotePlan, 'receipt_id' | 'digest' | 'blocked' | 'suggested_aliases' | 'label' | 'conversations' | 'duplicate'>): string {
  return createHash('sha256').update(JSON.stringify(['people-promote-v1', p.source_id, p.source_incarnation, p.candidate_id, p.mode, p.target,
    p.target_revision, p.target_private, p.title, p.type, [...p.aliases].sort(), p.held,
    p.moves.map(m => [m.id, m.revision, m.from_entity, m.page, m.to_context]), p.ineligible.map(i => [i.id, i.reason])])).digest('hex').slice(0, 16);
}

const refuse = (reason: string, message: string, suggestion: string) => ({ reason, message, suggestion });

async function personType(engine: BrainEngine, sourceId: string): Promise<{ type: string; types: string[] }> {
  const r = await resolvePersonTypes(engine, [sourceId]);
  const types = r.filter.per_source.find(s => s.source_id === sourceId)?.types ?? r.filter.types ?? [];
  return { type: types.includes('person') || !types.length ? 'person' : types[0]!, types: types.length ? types : ['person'] };
}

export interface PrivateEvidence {
  /** Pages that are derivation-private, lineage-private, origin-restricted, folder/pending-restricted, or owner-only. */
  privatePages: Set<string>;
  /** Page slugs with no row in `pages`, so their frontmatter and lineage cannot be verified. */
  missingPages: Set<string>;
  /** Page slugs whose `pages` row is soft-deleted. */
  deletedPages: Set<string>;
  /** Fact ids carrying owner-only source or lineage (`derivation_inputs` / `owner_only_marks`). */
  ownerOnlyFactIds: number[];
  /** Raw `facts` rows in `factIds` whose visibility is not 'world' (including expired/withdrawn/deleted-conversation rows). */
  nonWorldFactIds: number[];
  /** Ids in `factIds` that have no row in `facts`. */
  missingFactIds: number[];
}

/**
 * Canonical privacy, lineage, missing-page, and raw fact-visibility evidence shared uniformly by `create:world`
 * and `readersWiden` (`--into` world pages). Reuses `derivationPrivateLineageSql`, `ownerOnlyPageSql`,
 * `ownerOnlyFactSql`, and `gbrain_access_*` folder/pending/unreadable checks in one query; fails closed when
 * the schema version is unknown.
 */
export async function worldPrivateEvidence(
  engine: BrainEngine,
  sourceId: string,
  pages: readonly string[],
  factIds: readonly number[] = [],
): Promise<PrivateEvidence> {
  const empty = (): PrivateEvidence => ({
    privatePages: new Set(),
    missingPages: new Set(),
    deletedPages: new Set(),
    ownerOnlyFactIds: [],
    nonWorldFactIds: [],
    missingFactIds: [],
  });
  if (!pages.length && !factIds.length) return empty();
  const version = schemaVersionSeen(engine) ?? await recordSchemaVersionIfKnown(engine);
  const form = ownerOnlyForm(version);
  const pagePredicate = withoutCallerAccess(() =>
    version !== undefined ? withSchemaVersion(version, () => derivationPrivateLineageSql('p')) : derivationPrivateLineageSql('p'),
  );
  const rows = await engine.executeRaw<{ kind: 'page' | 'missing_page' | 'deleted_page' | 'owner_only_fact' | 'non_world_fact' | 'missing_fact'; ref: string }>(`WITH target_pages(slug) AS (
      SELECT s.slug FROM unnest($2::text[]) AS s(slug)
      UNION
      SELECT f.source_markdown_slug FROM facts f
        WHERE f.source_id = $1 AND f.id = ANY($3::bigint[]) AND f.source_markdown_slug IS NOT NULL
    )
    SELECT DISTINCT 'page'::text AS kind, tp.slug AS ref
      FROM target_pages tp
      LEFT JOIN pages p ON p.source_id = $1 AND p.slug = tp.slug
      WHERE gbrain_access_folder_rules($1, tp.slug) IS NOT NULL
        OR gbrain_access_pending_covers($1, tp.slug)
        OR (SELECT gbrain_access_state_unreadable())
        OR (p.id IS NOT NULL AND (${pagePredicate} OR ${ownerOnlyPageSql('p', form)}))
    UNION ALL
    SELECT DISTINCT 'missing_page'::text AS kind, tp.slug AS ref
      FROM target_pages tp
      WHERE NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = tp.slug)
    UNION ALL
    SELECT DISTINCT 'deleted_page'::text AS kind, tp.slug AS ref
      FROM target_pages tp
      JOIN pages p ON p.source_id = $1 AND p.slug = tp.slug
      WHERE p.deleted_at IS NOT NULL
    UNION ALL
    SELECT 'owner_only_fact'::text AS kind, f.id::text AS ref
      FROM facts f WHERE f.source_id = $1 AND f.id = ANY($3::bigint[])
        AND ${ownerOnlyFactSql('f', form)}
    UNION ALL
    SELECT 'non_world_fact'::text AS kind, f.id::text AS ref
      FROM facts f WHERE f.source_id = $1 AND f.id = ANY($3::bigint[])
        AND f.visibility <> 'world'
    UNION ALL
    SELECT 'missing_fact'::text AS kind, x.id::text AS ref
      FROM unnest($3::bigint[]) AS x(id)
      WHERE NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $1 AND f.id = x.id)`, [sourceId, [...pages], [...factIds]]);
  const out = empty();
  for (const r of rows) {
    if (r.kind === 'page') out.privatePages.add(r.ref);
    else if (r.kind === 'missing_page') out.missingPages.add(r.ref);
    else if (r.kind === 'deleted_page') out.deletedPages.add(r.ref);
    else if (r.kind === 'owner_only_fact') out.ownerOnlyFactIds.push(Number(r.ref));
    else if (r.kind === 'non_world_fact') out.nonWorldFactIds.push(Number(r.ref));
    else out.missingFactIds.push(Number(r.ref));
  }
  out.ownerOnlyFactIds.sort((a, b) => a - b);
  out.nonWorldFactIds.sort((a, b) => a - b);
  out.missingFactIds.sort((a, b) => a - b);
  return out;
}

/**
 * Whether `--visibility world` in create mode is refused by brain or source posture: reuses canonical
 * `brainIsPersonal` (proven personal audience, `access.serves !== 'several'`, fewer than 2 enabled members)
 * and requires an active, non-owner-only, non-guest source. Every check fails closed when unreadable.
 */
export async function worldCreateEligibilityBlock(
  engine: BrainEngine,
  sourceId: string,
  fileCfg?: GBrainConfig | null,
  hasPrivateRows = false,
): Promise<PromotePlan['blocked']> {
  const retryHint = hasPrivateRows
    ? 'Omit --visibility world to create a private page.'
    : 'This selection cannot be promoted to a private page either because world facts never move to a private page; leave this candidate, or merge into an existing compatible page with --into.';
  const personal = await brainIsPersonal(engine, fileCfg);
  if (!personal.personal) {
    return refuse('world_requires_personal_brain', `Promote with --visibility world is allowed only on a personal brain (${personal.detail}), so nothing was written.`,
      `Use a single-owner personal brain with access.serves one and brain.audience personal, or ${retryHint.charAt(0).toLowerCase()}${retryHint.slice(1)}`);
  }
  let srcRow: { id: string; archived: boolean } | null = null;
  try {
    srcRow = await engine.readSourceRow(sourceId);
  } catch (err) {
    return refuse('world_requires_personal_brain', `Promote with --visibility world refused: could not verify source ${sourceId} (${err instanceof Error ? err.message : String(err)}).`,
      retryHint);
  }
  if (!srcRow || srcRow.archived) {
    return refuse('world_requires_personal_brain', `Promote with --visibility world refused: source ${sourceId} is missing or archived.`,
      `Use an active non-restricted source. ${retryHint}`);
  }
  if (await sourceIsOwnerOnly(engine, sourceId)) {
    return refuse('world_requires_personal_brain', `Promote with --visibility world is not allowed on owner-only source ${sourceId}, so nothing was written.`,
      hasPrivateRows ? 'Omit --visibility world to keep pages from owner-only sources private and database-only.' : retryHint);
  }
  const guest = await guestSourceVerdict(engine, sourceId);
  if (guest.guest) {
    return refuse('world_requires_personal_brain', `Promote with --visibility world is not allowed on guest source ${sourceId}${guest.lookupError ? ` (${guest.lookupError})` : ''}, so nothing was written.`,
      retryHint);
  }
  return null;
}

/**
 * Whether the page would be readable by someone who cannot read every contributing fact: a private fact, owner-only
 * fact/page lineage, or any fact from a conversation page fact reads treat as private/restricted (full canonical
 * derivationPrivateLineageSql + owner-only + missing-page rules, deleted rows included), on a page that is not private;
 * a credential that reads private pages in this source; or a contributing conversation page with narrower readers or
 * folder/pending rules than the target page.
 */
export async function readersWiden(engine: BrainEngine, sourceId: string, target: string, targetPrivate: boolean, facts: ReadonlyArray<Pick<CandidateFact, 'id' | 'page'> & { visibility?: CandidateFact['visibility'] }>): Promise<string | null> {
  if (!facts.length) return null;
  const pages = [...new Set(facts.map(f => f.page))];
  const factIds = [...new Set(facts.map(f => f.id))];
  const { privatePages, deletedPages, missingPages, ownerOnlyFactIds, nonWorldFactIds } = await worldPrivateEvidence(engine, sourceId, pages, factIds);
  const anyPrivate = facts.some(f => f.visibility === 'private' || privatePages.has(f.page)) || privatePages.size > 0 || ownerOnlyFactIds.length > 0 || nonWorldFactIds.length > 0;
  if (anyPrivate && !targetPrivate) return `${target} is not private, so readers who cannot read private facts, restricted conversations, or owner-only lineage would read names taken from them`;
  if (!targetPrivate && missingPages.size) {
    return `conversation page(s) ${[...missingPages].sort().join(', ')} are missing, so their privacy cannot be verified for non-private target ${target}`;
  }
  if (!targetPrivate && deletedPages.size) {
    return `conversation page(s) ${[...deletedPages].sort().join(', ')} were deleted, so facts from them cannot move onto non-private target ${target}`;
  }
  if (anyPrivate) {
    const [cred] = await engine.executeRaw<{ label: string }>(`SELECT 'token ' || name AS label FROM access_tokens WHERE revoked_at IS NULL
        AND private_pages = 'granted_sources'
        AND (source_id = $1 OR $1 = ANY(COALESCE(federated_read, '{}')) OR source_grant IS NOT NULL OR (source_id IS NULL AND federated_read IS NULL))
      UNION ALL SELECT 'OAuth client ' || client_id FROM oauth_clients WHERE deleted_at IS NULL
        AND private_pages = 'granted_sources'
        AND (source_id = $1 OR $1 = ANY(COALESCE(federated_read, '{}')) OR source_grant IS NOT NULL OR (source_id IS NULL AND federated_read IS NULL))
      LIMIT 1`, [sourceId]);
    if (cred) return `${cred.label} reads private pages in source ${sourceId} but no credential reads chat facts, so it would read names taken from private facts`;
  }
  const [narrow] = await engine.executeRaw<{ slug: string }>(`SELECT s.slug
      FROM (
        SELECT u.slug FROM unnest($2::text[]) AS u(slug)
        UNION
        SELECT f.source_markdown_slug AS slug FROM facts f
          WHERE f.source_id = $1 AND f.id = ANY($4::bigint[]) AND f.source_markdown_slug IS NOT NULL
      ) AS s
      LEFT JOIN pages p ON p.source_id = $1 AND p.slug = s.slug
      WHERE (p.id IS NOT NULL AND (p.page_readers IS NOT NULL OR (p.frontmatter ? 'readable_by')))
        OR NOT COALESCE(gbrain_access_folder_rules($1, s.slug), '{}') <@ COALESCE(gbrain_access_folder_rules($1, $3), '{}')
        OR gbrain_access_pending_covers($1, s.slug)
        OR (SELECT gbrain_access_state_unreadable())
      ORDER BY s.slug LIMIT 1`, [sourceId, pages, target, factIds]);
  return narrow ? `conversation ${narrow.slug} has narrower readers (readable_by or a folder rule) than ${target}` : null;
}

/**
 * Canonical runtime precondition verifier shared by promote.ts (before page and before move) AND moves.ts:applyMoves
 * (inside the move transaction under row/page locks, covering both unmanaged transactions and managed coordinator requests).
 */
export async function verifyPromotePreconditions(
  engine: BrainEngine,
  sourceId: string,
  plan: Pick<PromotePlan, 'mode' | 'target' | 'target_private' | 'moves' | 'ineligible'>,
  opts: {
    receiptId: string;
    what: string;
    beforePage: boolean;
    checkMoveRevisions?: boolean;
    requireLiveTarget?: boolean;
    fileCfg?: GBrainConfig | null;
  },
): Promise<void> {
  const refuseNow = (reason: string, message: string, suggestion: string) =>
    opError('people_promote_refused', message, suggestion, { reason, docs: `${PEOPLE_DOCS}#promote` });
  if (opts.requireLiveTarget) {
    const snap = await engine.readPageSnapshot(plan.target, { sourceId });
    if (!snap || snap.page.deleted_at) {
      throw refuseNow('target_missing', `${plan.target} is no longer a live page.`, `Release this promote with gbrain people undo ${opts.receiptId}.`);
    }
    if ((String(snap.page.frontmatter?.visibility ?? '').toLowerCase() === 'private') !== plan.target_private) {
      throw opError('preview_changed', `${plan.target} changed its visibility since the preview, so nothing was moved onto it.`,
        `Release this promote with gbrain people undo ${opts.receiptId}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
    }
  }
  const moveIds = plan.moves.map(m => m.id);
  let checkItems: Array<Pick<CandidateFact, 'id' | 'page'> & { visibility?: CandidateFact['visibility'] }>;
  if (plan.mode === 'create' && !plan.target_private) {
    const worldBlock = await worldCreateEligibilityBlock(engine, sourceId, opts.fileCfg);
    if (worldBlock) throw refuseNow(worldBlock.reason, `Promote stopped before ${opts.what}: ${worldBlock.message}`, `Release this promote with gbrain people undo ${opts.receiptId}.`);
    const allIds = [...new Set([...moveIds, ...plan.ineligible.map(i => i.id)])];
    const liveAll = await readCandidateFacts(engine, sourceId, allIds);
    const pages = [...new Set([...plan.moves.map(m => m.page), ...liveAll.map(f => f.page)])];
    const ev = await worldPrivateEvidence(engine, sourceId, pages, allIds);
    if (ev.nonWorldFactIds.length) {
      throw refuseNow('world_requires_world_facts', `Promote stopped before ${opts.what}: selected fact(s) ${ev.nonWorldFactIds.join(', ')} are no longer world.`,
        `Release this promote with gbrain people undo ${opts.receiptId}.`);
    }
    if (ev.privatePages.size) {
      throw refuseNow('world_requires_world_facts', `Promote stopped before ${opts.what}: conversation page(s) ${[...ev.privatePages].sort().join(', ')} are now private, restricted, or owner-only.`,
        `Release this promote with gbrain people undo ${opts.receiptId}.`);
    }
    if (ev.missingPages.size) {
      throw refuseNow('world_requires_world_facts', `Promote stopped before ${opts.what}: conversation page(s) ${[...ev.missingPages].sort().join(', ')} are missing.`,
        `Release this promote with gbrain people undo ${opts.receiptId}.`);
    }
    if (ev.ownerOnlyFactIds.length) {
      throw refuseNow('world_requires_world_facts', `Promote stopped before ${opts.what}: selected fact(s) ${ev.ownerOnlyFactIds.join(', ')} carry owner-only lineage.`,
        `Release this promote with gbrain people undo ${opts.receiptId}.`);
    }
    if (ev.missingFactIds.length) {
      throw opError('preview_changed', `Selected fact row(s) ${ev.missingFactIds.join(', ')} no longer exist since the preview, so nothing was moved.`,
        `Release this promote with gbrain people undo ${opts.receiptId}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
    }
    if (ev.deletedPages.size) {
      throw opError('preview_changed', `Conversation page(s) ${[...ev.deletedPages].sort().join(', ')} were deleted since the preview, so nothing was moved.`,
        `Release this promote with gbrain people undo ${opts.receiptId}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
    }
    const liveById = new Map(liveAll.map(f => [f.id, f]));
    if (opts.checkMoveRevisions) {
      for (const m of plan.moves) {
        const cur = liveById.get(m.id);
        if (!cur || cur.revision !== m.revision) {
          throw opError('preview_changed', `Fact row ${m.id} changed since the preview of this promote, so nothing was ${opts.beforePage ? 'written' : 'moved'}.`,
            `Release this promote with gbrain people undo ${opts.receiptId}, then preview again.`, { docs: `${PEOPLE_DOCS}#promote` });
        }
      }
    }
    checkItems = plan.moves.map(m => liveById.get(m.id) ?? { id: m.id, page: m.page });
  } else {
    const liveMoveFacts = await readCandidateFacts(engine, sourceId, moveIds);
    const liveById = new Map(liveMoveFacts.map(f => [f.id, f]));
    // Never drop planned rows from soft-deleted conversations: pass every planned move id and page into readersWiden.
    checkItems = plan.moves.map(m => liveById.get(m.id) ?? { id: m.id, page: m.page });
  }
  const widen = await readersWiden(engine, sourceId, plan.target, plan.target_private, checkItems);
  if (widen) throw refuseNow('readers_widen', `Promote stopped before ${opts.what}: ${widen}.`, `Release this promote with gbrain people undo ${opts.receiptId}.`);
}

/** Whether a page at `slug` titled `title` with `aliases` would be found for `key` by name: its basename, title or an alias is the key. */
export function adoptsKey(key: string, slug: string, title: string, aliases: readonly string[]): boolean {
  const base = key.split('/').pop()!;
  return slug.split('/').pop() === base || slugify(title) === base || aliases.some(a => slugify(a) === base);
}

export async function planPromote(engine: BrainEngine, opts: PromoteOptions): Promise<PromotePlan> {
  const c = opts.found ?? await findCandidate(engine, opts.sourceId, opts.candidate);
  if (!c) {
    throw opError('people_candidate_not_found', `No live chat fact in source ${opts.sourceId} names candidate ${opts.candidate}, so nothing was planned.`,
      `List candidates with gbrain people candidates --source ${opts.sourceId}; a candidate id is 16 hex characters.`, { docs: `${PEOPLE_DOCS}#promote` });
  }
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation::text AS incarnation FROM sources WHERE id = $1', [opts.sourceId]);
  const { type, types } = await personType(engine, opts.sourceId);
  let blocked: PromotePlan['blocked'] = null;
  const block = (b: NonNullable<PromotePlan['blocked']>) => { blocked ??= b; };
  const mode: 'create' | 'into' = opts.into ? 'into' : 'create';
  let target = normalizeSlug((opts.into ?? opts.slug ?? (c.kind === 'full_name' ? `people/${c.key}` : '')).trim());
  let title = opts.name?.trim() || (c.kind === 'full_name' ? c.name : '');
  let targetRevision: string | null = null;
  let targetPrivate = mode === 'create' ? opts.visibility !== 'world' : true;
  let existingAliases: string[] = [];
  if (mode === 'into') {
    if (opts.visibility !== undefined) {
      block(refuse('visibility_with_into', '--into merges into an existing page and keeps its visibility; omit --visibility.',
        'Remove --visibility when using --into, or omit --into to create a new page.'));
    }
    const [page] = await engine.executeRaw<{ type: string; title: string | null; private: boolean; aliases: unknown }>(`SELECT p.type, p.title,
        COALESCE(lower(p.frontmatter->>'visibility') = 'private', false) AS private, p.frontmatter->'aliases' AS aliases
      FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL`, [opts.sourceId, target]);
    if (!page) block(refuse('target_missing', `${target} is not a live page in source ${opts.sourceId}.`, 'Pass --into with the slug of an existing person page, or omit it to create one.'));
    else {
      if (!types.includes(page.type)) block(refuse('target_not_person', `${target} is a ${page.type} page, not a person page.`, 'Pass --into with a person page.'));
      targetRevision = (await engine.readPageSnapshot(target, { sourceId: opts.sourceId }))?.revision ?? null;
      targetPrivate = page.private;
      title = page.title ?? target;
      existingAliases = Array.isArray(page.aliases) ? page.aliases.filter((a): a is string => typeof a === 'string') : [];
    }
  } else {
    if (!target || !title) block(refuse('needs_slug_and_name', `${c.name} is a ${c.kind === 'relationship' ? 'relationship' : 'first name'} only, so gbrain will not name a page from it.`,
      'Pass --slug people/<name> and --name "<Full Name>" for the person it is, or --into an existing page.'));
    else if (!target.includes('/') || target.startsWith('.') || target.includes('..')) block(refuse('needs_slug_and_name', `${target} is not a page slug under a folder.`, 'Pass --slug people/<name>.'));
    else if ((await engine.executeRaw(`SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND NOT (${UNDONE_TOMBSTONE_SQL})`, [opts.sourceId, target, c.candidate_id, targetPrivate])).length) {
      block(refuse('target_exists', `A page ${target} already exists in source ${opts.sourceId} (live or deleted).`, `Merge into it with --into ${target}, or pass another --slug.`));
    }
    if (!opts.slug && (c.duplicate.status === 'merge_suggestion' || c.duplicate.status === 'ambiguous')) {
      block(refuse('duplicate_unresolved', `${c.name} already matches ${c.duplicate.pages.join(', ')}.`, `Merge with --into ${c.duplicate.pages[0]}, or pass --slug to create a separate page on purpose.`));
    }
  }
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
      [opts.sourceId, normalizeAlias(alias), target, alias]);
    if (taken) block(refuse('alias_collision', `Alias "${alias}" already names ${taken.slug}.`, 'Drop that alias, or merge with --into it.'));
  }
  const ids = new Set(c.facts.map(f => f.id));
  const unknown = (opts.facts ?? []).filter(id => !ids.has(id));
  if (unknown.length) block(refuse('facts_not_in_candidate', `Fact row(s) ${unknown.join(', ')} are not live rows of this candidate.`, 'Pass ids from gbrain people candidates --json.'));
  const selected = opts.facts?.length ? new Set(opts.facts) : ids;
  if (mode === 'create' && !targetPrivate) {
    const selectedFacts = c.facts.filter(f => selected.has(f.id));
    const hasMovablePrivate = selectedFacts.some(f => f.visibility === 'private' && f.user_attributed && f.path !== 'holding');
    const worldBlock = await worldCreateEligibilityBlock(engine, opts.sourceId, opts.config, hasMovablePrivate);
    if (worldBlock) block(worldBlock);
    const nonWorld = selectedFacts.filter(f => f.visibility !== 'world').map(f => f.id);
    if (nonWorld.length) {
      block(refuse('world_requires_world_facts', `Promote with --visibility world requires every selected fact to already be world; fact(s) ${nonWorld.join(', ')} are not world.`,
        hasMovablePrivate ? 'Omit --visibility world to create a private page, or pass --facts naming only the world facts.'
          : 'Pass --facts naming only the world facts, or leave this candidate.'));
    } else if (selectedFacts.length) {
      const ev = await worldPrivateEvidence(
        engine,
        opts.sourceId,
        [...new Set(selectedFacts.map(f => f.page))],
        selectedFacts.map(f => f.id),
      );
      if (ev.privatePages.size) {
        block(refuse('world_requires_world_facts', `Promote with --visibility world requires non-private conversations; ${[...ev.privatePages].sort().join(', ')} are private, restricted, or owner-only.`,
          'Pass --facts excluding rows from private, restricted, or owner-only conversations, or leave this candidate.'));
      } else if (ev.missingPages.size) {
        block(refuse('world_requires_world_facts', `Promote with --visibility world requires live conversation pages to verify privacy; ${[...ev.missingPages].sort().join(', ')} are missing.`,
          'Pass --facts excluding rows whose conversation pages are missing, or leave this candidate.'));
      } else if (ev.ownerOnlyFactIds.length) {
        block(refuse('world_requires_world_facts', `Promote with --visibility world refuses facts with owner-only lineage; fact(s) ${ev.ownerOnlyFactIds.join(', ')} derive from an owner-only source.`,
          'Pass --facts excluding rows with owner-only lineage, or leave this candidate.'));
      }
    }
  }
  const moves: PlannedMove[] = [];
  const ineligible: PromotePlan['ineligible'] = [];
  for (const f of c.facts) {
    const reason: MoveIneligible | null = !selected.has(f.id) ? 'not_selected' : f.path === 'holding' ? 'holding_row' : !f.user_attributed ? 'not_user_attributed'
      : f.visibility === 'world' && targetPrivate ? 'world_to_private'
      : mode === 'create' && !targetPrivate && f.visibility !== 'world' ? 'private_to_world' : null;
    if (reason) { if (reason !== 'not_selected') ineligible.push({ id: f.id, reason }); continue; }
    moves.push({ id: f.id, path: f.path, page: f.page, revision: f.revision, from_entity: f.entity_slug, from_context: null, to_context: '' });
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
    const worldHint = mode === 'create' && targetPrivate && ineligible.some(i => i.reason === 'world_to_private')
      ? ' On a personal brain where every selected fact is already world, pass --visibility world to create a world page.' : '';
    block(refuse('no_movable_rows', `None of the selected rows of ${c.name} can move to ${target || 'a page'}${ineligible.length ? ` (${[...new Set(ineligible.map(i => i.reason))].join(', ')})` : ''}, so no page is written.`,
      `World facts never move to a private page, and rows the assistant said or a holding page holds stay where they are.${worldHint}`));
  }
  if (target && moves.length) {
    const widen = await readersWiden(engine, opts.sourceId, target, targetPrivate, c.facts.filter(f => moves.some(m => m.id === f.id)));
    if (widen) block(refuse('readers_widen', `Promote refused: ${widen}.`, 'Leave this candidate, or merge into a page with the same or narrower readers.'));
  }
  const [labelRow] = await engine.executeRaw<{ label: string; suggested_aliases: unknown }>(`SELECT label, suggested_aliases FROM people_candidate_labels
    WHERE source_id = $1 AND candidate_id = $2 AND evidence_hash = $3`, [opts.sourceId, c.candidate_id, c.evidence_hash]);
  const suggested = Array.isArray(labelRow?.suggested_aliases) ? (labelRow!.suggested_aliases as unknown[]).filter((a): a is string => typeof a === 'string') : [];
  const base = { source_id: opts.sourceId, source_incarnation: source?.incarnation ?? '', candidate_id: c.candidate_id, key: c.key, kind: c.kind, held: c.held,
    mode, target, target_revision: targetRevision, target_private: targetPrivate, title, type, aliases, moves, ineligible };
  const digest = planDigest(base);
  return { ...base, digest, receipt_id: digest, suggested_aliases: suggested.filter(s => !aliases.includes(s)), label: labelRow?.label ?? null, conversations: c.conversations, duplicate: c.duplicate, blocked };
}
