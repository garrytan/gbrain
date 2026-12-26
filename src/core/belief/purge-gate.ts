/**
 * No purge in a restored brain before the purges its backup lacks are replayed: a purge command from before the restore
 * would meet a page or a fact that has got the old name or number since, and delete it for good.
 */
import { createHash } from 'node:crypto';
import { normalizeSlug } from '../utils.ts';
import type { BrainEngine } from '../engine.ts';
import { configDir } from '../config.ts';
import { readPgDatabaseIdentity } from '../engine-sql/pg-database-identity.ts';
import { listUnknownPurges, readPageIdBySlug, readPurgeTablePlace } from '../engine-sql/facts-purge.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { opError } from '../ops/contract.ts';
import { derivedRowsFrom } from '../facts/derivation-inputs.ts';
import { readReferencedPageDerivationInputs } from '../facts/derived-page-purge.ts';
import { readReplayOutcome } from './purge-mirror.ts';
import { shellQuote } from '../shell-quote.ts';
import { markExistingRecord, purgeMirrorPath, readPurgeRecord, type PurgeMirrorIntent } from './purge-record.ts';

/** Which PostgreSQL database this brain's purges run in: a restored copy keeps the old value, and lives somewhere else. */
const DATABASE_KEY = 'purge_record.database';
const isServer = (engine: BrainEngine) => engine.capabilities?.has('postgres_admin') === true;

/** The cluster, the database, the table and the write-ahead history, each null when this role may not read it. */
async function readDatabaseStamp(engine: BrainEngine): Promise<Record<string, string | null>> {
  const at = await readPgDatabaseIdentity(engine), { table, history } = await readPurgeTablePlace(engine.executeRaw.bind(engine));
  return { cluster: at?.sys_id ?? null, database: at?.db_oid ?? null, table, history };
}

/** Says that this database is the one its purges ran in: before its first purge, and once a restored one had its replay. */
export async function stampPurgeDatabase(engine: BrainEngine): Promise<void> {
  if (isServer(engine)) await engine.setConfig(DATABASE_KEY, JSON.stringify(await readDatabaseStamp(engine)));
}

/** Once after an upgrade: the marker beside a record from before there were markers, and the stamp of a database from before there were stamps. */
export async function sealPurgeRecord(engine: BrainEngine): Promise<void> {
  if (lacksRawSql(engine)) return;
  await markExistingRecord(engine);
  if (isServer(engine) && !await engine.readStoredConfigValue(DATABASE_KEY)) await stampPurgeDatabase(engine);
}

/** What shows that this brain was restored and lacks purges: the record beside it has a finished one its database does not know, or the database is a copy that had no replay. Null when nothing does. */
export async function readOwedReplay(engine: BrainEngine, home = configDir()): Promise<{ purges: number; argv: string[]; why: string } | null> {
  const path = purgeMirrorPath(home), { lines } = readPurgeRecord(path), finished = new Set(lines.filter(l => l.kind === 'committed').map(l => l.request));
  const unknown = await listUnknownPurges(engine.executeRaw.bind(engine), lines.filter((l): l is PurgeMirrorIntent => l.kind === 'intent' && finished.has(l.request)));
  if (!unknown.length) {
    const stored = isServer(engine) ? await engine.readStoredConfigValue(DATABASE_KEY) : null;
    if (!stored) return null;
    const then = JSON.parse(stored) as Record<string, string | null>, now = await readDatabaseStamp(engine);
    if (!Object.keys(now).some(part => now[part] && then[part] && now[part] !== then[part])) return null;
  }
  return { purges: unknown.length, argv: ['gbrain', 'beliefs', 'replay-purges', '--archived-at', new Date(unknown[0]?.recorded_at ?? Date.now()).toISOString(), '--purge-mirror', path],
    why: unknown.length ? `The record of purges at ${path} has ${unknown.length} finished purge(s) that the database does not know.` : 'The database is another one than the one its last purge ran in.' };
}

/** Refuses a purge while a replay is owed. */
export async function assertPurgesReplayed(engine: BrainEngine): Promise<void> {
  if (lacksRawSql(engine)) return;
  const owed = await readOwedReplay(engine);
  if (!owed) return isServer(engine) && !await engine.readStoredConfigValue(DATABASE_KEY) ? stampPurgeDatabase(engine) : undefined;
  throw opError('purge_replay_required', 'This brain was restored from a backup, and purges made after that backup are not applied to it yet, so nothing was purged.',
    `Preview the replay with ${owed.argv.map(shellQuote).join(' ')}, then ask the user and run it again with --apply. If you know when the backup was made, give that time instead. If the record of purges is on another machine, copy it here and name it with --purge-mirror.`,
    { why: `${owed.why} A page or fact here can have the name or number of one that was purged later, so a command from before the restore could delete the wrong one.`,
      fix: { argv: owed.argv, consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows which purges would be applied, without changing anything.' } });
}

/** The command that shows what a page purge would delete and prints the purge itself. */
export const pagePurgePreview = (sourceId: string, slug: string): string[] => ['gbrain', 'delete', normalizeSlug(slug), '--purge', '--source-id', sourceId, '--dry-run'];

/** The live pages an explicit purge of this page would hide because they were made from it (the walk `preparePagePurge` does). */
async function pagesHiddenByPurge(engine: BrainEngine, sourceId: string, slug: string, pageId: number): Promise<Array<{ id: number; slug: string; revision: string }>> {
  const refs = await readReferencedPageDerivationInputs(engine, sourceId, slug, pageId);
  const walk = await derivedRowsFrom(engine, [{ table: 'pages', id: pageId }, ...refs.inputs], { excludeOwnOf: { sourceId, slugs: [slug], pageIds: [pageId] } });
  const ids = walk.rows.filter(row => row.table === 'pages' && /^\d+$/.test(row.id)).map(row => Number(row.id));
  if (!ids.length) return [];
  return (await engine.executeRaw<{ id: number | string; slug: string; revision: string | null }>('SELECT id, slug, knowledge_revision::text AS revision FROM pages WHERE id = ANY($1::bigint[]) AND source_id = $2 AND id <> $3 AND deleted_at IS NULL ORDER BY id', [ids, sourceId, pageId]))
    .map(row => ({ id: Number(row.id), slug: row.slug, revision: row.revision ?? '' }));
}

const pagesMark = (pages: ReadonlyArray<{ id: number; revision: string }>): string => createHash('sha256').update(pages.map(page => `${page.id}@${page.revision}`).join(',')).digest('hex').slice(0, 16);
const SHOWN_PURGE = /^([0-9a-f-]{36})\.([0-9a-f]{16})$/i;

/**
 * The page revision in the `expected_revision` the dry run printed, once the pages made from this one are still those it
 * showed, unchanged: a purge also erases facts that were read from them. A bare revision passes unchanged.
 */
export async function shownPurgeRevision(engine: BrainEngine, sourceId: string, params: Record<string, unknown>): Promise<unknown> {
  const shown = typeof params.expected_revision === 'string' ? SHOWN_PURGE.exec(params.expected_revision) : null;
  if (!shown || lacksRawSql(engine) || typeof params.slug !== 'string') return params.expected_revision;
  if (typeof params.request_id === 'string' && await engine.readDeletePageRequest(sourceId, params.request_id)) return shown[1];
  const { storedWriteSlug } = await import('../persistence/legacy-slug-put.ts');
  const name = await storedWriteSlug(engine, sourceId, params.slug, normalizeSlug(params.slug)) ?? normalizeSlug(params.slug);
  const id = await readPageIdBySlug(engine.executeRaw.bind(engine), sourceId, name);
  if (id !== null && pagesMark(await pagesHiddenByPurge(engine, sourceId, name, id)) !== shown[2]!.toLowerCase()) {
    const argv = pagePurgePreview(sourceId, name);
    throw opError('revision_conflict', `The pages made from ${name} are no longer as the dry run found them, so nothing was purged. This purge would hide them too.`,
      `Run ${argv.map(shellQuote).join(' ')} again, show the user what it names, then, with their agreement, run the command it prints.`,
      { fix: { argv, consent: [], actor: 'agent', requires_exclusive: false, why: 'Names the page and the pages made from it that a purge would take out of sight, without changing anything.' } });
  }
  return shown[1];
}

/** What `delete --purge --dry-run` answers: which page this is now, and the command bound to exactly that. */
export async function previewPagePurge(engine: BrainEngine, sourceId: string, slug: string): Promise<Record<string, unknown>> {
  const { storedWriteSlug } = await import('../persistence/legacy-slug-put.ts');
  const name = await storedWriteSlug(engine, sourceId, slug, normalizeSlug(slug)) ?? normalizeSlug(slug), found = await engine.readPageSnapshot(name, { sourceId, includeDeleted: true });
  if (!found) throw opError('page_not_found', `There is no page ${name} in source ${sourceId}, so there is nothing to purge.`, `Find it with gbrain find ${shellQuote(name)}.`);
  const { page } = found, hidden = lacksRawSql(engine) ? null : await pagesHiddenByPurge(engine, sourceId, name, page.id);
  const revision = hidden ? `${found.revision}.${pagesMark(hidden)}` : found.revision, command = ['gbrain', 'delete', name, '--purge', '--source-id', sourceId, '--expected-revision', revision].map(shellQuote).join(' ');
  return { dry_run: true, action: 'purge_page', slug: name, source_id: sourceId, type: page.type, updated_at: page.updated_at, deleted: page.deleted_at != null, expected_revision: revision, command,
    ...(hidden?.length ? { pages_hidden: hidden.map(page => page.slug) } : {}),
    message: `This would delete page ${name} for good${page.deleted_at != null ? ' (it is in the trash now)' : ''}.${hidden?.length ? ` It would also hide ${hidden.length === 1 ? 'the page' : `the ${hidden.length} pages`} made from it: ${hidden.map(page => page.slug).join(', ')}. gbrain repair hidden-derived-pages can bring back such a page, but not the facts read from it.` : ''} Nothing was changed.`,
    next: [`Read it: gbrain get ${shellQuote(name)} --source ${shellQuote(sourceId)}${page.deleted_at != null ? ' --include-deleted' : ''}`, `If the user agrees, purge exactly this page: ${command}`] };
}

/** What a page purge needs before anything of it runs, for a request this brain does not have yet. */
export async function assertPagePurgeStarts(engine: BrainEngine, sourceId: string, requestId: string, params: { slug?: unknown; force?: unknown; expected_revision?: unknown }): Promise<void> {
  if (lacksRawSql(engine)) return;
  if (await readReplayOutcome(engine, requestId, sourceId) !== null) throw opError('idempotency_conflict', 'This request_id belongs to a purge that a restore already applied to this brain, so nothing was purged.',
    'Send a new request_id. A request_id names one purge, also in a brain restored from a backup.');
  if (params.force !== true && params.expected_revision === undefined && typeof params.slug === 'string' && await readPageIdBySlug(engine.executeRaw.bind(engine), sourceId, normalizeSlug(params.slug)) !== null) throw opError('revision_required', 'This purge does not name the revision of the page that was shown, so nothing was purged. The page may be another one than the command was made for, for example after a restore, and --force does not replace the revision.',
    `Run ${pagePurgePreview(sourceId, params.slug).map(shellQuote).join(' ')}, show the user what it names, then, with their agreement, run the command it prints.`,
    { fix: { argv: pagePurgePreview(sourceId, params.slug), consent: [], actor: 'agent', requires_exclusive: false, why: 'Names the page a purge would delete and prints the full command, without changing anything.' } });
  await assertPurgesReplayed(engine);
}
