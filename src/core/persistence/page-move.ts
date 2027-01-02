/**
 * Moves a page to another source of the same brain (#295631, `gbrain pages move`): its file goes from the one repository to
 * the other, and its row, with the same page id, from the one source to the other, so links, tags, timeline, versions, takes,
 * chunks, vectors and facts stay with it and nothing is read, embedded or paid for again. The same command the other way
 * round undoes it.
 *
 * Two managed writes do it, both published by the coordinator like any page write:
 *
 *   1. PAGE_MOVE_INTENT in the target source writes the file there and, in the same transaction, puts the page and its rows
 *      into that source (page-move-rows.ts) and accepts the second write.
 *   2. PAGE_MOVE_CLEANUP_INTENT in the old source removes the old file, bound to the bytes the plan saw. A file someone
 *      changed in between stays where it is.
 *
 * So there is no moment without the page and no moment without its file, and a crash between the two leaves an accepted
 * request that the owner of the old source finishes; its sync leaves the path alone until then.
 *
 * The page's text never opens by moving: pages that are private only through it are marked private first (origin-carry.ts),
 * and a page that leaves someone's private source, or gets readers it didn't have (readersGained), gets a mark of its own
 * unless the caller opens it on purpose.
 * The old repository's history keeps the text: nothing here rewrites commits.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { privateSourceOwner } from '../access/private-source.ts';
import { readersGained } from '../grants/shared-exposure.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { withBeliefBatch } from '../belief/ledger.ts';
import { refreshRelationships, type RelationshipKey } from '../link-relationships.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { opError, type OperationError } from '../ops/contract.ts';
import { trustedCliRequired } from '../ops/op-fix.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { sealPageTextProjection } from '../page-state/text-seal.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { carryPrivate, markPagePrivate } from '../repair/origin-carry.ts';
import { withoutCallerAccess } from '../search/private-visibility.ts';
import { declaredSlugsSql, slugLineageSql } from '../search/declared-origins.ts';
import { isNeverFiledDerivedPage } from '../storage-config.ts';
import { pageOriginalsReadable } from '../secret-store/store.ts';
import { resolveSlugForPath } from '../sync.ts';
import { scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import { publicationAttribution } from './attribution.ts';
import { isConnectorSourceKind } from './connector-identity.ts';
import { withCoordinatedWrite, withTrustKeep } from './context.ts';
import type { PreparedMutation } from './coordinator.ts';
import { digest, sha256 } from './digest.ts';
import { liveFileDrift } from './drift-conflicts.ts';
import { ignoredTarget, privacyClassOf } from './git-declared.ts';
import { admitWriteInTransaction, getWriteRequest } from './journal.ts';
import { sourceMirrorReadOnly } from './mirror-read-only.ts';
import { TERMINAL_STATES, type WriteAuthority, type WriteRequest } from './model.ts';
import { bindOrigin } from './origin-guard.ts';
import { getWorktreeBinding, type WorktreeBinding } from './ownership.ts';
import { moveCounts, nearFacts, rehomeRows, sharedSecret, targetLeftovers, type MoveCounts, type MoveKeys } from './page-move-rows.ts';
import { prepareFileTarget } from './page-prepare.ts';
import { headBlob } from './pending-import.ts';
import { isSourceDbOnlySlug } from './source-storage.ts';
import { awaitExistingMaintenanceRequest, maintenancePreflight, submitDatabaseMaintenanceIntent, submitMaintenanceIntent, type MaintenanceAuthority } from './prepared-maintenance.ts';
import { SYNC_IMPORT_PROVENANCE_OP } from './sync-holds.ts';

export const PAGE_MOVE_INTENT = 'managed_maintenance_page_move';
export const PAGE_MOVE_CLEANUP_INTENT = 'managed_maintenance_page_move_cleanup';
export const PAGE_MOVE_LIMIT = 200;

interface MoveSource { id: string; incarnation: string; config: Record<string, unknown>; kind: string | null; binding: WorktreeBinding | null; root: string | null }
/** The page's file in its old source: `path` below the source's folder, its bytes at plan time. */
interface OldFile { path: string; hash: string }
export type MarkReason = 'leaves_private_source' | 'more_readers' | 'origin_stays';

export interface MovePlanPage {
  slug: string;
  page_id: number;
  revision: string;
  /** The page's text and fields without its private mark, which an earlier page of the same run may set. */
  text: string;
  /** Null: the page has no file there (a private page of a strict source, or a note GBrain keeps in the database). */
  old_file: OldFile | null;
  /** Null: the page stays without a file. */
  new_path: string | null;
  /** The page is made from this one, which is why it moves along. */
  made_from: string | null;
  /** Pages of this run it is made from. */
  origins: string[];
  /** A life event GBrain wrote. Without its origin beside it nobody but the owner reads it, so it moves before them; anything else moves after. */
  life_event: boolean;
  private: boolean;
  marks_private: MarkReason | null;
  counts: MoveCounts;
}
export interface MoveBlock { slug: string; code: string; why: string; fix: string }
export interface MovePlan {
  from: string; to: string; open: boolean;
  /** Who reads `to` and not `from` (readersGained), when somebody does. */
  new_readers: string | null;
  pages: MovePlanPage[];
  blocked: MoveBlock[];
  /** Pages of an earlier run that already are in the target. */
  already_moved: string[];
  /** Moves an earlier run started and didn't finish, killed halfway or still waiting for the writer. The same request is finished, never a second one made. */
  unfinished: Array<{ slug: string; request_id: string; private: boolean }>;
  /** Files of pages already moved that an earlier run could not remove, unchanged since. */
  old_files: Array<{ slug: string } & OldFile>;
  hash: string;
}
export interface MoveOutcome { slug: string; status: 'moved' | 'moved_old_file_kept' | 'moved_old_file_pending' | 'pending' | 'failed'; request_id: string | null; new_path: string | null; git_state: string | null; code?: string; why?: string }

const block = (slug: string, code: string, why: string, fix: string): MoveBlock => ({ slug, code, why, fix });
const rel = (root: string, path: string) => relative(root, path).split(sep).join('/');

async function readSource(engine: BrainEngine, id: string): Promise<MoveSource> {
  const [row] = await engine.executeRaw<{ incarnation: string; archived: boolean; config: Record<string, unknown> | null }>(
    'SELECT incarnation::text AS incarnation, archived, config FROM sources WHERE id=$1', [id]);
  if (!row || row.archived) throw opError('invalid_params', `No active source ${id}.`, 'gbrain sources list prints the registered sources. Nothing was moved.');
  const binding = await getWorktreeBinding(engine, id);
  return { id, incarnation: row.incarnation, config: row.config ?? {}, kind: typeof row.config?.kind === 'string' ? row.config.kind : null, binding,
    root: binding?.local_path ? join(binding.local_path, binding.relative_path) : null };
}

function assertMovable(source: MoveSource, side: 'from' | 'to'): void {
  if (isConnectorSourceKind(source.kind)) throw opError('invalid_params', `Source ${source.id} is filled by a connector, so its pages can't ${side === 'from' ? 'leave' : 'be joined by others'}.`,
    'A connector writes its pages again on its next run. Point the connector at the other source instead. Nothing was moved.');
  if (isOwnerOnlySourceConfig(source.config)) throw opError('invalid_params', `Everything in source ${source.id} is for the brain's owner alone (owner_only), so its pages don't move.`,
    'Save what others may read as a page of the other source. Nothing was moved.');
  if (!source.root || !source.binding) throw opError('owner_unavailable', `Source ${source.id} has no claimed checkout, so its files can't be moved.`,
    `Claim it on the host that has the checkout: gbrain sources writer claim ${source.id} --path <folder>. Nothing was moved.`);
}

/** The slugs that still name each of these pages of `from`: its own, and the ones it was renamed from that no page of `from` holds now. */
const NAMES_SQL = `SELECT named.slug AS page, named.slug AS name FROM unnest($3::text[]) AS named(slug)
  UNION SELECT a.canonical_slug, a.alias_slug FROM slug_aliases a WHERE a.source_id IN ($1, $2) AND a.canonical_slug = ANY($3::text[]) AND a.notes='rename'
    AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=$1 AND p.slug=a.alias_slug)`;

async function namesOf(engine: BrainEngine, from: string, to: string, slugs: readonly string[]): Promise<Array<{ page: string; name: string }>> {
  return engine.executeRaw<{ page: string; name: string }>(NAMES_SQL, [from, to, slugs]);
}

/** `p` declares no other origin than the names in $2: every entry, read by itself, is one of them, by slug or by link. */
const ONLY_FROM_SQL = `NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE jsonb_typeof(p.frontmatter->'derived_from') WHEN 'array' THEN p.frontmatter->'derived_from' ELSE jsonb_build_array(p.frontmatter->'derived_from') END) AS named(entry)
  CROSS JOIN LATERAL (SELECT p.source_id, p.slug, jsonb_build_object('derived_from', jsonb_build_array(named.entry)) AS frontmatter OFFSET 0) alone WHERE NOT (${declaredSlugsSql('alone')} && $2::text[]))`;
const DERIVED_SQL = `SELECT p.slug FROM pages p WHERE p.source_id=$1 AND p.deleted_at IS NULL AND p.slug<>ALL($2::text[]) AND (
  (p.type='atom' AND p.frontmatter->>'source_slug'=ANY($2::text[]) AND (p.frontmatter->'derived_from' IS NULL OR ${ONLY_FROM_SQL}))
  OR (p.type='event' AND p.frontmatter->>'captured_via' LIKE 'life-chronicle:%' AND (p.frontmatter->'event'->>'depth'=ANY($2::text[])
    OR (p.frontmatter->'derived_from'<>'[]'::jsonb AND ${ONLY_FROM_SQL})))) ORDER BY p.slug`;

/** Atoms and life events GBrain made from this page alone; they follow it. */
async function madeOnlyFrom(engine: BrainEngine, from: string, to: string, slug: string): Promise<string[]> {
  const names = (await namesOf(engine, from, to, [slug])).map(row => row.name);
  return (await engine.executeRaw<{ slug: string }>(DERIVED_SQL, [from, names])).map(row => row.slug);
}

const keysOf = (from: MoveSource, to: MoveSource, page: { slug: string; page_id: number }, opens: boolean): Omit<MoveKeys, 'near'> =>
  ({ opens, from: from.id, to: to.id, from_incarnation: from.incarnation, to_incarnation: to.incarnation, slug: page.slug, page_id: page.page_id });

/** Does a page go out of somebody's private source into one that isn't theirs? */
const leavesPrivate = (from: Pick<MoveSource, 'config'>, to: Pick<MoveSource, 'config'>): boolean =>
  privateSourceOwner(from.config) !== null && privateSourceOwner(from.config) !== privateSourceOwner(to.config);

/** Can more people read a page of `from` once it is in `to`? Read again in the transaction: a source can be opened, and a connection made, after the plan. */
async function widens(tx: BrainEngine, from: string, to: string): Promise<boolean> {
  const rows = await tx.executeRaw<{ id: string; config: unknown }>('SELECT id, config FROM sources WHERE id IN ($1, $2)', [from, to]);
  const [old, next] = [from, to].map(id => ({ id, config: parseSourceConfig(rows.find(row => row.id === id)?.config) })) as [Pick<MoveSource, 'id' | 'config'>, Pick<MoveSource, 'id' | 'config'>];
  return leavesPrivate(old, next) || await readersGained(tx, old, next) !== null;
}

const textOf = ({ page, tags }: PageSnapshot): string => {
  const { visibility: _, ...frontmatter } = page.frontmatter ?? {};
  return digest(['page-move-text-v1', page.title, page.type, page.compiled_truth, page.timeline ?? '', frontmatter, [...tags].sort()]);
};

/** Where the page's file goes: the same place it has now when that names the same page there, else its slug. */
function targetPath(slug: string, old: OldFile | null): string {
  return old && resolveSlugForPath(old.path) === slug ? old.path : `${slug}.md`;
}

/** Is page `p` limited to some readers: by its own label, by the label of a page it was made from, or by a rule of its source, also one still being applied? */
const RULED_SQL = `(p.frontmatter ? 'readable_by' OR gbrain_access_origin_restricted(p.id::int, p.source_id, p.type, ${slugLineageSql('p')}) OR p.folder_rule_ids IS NOT NULL OR gbrain_access_folder_rules(p.source_id, p.slug) IS NOT NULL OR gbrain_access_pending_covers(p.source_id, p.slug))`;

/** The pages this one says it was made from; `declared` are those of its `derived_from`. */
function originsOf(frontmatter: Record<string, unknown> | null | undefined, declared: readonly string[]): string[] {
  const { source_slug: atom, event } = frontmatter ?? {};
  return [...new Set([...declared, atom, (event as { depth?: unknown } | null | undefined)?.depth])].filter((slug): slug is string => typeof slug === 'string');
}

/** `pages` with each life event before the pages it is made from, and everything else after them. */
function inMoveOrder(pages: readonly MovePlanPage[]): MovePlanPage[] {
  const ordered = new Set<MovePlanPage>(), seen = new Set<MovePlanPage>();
  const add = (page: MovePlanPage) => {
    if (seen.has(page)) return;
    seen.add(page);
    for (const other of pages) if (other.life_event ? other.origins.includes(page.slug) : !page.life_event && page.origins.includes(other.slug)) add(other);
    ordered.add(page);
  };
  pages.forEach(add);
  return [...ordered];
}

/** The moves of these pages between the two sources that were accepted and have no result yet. */
async function unfinishedMoves(engine: BrainEngine, from: string, to: string, slugs: readonly string[]): Promise<Map<string, WriteRequest>> {
  const rows = await engine.executeRaw<WriteRequest>(`SELECT * FROM persistence_requests WHERE state <> ALL($5::text[]) AND source_id=$1 AND slug=ANY($2::text[]) AND intent->>'kind'=$3 AND intent->'from'->>'source_id'=$4 ORDER BY sequence`,
    [to, [...slugs], PAGE_MOVE_INTENT, from, [...TERMINAL_STATES]]);
  return new Map(rows.map(row => [row.slug, row]));
}

async function planPage(engine: BrainEngine, from: MoveSource, to: MoveSource, slug: string, madeFrom: string | null, { open, new_readers }: Pick<MovePlan, 'open' | 'new_readers'>): Promise<MovePlanPage | MoveBlock | 'already_moved'> {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: from.id });
  const there = await engine.readPageSnapshot(slug, { sourceId: to.id, includeDeleted: true });
  if (!snapshot) {
    if (there && !there.page.deleted_at) return 'already_moved';
    return block(slug, 'page_not_found', `There is no page ${slug} in ${from.id}.`, `gbrain find ${slug}`);
  }
  if (there) return block(slug, 'slug_taken', there.page.deleted_at ? `${to.id} still holds a deleted page with this name.` : `${to.id} already has a page with this name.`,
    there.page.deleted_at ? `Restore it (gbrain restore ${slug} --source ${to.id}) or wait until it is gone for good, 72 hours after it was deleted.` : 'Bring the two texts together in one page and delete the other, then try again.');
  const page = snapshot.page, pageId = Number(page.id);
  if (isSegmentedPage(page)) return block(slug, 'page_too_large', 'The page is stored in pieces because it is over 1 MiB; such a page can\'t move yet.', 'Leave it where it is, or split it.');
  const [state] = await engine.executeRaw<{ rules: boolean; declared: string[]; purged: boolean; git: boolean; content_hash: string | null }>(`SELECT ${RULED_SQL} AS rules, ${declaredSlugsSql('p')} AS declared,
    EXISTS (SELECT 1 FROM page_purges x WHERE x.source_id=$2 AND x.content_hash=p.content_hash) AS purged,
    EXISTS (SELECT 1 FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE r.source_id=p.source_id AND r.slug=p.slug AND e.kind='git' AND e.state IN ('queued','running')) AS git
    FROM pages p WHERE p.id=$1`, [pageId, to.id]);
  if (state!.rules) return block(slug, 'access_rule', `Only some readers may read this page, or the page it was made from, and that limit doesn't move with it.`, `Take the limit off first: readable_by in the page, or a rule (gbrain access rule list --source ${from.id}).`);
  if (state!.purged) return block(slug, 'purged_content', `This text was erased from ${to.id} for good, so it can't be saved there again.`, `gbrain pages unpurge ${slug} --source ${to.id}`);
  if (state!.git) return block(slug, 'git_pending', 'The page\'s last change is still being committed.', 'Try again in a minute.');
  const leaving = leavesPrivate(from, to), wider = leaving || new_readers !== null;
  const planned = keysOf(from, to, { slug, page_id: pageId }, open && wider), keys = { ...planned, near: await nearFacts(engine, planned) };
  const leftovers = await targetLeftovers(engine, keys);
  if (leftovers.length) return block(slug, 'target_leftovers', `${to.id} still holds ${leftovers.join(' and ')} under this name, from a page that is gone.`, `Rename the page before moving it, or clear them: gbrain doctor --json`);
  if (await sharedSecret(engine, keys)) return block(slug, 'shared_secret', 'The page holds a hidden key that another page or commit holds too.', 'Take the key out of the page first.');
  if (!await pageOriginalsReadable(engine, pageId)) return block(slug, 'secret_store_key_missing', 'The page holds a hidden key, and the store key that hid it is not on this host, so it can\'t be taken along.', 'Import that store key first: gbrain secrets key status lists the ones this host has.');

  const drift = await liveFileDrift(engine, from.id, slug, snapshot);
  if (drift.still_present === true) return block(slug, 'file_differs', 'The page\'s file was changed by hand and the change isn\'t imported yet.', `gbrain sync --source ${from.id}`);
  if (drift.still_present === null) return block(slug, drift.reason, 'The page\'s file can\'t be read, or it is missing.', `gbrain pages status ${slug} --source ${from.id}`);
  const old: OldFile | null = drift.path && drift.file_hash ? { path: drift.path, hash: drift.file_hash } : null;
  if (old && await headBlob(from.root!, join(from.root!, old.path)) === null && await ignoredTarget(from.root!, join(from.root!, old.path)) === false && from.binding!.canonical_git === true) {
    return block(slug, 'file_uncommitted', 'The page\'s file isn\'t committed yet.', `Commit it in ${from.root}, then try again.`);
  }
  const markedPrivate = await withoutCallerAccess(() => privacyClassOf(engine, from.id, { id: pageId, slug, type: page.type, frontmatter: page.frontmatter }));
  const willBePrivate = markedPrivate !== null || (wider && !open);
  // A strict source that is nobody's private source keeps a private page in the database only, so the page has no file there.
  const withheld = willBePrivate && to.binding!.canonical_git === true && privateSourceOwner(to.config) === null;
  const newPath = !withheld && !isSourceDbOnlySlug(to.root!, slug, 'refuse') && (old !== null || !isNeverFiledDerivedPage(slug, page)) ? targetPath(slug, old) : null;
  if (newPath) {
    if (existsSync(join(to.root!, newPath))) return block(slug, 'file_exists', `${to.id} already has a file ${newPath}.`, `Import it (gbrain sync --source ${to.id}) or remove it, then try again.`);
    if (await ignoredTarget(to.root!, join(to.root!, newPath))) return block(slug, 'git_ignored', `The .gitignore of ${to.id} leaves ${newPath} out, so it would never be committed.`, 'Change that .gitignore, then try again.');
  }
  return { slug, page_id: pageId, revision: snapshot.revision, text: textOf(snapshot), old_file: old, new_path: newPath, made_from: madeFrom, origins: originsOf(page.frontmatter, state!.declared), private: willBePrivate,
    life_event: page.type === 'event' && String(page.frontmatter?.captured_via ?? '').startsWith('life-chronicle:'),
    // Private only through the page it was made from, which the target doesn't have.
    marks_private: markedPrivate === 'lineage_private' ? 'origin_stays' : wider && !open && markedPrivate !== 'private' ? leaving ? 'leaves_private_source' : 'more_readers' : null, counts: await moveCounts(engine, keys) };
}

/** What a move would do, page by page. Read-only. */
export async function planPageMove(engine: BrainEngine, input: { from: string; to: string; slugs: readonly string[]; open?: boolean }): Promise<MovePlan> {
  if (input.from === input.to) throw opError('invalid_params', 'The page already is in that source.', 'Name two different sources with --from and --to.');
  const slugs = [...new Set(input.slugs)];
  if (!slugs.length || slugs.length > PAGE_MOVE_LIMIT) throw opError('invalid_params', `Name 1 to ${PAGE_MOVE_LIMIT} pages.`, 'Move more pages in several runs. Nothing was moved.');
  const [from, to] = [await readSource(engine, input.from), await readSource(engine, input.to)];
  if (!await maintenancePreflight(engine, from.id)) throw opError('writer_not_initialized', 'Moving a page needs GBrain\'s managed writes, and this brain has them off.',
    'gbrain sources writer activate --dry-run shows what turning them on does. Nothing was moved.');
  assertMovable(from, 'from'); assertMovable(to, 'to');
  for (const source of [from, to]) if (await sourceMirrorReadOnly(engine, source.id)) throw opError('invalid_params', `Source ${source.id} is a read-only copy of another repository.`, 'GBrain writes and removes no files there. Nothing was moved.');
  const plan: Omit<MovePlan, 'hash'> = { from: from.id, to: to.id, open: input.open === true, new_readers: leavesPrivate(from, to) ? null : await readersGained(engine, from, to), pages: [], blocked: [], already_moved: [], unfinished: [], old_files: [] };
  const unfinished = await unfinishedMoves(engine, from.id, to.id, slugs), opposite = await unfinishedMoves(engine, to.id, from.id, slugs);
  const add = async (slug: string, madeFrom: string | null) => {
    if (opposite.has(slug)) {
      plan.blocked.push(block(slug, 'move_unfinished', `An earlier move of this page the other way, from ${to.id} to ${from.id}, isn't finished.`, `Finish it first: gbrain pages move ${slug} --from ${to.id} --to ${from.id}`));
      return false;
    }
    const started = unfinished.get(slug);
    if (started) {
      const page = (await engine.readPageSnapshot(slug, { sourceId: from.id }))?.page;
      const marked = page ? await withoutCallerAccess(() => privacyClassOf(engine, from.id, { id: Number(page.id), slug, type: page.type, frontmatter: page.frontmatter })) !== null : true;
      plan.unfinished.push({ slug, request_id: started.request_id, private: marked });
      return false;
    }
    const entry = await planPage(engine, from, to, slug, madeFrom, plan);
    if (entry === 'already_moved') { plan.already_moved.push(slug); plan.old_files.push(...await leftFile(engine, from, to, slug)); }
    else if ('code' in entry) plan.blocked.push(entry);
    else plan.pages.push(entry);
    return typeof entry === 'object' && !('code' in entry);
  };
  for (const slug of slugs) {
    // A run that stopped after the page left what was made from it behind, so those are looked for again.
    // One whose move is unfinished gets them on the next run: they follow a page that has arrived.
    if (!await add(slug, null) && !plan.already_moved.includes(slug)) continue;
    const children = (await madeOnlyFrom(engine, from.id, to.id, slug)).filter(child => !slugs.includes(child));
    for (const [child, row] of await unfinishedMoves(engine, from.id, to.id, children)) unfinished.set(child, row);
    for (const [child, row] of await unfinishedMoves(engine, to.id, from.id, children)) opposite.set(child, row);
    for (const child of children) await add(child, slug);
  }
  const pageNamed = new Map((await namesOf(engine, from.id, to.id, plan.pages.map(page => page.slug))).map(row => [row.name, row.page]));
  for (const page of plan.pages) page.origins = [...new Set(page.origins.flatMap(name => pageNamed.get(name) ?? []))].filter(slug => slug !== page.slug);
  return { ...plan, hash: digest(['page-move-v1', from.incarnation, to.incarnation, plan]) };
}

interface MoveIntent extends Record<string, unknown> {
  kind: typeof PAGE_MOVE_INTENT; expected_revision: null; path: string | null; opens: boolean;
  from: { source_id: string; incarnation: string; page_id: number; revision: string; file: OldFile | null };
  cleanup: { request_id: string; authority: WriteAuthority; worktree_id: string; topology_generation: string } | null;
}

/** Moves the planned pages one after the other. A page that fails leaves the others alone. */
export async function applyPageMove(engine: BrainEngine, plan: MovePlan, onPage: (slug: string) => void = () => {}): Promise<MoveOutcome[]> {
  const [from, to] = [await readSource(engine, plan.from), await readSource(engine, plan.to)];
  const outcomes: MoveOutcome[] = [];
  const failed = (page: MovePlanPage, error: unknown, requestId: string | null = null): MoveOutcome => ({ slug: page.slug, status: 'failed', request_id: requestId, new_path: null, git_state: null,
    code: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : 'error', why: error instanceof Error ? error.message : String(error) });
  const started = await unfinishedMoves(engine, plan.from, plan.to, plan.unfinished.map(move => move.slug));
  for (const { slug, request_id } of plan.unfinished) {
    const outcome = { slug, status: 'moved' as const, request_id, new_path: null, git_state: null };
    try {
      const row = started.get(slug) ?? null, intent = row?.intent as unknown as MoveIntent | undefined;
      if (!row || !intent || row.request_id !== request_id) throw opError('changed_since_preview', `The unfinished move of ${slug} got its result since the preview.`, 'Look at a new preview.');
      const target = await maintenancePreflight(engine, plan.to, undefined, { requireOwner: row.worktree_id !== null });
      const source = await maintenancePreflight(engine, plan.from, undefined, { requireOwner: intent.cleanup !== null });
      if (!target || !source) throw opError('owner_unavailable', 'One of the two sources has no writer on this host.', `gbrain sources writer status --source ${plan.from} --json`);
      const receipt = await ifSettled(awaitExistingMaintenanceRequest(engine, target, row));
      outcomes.push(receipt?.state === 'committed' ? await settleCleanup(engine, source, intent, { ...outcome, new_path: intent.path, git_state: ((receipt.persistence as { git_state?: string } | undefined)?.git_state) ?? null }) : { ...outcome, status: 'pending' });
    } catch (error) {
      outcomes.push({ ...outcome, status: 'failed', code: (error as OperationError).code ?? 'error', why: error instanceof Error ? error.message : String(error) });
    }
    onPage(slug);
  }
  for (const file of plan.old_files) {
    const requestId = randomUUID(), done = { slug: file.slug, request_id: requestId, new_path: file.path, git_state: null };
    try {
      const source = await maintenancePreflight(engine, plan.from, undefined, { requireOwner: true });
      const receipt = source && await ifSettled(submitMaintenanceIntent(engine, source, file.slug, cleanupIntent(file, plan.to), requestId));
      outcomes.push({ ...done, status: receipt?.state === 'committed' ? 'moved' : 'moved_old_file_pending' });
    } catch (error) { outcomes.push({ ...done, status: 'moved_old_file_kept', code: (error as OperationError).code, why: (error as Error).message }); }
    onPage(file.slug);
  }
  const batch = `page-move:${plan.hash.slice(0, 16)}`;
  const lost = new Set<string>();
  for (const page of inMoveOrder(plan.pages)) {
    const requestId = randomUUID();
    try {
      const behind = plan.pages.find(other => lost.has(other.slug) && (other.life_event ? other.origins.includes(page.slug) : page.origins.includes(other.slug)));
      if (behind) throw opError('source_changed', `${behind.slug}, ${behind.life_event ? 'a life event made from it' : 'which it was made from'}, hasn't moved.`, 'The two stay together. Look at a new preview and apply that one.');
      const held = (await carryPrivate(engine, [{ id: page.page_id, source_id: plan.from, slug: page.slug }], batch)).get(page.page_id);
      if (held) throw opError('visibility_not_applied', `${held.slug ?? 'A page made from it'} is private only through this page and couldn't be marked private: ${held.reason}`, 'Mark that page private yourself, then try again.');
      if (page.marks_private) await currentPin(engine, plan.from, page);
      if (page.marks_private) await markPagePrivate(engine, { id: page.page_id, source_id: plan.from, slug: page.slug }, batch);
      const now = await currentPin(engine, plan.from, page);
      // A strict source declares why a page has no file there, and only a write bound to its checkout does that.
      const bound = page.new_path !== null || to.binding?.canonical_git === true;
      const target = await maintenancePreflight(engine, plan.to, undefined, { requireOwner: bound });
      const source = await maintenancePreflight(engine, plan.from, undefined, { requireOwner: now.file !== null });
      if (!target || !source || (now.file && !source.binding)) throw opError('owner_unavailable', 'One of the two sources has no writer on this host.', `gbrain sources writer status --source ${plan.from} --json`);
      const intent: MoveIntent = { kind: PAGE_MOVE_INTENT, expected_revision: null, path: page.new_path,
        from: { source_id: plan.from, incarnation: from.incarnation, page_id: page.page_id, revision: now.revision, file: now.file }, opens: plan.open && (leavesPrivate(from, to) || plan.new_readers !== null),
        cleanup: now.file ? { request_id: randomUUID(), authority: source.writer, worktree_id: source.binding!.worktree_id, topology_generation: String(source.binding!.topology_generation) } : null };
      const receipt = await ifSettled(bound ? submitMaintenanceIntent(engine, target, page.slug, intent, requestId) : submitDatabaseMaintenanceIntent(engine, target, page.slug, intent, requestId));
      if (receipt?.state !== 'committed') { lost.add(page.slug); outcomes.push({ slug: page.slug, status: 'pending', request_id: requestId, new_path: page.new_path, git_state: null }); continue; }
      outcomes.push(await settleCleanup(engine, source, intent, { slug: page.slug, status: 'moved', request_id: requestId, new_path: page.new_path,
        git_state: ((receipt.persistence as { git_state?: string } | undefined)?.git_state) ?? null }));
    } catch (error) {
      lost.add(page.slug);
      outcomes.push(failed(page, error, requestId));
    } finally { onPage(page.slug); }
  }
  return outcomes;
}

/** The page's revision and file now: marking it private just before changed both, anything else is somebody's edit. */
async function currentPin(engine: BrainEngine, sourceId: string, page: MovePlanPage): Promise<{ revision: string; file: OldFile | null }> {
  const snapshot = await engine.readPageSnapshot(page.slug, { sourceId });
  const changed = () => opError('changed_since_preview', `${page.slug} changed since the preview.`, 'Look at a new preview and apply that one. The page was not moved.');
  if (!snapshot || Number(snapshot.page.id) !== page.page_id || (page.marks_private ? textOf(snapshot) !== page.text : snapshot.revision !== page.revision)) throw changed();
  const drift = await liveFileDrift(engine, sourceId, page.slug, snapshot);
  if (drift.still_present !== false) throw changed();
  return { revision: snapshot.revision, file: drift.path && drift.file_hash ? { path: drift.path, hash: drift.file_hash } : null };
}

export const cleanupIntent = (file: OldFile, movedTo: string) =>
  ({ kind: PAGE_MOVE_CLEANUP_INTENT, expected_revision: null, path: file.path, target: { path: file.path, hash: file.hash, moved_to: movedTo } });

/** The file a moved page left in its old source because its removal failed: at the same path and still byte for byte the page's. */
async function leftFile(engine: BrainEngine, from: MoveSource, to: MoveSource, slug: string): Promise<Array<{ slug: string } & OldFile>> {
  const page = (await engine.readPageSnapshot(slug, { sourceId: to.id }))?.page;
  if (!page?.source_path) return [];
  const [old, now] = [join(from.root!, page.source_path), join(to.root!, page.source_path)];
  if (!existsSync(old) || !existsSync(now)) return [];
  const hash = sha256(readFileSync(old));
  return hash === sha256(readFileSync(now)) ? [{ slug, path: page.source_path, hash }] : [];
}

/** The receipt, or null while the accepted write is still waiting for its writer. */
async function ifSettled<T>(write: Promise<T>): Promise<T | null> {
  try { return await write; } catch (error) {
    if ((error as { code?: unknown })?.code === 'write_pending') return null;
    throw error;
  }
}

async function settleCleanup(engine: BrainEngine, source: MaintenanceAuthority, intent: MoveIntent, moved: MoveOutcome): Promise<MoveOutcome> {
  if (!intent.cleanup) return moved;
  try {
    const row = await getWriteRequest(engine, source.writer.principal, intent.cleanup.request_id);
    const receipt = row ? await ifSettled(awaitExistingMaintenanceRequest(engine, source, row)) : null;
    return receipt?.state === 'committed' ? moved : { ...moved, status: 'moved_old_file_pending' };
  } catch (error) {
    return { ...moved, status: 'moved_old_file_kept', code: (error as OperationError).code, why: (error as Error).message };
  }
}

const changedSince = (row: WriteRequest, why: string) => opError('source_changed', `The page changed while it was being moved: ${why}.`,
  `Nothing of ${row.slug} was moved. Look at a new preview: gbrain pages move ${row.slug} --from ${(row.intent?.from as { source_id?: string } | undefined)?.source_id ?? '<source>'} --to ${row.source_id}`);

async function readMoving(engine: BrainEngine, row: WriteRequest, intent: MoveIntent): Promise<PageSnapshot> {
  const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: intent.from.source_id });
  if (!snapshot || Number(snapshot.page.id) !== intent.from.page_id) throw changedSince(row, 'it was deleted, renamed or replaced');
  if (snapshot.revision !== intent.from.revision) throw changedSince(row, 'its text or its labels are different now');
  return snapshot;
}

async function touchedLinks(tx: BrainEngine, pageId: number): Promise<RelationshipKey[]> {
  return tx.executeRaw<RelationshipKey>(`SELECT from_page_id, to_page_id, link_type FROM links WHERE from_page_id=$1 OR to_page_id=$1 OR origin_page_id=$1
    UNION SELECT from_page_id, to_page_id, link_type FROM link_transitions WHERE from_page_id=$1 OR to_page_id=$1 OR origin_page_id=$1`, [pageId]);
}

/** The preparer of PAGE_MOVE_INTENT: the write in the target source. */
export async function preparePageMove(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  if (row.authority.remote) throw trustedCliRequired('A page moves between sources only from the command line on the brain host.');
  const intent = row.intent as unknown as MoveIntent;
  const { from } = intent;
  if (!from || typeof from.source_id !== 'string' || typeof from.revision !== 'string' || !Number.isSafeInteger(from.page_id) || (intent.cleanup === null) !== (from.file === null)) {
    throw opError('invalid_params', 'The request does not name the page it moves.', `Request ${row.request_id} changed nothing. Run gbrain pages move again.`);
  }
  const snapshot = await readMoving(engine, row, intent);
  const file = intent.path === null ? undefined : await targetFile(engine, row, intent, snapshot);
  const publicationId = randomUUID(), beliefs = { appended: 0 };
  const attribution = publicationAttribution(row);
  const old = { sourceId: from.source_id, slug: row.slug };
  const keys = moveKeys(row, intent);
  // The transaction reads the facts of both sources itself. Read here first, they are in the database's memory by then, and the read there is short.
  await nearFacts(engine, keys);
  return {
    // Its vectors move with it, and a page that has none yet is left to the backfill: nobody asked to pay for it here.
    observedRevision: null, file, embeddingCurrent: true, additionalPageKeys: [old],
    validate: async tx => {
      const [source] = await tx.executeRaw<{ incarnation: string; archived: boolean }>('SELECT incarnation::text AS incarnation, archived FROM sources WHERE id=$1 FOR SHARE', [from.source_id]);
      if (!source || source.archived || source.incarnation !== from.incarnation) throw changedSince(row, 'its source was archived or replaced');
      const { page } = await readMoving(tx, row, intent);
      // The plan marks a page that is private only through its origin; one still unmarked here turned private since, and the target doesn't know the origin.
      const privacy = await withoutCallerAccess(() => privacyClassOf(tx, from.source_id, { ...page, id: from.page_id }));
      if (privacy === 'lineage_private') throw changedSince(row, 'the page it was made from is private now');
      if ((await tx.executeRaw(`SELECT 1 FROM pages p WHERE p.id=$1 AND ${RULED_SQL}`, [from.page_id])).length) throw changedSince(row, 'an access rule covers it now');
      if (privacy === null && !intent.opens && await widens(tx, from.source_id, row.source_id)) throw changedSince(row, `it isn't private, and somebody who couldn't read it before could read it in ${row.source_id}`);
      const now = { ...keys, near: await nearFacts(tx, keys) };
      if ((await targetLeftovers(tx, now)).length || await sharedSecret(tx, now)) throw changedSince(row, 'the target source got rows with its name');
    },
    apply: tx => withCoordinatedWrite(tx, [row.source_id, from.source_id], () => withBeliefBatch(tx, { sourceId: from.source_id, slugs: [row.slug], publicationId, op: PAGE_MOVE_INTENT, remote: false, report: beliefs,
      cause: { moved_to: row.source_id } }, () => withTrustKeep(tx, ['pages', 'facts'], async () => {
      await tx.createVersion(row.slug, { sourceId: from.source_id });
      const links = await touchedLinks(tx, from.page_id);
      const [sealed] = await tx.executeRaw<{ sealed: boolean }>('SELECT text_projection_revision IS NOT DISTINCT FROM knowledge_revision AS sealed FROM pages WHERE id=$1', [from.page_id]);
      const { facts } = await rehomeRows(tx, keys);
      await (await import('../chronicle/execute.ts')).rebindJudgedInput(tx, { id: from.page_id, slug: row.slug }, row.source_id, from.incarnation);
      if (file) await bindOrigin(tx, { sourceId: row.source_id, pageId: from.page_id, sourcePath: scannerSourcePath(file.root, file.path, await scannerSlugRootMode(tx, row.source_id, file.root)) });
      await refreshRelationships(tx, links);
      await tx.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [SYNC_IMPORT_PROVENANCE_OP, `${from.source_id}:${from.incarnation}:${from.page_id}`]);
      // The text is the same, so its chunks and vectors still fit; without this the page would be cut and embedded again.
      if (sealed!.sealed) await sealPageTextProjection(tx, row.slug, row.source_id);
      return { status: 'moved', slug: row.slug, source_id: row.source_id, moved_from: from.source_id, page_id: from.page_id, facts: facts.length };
    })), attribution),
    afterEffects: async tx => {
      if (!intent.cleanup || !from.file) return;
      const cleanup = cleanupIntent(from.file, row.source_id);
      await admitWriteInTransaction(tx, { principal: intent.cleanup.authority.principal, requestId: intent.cleanup.request_id, operation: 'submit_job', sourceId: from.source_id, sourceIncarnation: from.incarnation,
        slug: row.slug, pageId: null, authority: intent.cleanup.authority, callerIntent: cleanup, intent: cleanup, worktreeId: intent.cleanup.worktree_id, topologyGeneration: intent.cleanup.topology_generation });
    },
    afterCommit: async db => { if (beliefs.appended) await markBeliefCommits(db, [publicationId]); },
  };
}

const moveKeys = (row: WriteRequest, intent: MoveIntent): Omit<MoveKeys, 'near'> => ({ from: intent.from.source_id, to: row.source_id, from_incarnation: intent.from.incarnation,
  to_incarnation: String(row.source_incarnation), slug: row.slug, page_id: intent.from.page_id, opens: intent.opens === true });

/** The old file's own bytes when the page has one, so the move changes nothing in it; else the page as GBrain writes it. */
async function targetFile(engine: BrainEngine, row: WriteRequest, intent: MoveIntent, snapshot: PageSnapshot): Promise<NonNullable<PreparedMutation['file']>> {
  let content: string = serializePageToMarkdown(snapshot.page, snapshot.tags);
  if (intent.from.file) {
    const binding = await getWorktreeBinding(engine, intent.from.source_id);
    const path = binding?.local_path ? join(binding.local_path, binding.relative_path, intent.from.file.path) : null;
    if (!path || !existsSync(path)) throw changedSince(row, 'its file is gone');
    const bytes = readFileSync(path);
    if (sha256(bytes) !== intent.from.file.hash) throw changedSince(row, 'its file was edited');
    content = bytes.toString('utf8');
    if (sha256(content) !== intent.from.file.hash) throw changedSince(row, 'its file is not plain UTF-8 text');
  }
  const file = await prepareFileTarget(engine, row, null, content, undefined, { capture: { path: intent.path!, hash: sha256(content) } });
  if (!file) throw opError('git_home_required', `Source ${row.source_id} keeps no file for ${row.slug}, so moving it there would leave its text in the database alone.`, 'The page was not moved. Look at a new preview, it names the reason.');
  if (file.expectedBeforeHash !== null || rel(file.root, file.path) !== intent.path) throw changedSince(row, 'the target source got a file at its place');
  return file;
}

/** The preparer of PAGE_MOVE_CLEANUP_INTENT: the old file goes, unless someone changed it since. */
export async function preparePageMoveCleanup(engine: BrainEngine, row: WriteRequest): Promise<PreparedMutation> {
  const pin = row.intent?.target as (OldFile & { moved_to: string }) | undefined;
  if (row.authority.remote || !pin || typeof pin.path !== 'string' || typeof pin.hash !== 'string' || !row.worktree_id) {
    throw opError('invalid_params', 'The request does not name the file it removes.', `Request ${row.request_id} changed nothing.`);
  }
  const binding = await getWorktreeBinding(engine, row.source_id);
  if (!binding?.local_path) throw opError('owner_unavailable', 'The old source has no checkout on this host.', `gbrain sources writer status --source ${row.source_id} --json`);
  const root = join(binding.local_path, binding.relative_path), path = join(root, pin.path);
  const present = existsSync(path);
  if (present && sha256(readFileSync(path)) !== pin.hash) throw opError('source_changed', `${pin.path} was edited after ${row.slug} moved to ${pin.moved_to}, so it was left in ${row.source_id}.`,
    `Put the edit into the page in ${pin.moved_to}, then delete the file, or keep it: the next sync of ${row.source_id} reads it as a page of its own.`);
  const recorded = scannerSourcePath(root, path, await scannerSlugRootMode(engine, row.source_id, root));
  const unclaimed = async (tx: BrainEngine) => {
    const [lives] = await tx.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND source_path=$2 AND deleted_at IS NULL', [row.source_id, recorded]);
    if (lives) throw opError('source_changed', `${pin.path} belongs to the page ${lives.slug} in ${row.source_id} again, so it was left there.`, 'Nothing to do: the page came back after it moved away.');
  };
  await unclaimed(engine);
  const committed = await headBlob(root, path) !== null;
  return { observedRevision: null, ...(present || committed ? { file: { root, path, content: null, expectedBeforeHash: present ? pin.hash : null } } : { noop: true }), validate: unclaimed,
    apply: async () => ({ status: present || committed ? 'old_file_removed' : 'old_file_already_gone', slug: row.slug, source_id: row.source_id, path: pin.path, moved_to: pin.moved_to }) };
}
