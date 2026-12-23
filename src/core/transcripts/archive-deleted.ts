/**
 * A day page the user deleted or purged stays gone. The archive's own record of the day (its ledger row, keyed by
 * conversation and day) says that the page was saved and under which slug, so a recorded day whose page is no longer
 * live is one somebody removed: the archive does not write it again by itself, whatever is added to the chat that day.
 * The row is marked when the archive runs, and at the latest when the deleted page is purged (`markPurgedDays`).
 * No other record is kept, and none of what the page said. `gbrain restore` brings the page back and the day goes on as
 * before; `gbrain transcripts archive allow <slug>` drops the record.
 *
 * What the archive takes away itself never counts: a part it no longer needs leaves the recorded parts with the same
 * write, and a chat that its own tool compacted still has its page.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { pageItemKeys } from '../facts/page-items.ts';
import { git } from '../git/git-run.ts';
import { literalPathspecs } from '../git-env.ts';
import { parseMarkdown } from '../markdown.ts';
import { noteUnsavedMessages } from '../persistence/purged-messages.ts';
import { isTerminalWriteState, type WriteRequestState } from '../persistence/types.ts';
import type { OperationContext } from '../ops/contract.ts';
import { isUneditedDayIndex } from './archive-day.ts';
import { effectiveSource, ledgerKey, queueDayIndexes, readArchiveLedger, writeLedger, type ArchiveLedgerEntry, type ArchiveRunResult } from './archive.ts';

const pagesOf = (slug: string, parts: number) => Array.from({ length: Math.max(1, parts) }, (_, i) => (i ? `${slug}-p${i + 1}` : slug));
const layoutOf = (day: ArchiveLedgerEntry) => pagesOf(day.slug!, day.hash || day.pending ? day.parts ?? 1 : 0);
const baseOf = (day: ArchiveLedgerEntry) => (day.base ? pagesOf(day.base.slug!, day.base.parts ?? 1) : day.hash ? layoutOf(day) : []);

/** The names of the day's pages, also of those a write that did not finish added or had to remove. */
export const partsOf = (day: ArchiveLedgerEntry) => [...new Set([...layoutOf(day), ...baseOf(day), ...(day.steps ?? []).map(step => step.slug)])];
const partNumber = (slug: string) => Number(/-p(\d+)$/.exec(slug)?.[1] ?? 1);

type DayId = Pick<ArchiveLedgerEntry, 'harness' | 'conversation_key_hash' | 'day'>;
export const dayKey = (day: DayId) => `${day.harness}.${day.conversation_key_hash}.${day.day}`;

const indexKey = (day: string) => `index.${day}`;

/** The chat day (`dayKey`) or day index (`indexKey`) a page's archive block names, '' for a page of anything else. An edited file can hold the day as a YAML date. */
const shownDay = (archive: { [field in keyof DayId]?: unknown } | null | undefined, index?: { day?: unknown } | null): string => {
  const text = (day: unknown) => (day instanceof Date ? day.toISOString() : String(day)).slice(0, 10);
  if (archive?.conversation_key_hash) return dayKey({ harness: String(archive.harness), conversation_key_hash: String(archive.conversation_key_hash), day: text(archive.day) });
  return index?.day ? indexKey(text(index.day)) : '';
};

type PageState = 'live' | 'deleted' | 'purged';

/** What the brain itself says about these pages (`leaving`: ids being purged right now), with what `shownDay` says a page shows; nothing about one it neither has nor purged before purges kept the item's id (`purgedDays` has the others). */
async function pageStates(engine: BrainEngine, sourceId: string, slugs: string[], leaving: number[] = []): Promise<Map<string, { state: PageState; shows: string }>> {
  const rows = await engine.executeRaw<{ slug: string; state: PageState; index_day?: string | null } & Partial<DayId>>(
    `SELECT slug, 'purged' AS state, NULL AS harness, NULL AS conversation_key_hash, NULL AS day, NULL AS index_day, 0 AS rank FROM page_purges WHERE source_id = $1 AND slug = ANY($2::text[]) AND 'slug:' || slug = ANY(item_keys)
     UNION SELECT slug, CASE WHEN deleted_at IS NULL AND NOT id = ANY($3::int[]) THEN 'live' ELSE 'deleted' END, frontmatter->'transcript_archive'->>'harness', frontmatter->'transcript_archive'->>'conversation_key_hash',
       frontmatter->'transcript_archive'->>'day', frontmatter->'transcript_archive_index'->>'day', 1 FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) ORDER BY rank`, [sourceId, [...new Set(slugs)], leaving]);
  return new Map(rows.map(row => [row.slug, { state: row.state, shows: shownDay(row, { day: row.index_day }) }]));
}

const checkoutOf = async (engine: BrainEngine, sourceId: string) =>
  (await engine.executeRaw<{ local_path: string | null }>('SELECT local_path FROM sources WHERE id = $1', [sourceId]))[0]?.local_path ?? null;

export async function pageExists(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  return (await pageStates(engine, sourceId, [slug])).get(slug)?.state === 'live';
}

interface DayPurge { slug: string; content_hash: string; request_id: string | null }

/** By `dayKey`, the days with a page the user purged from the source, under whatever name, and those purges (`names`: also purges of these page names of the one day, from before purges kept the item's id). The brain refuses every page of such a day that is not live. */
async function purgedDays(engine: BrainEngine, sourceId: string, days: DayId[], names: string[] = []): Promise<Map<string, DayPurge[]>> {
  if (!days.length) return new Map();
  const keys = new Map(days.map(({ harness, conversation_key_hash, day }) => [pageItemKeys({ transcript_archive: { harness, conversation_key_hash, day } })[0]!, dayKey({ harness, conversation_key_hash, day })]));
  for (const name of names) keys.set(`slug:${name}`, dayKey(days[0]!));
  const rows = await engine.executeRaw<DayPurge & { item_keys: string[] }>('SELECT slug, content_hash, request_id::text AS request_id, item_keys FROM page_purges WHERE source_id = $1 AND item_keys && $2::text[]', [sourceId, [...keys.keys()]]);
  const out = new Map<string, DayPurge[]>();
  for (const row of rows) for (const key of row.item_keys) if (keys.has(key)) out.set(keys.get(key)!, [...out.get(keys.get(key)!) ?? [], row]);
  return out;
}

interface MovedPage { slug: string; part: number; live: boolean }

/** By `dayKey`, the pages of these days that somebody moved to another name, each with the part of the day it is. */
async function movedPages(engine: BrainEngine, sourceId: string, days: ArchiveLedgerEntry[], leaving: number[]): Promise<Map<string, MovedPage[]>> {
  const rows = await engine.executeRaw<DayId & MovedPage>(
    `SELECT slug, deleted_at IS NULL AND NOT id = ANY($3::int[]) AS live, coalesce(substring(frontmatter->'transcript_import'->>'part' from '^[0-9]{1,6}$')::int, 1) AS part,
       frontmatter->'transcript_archive'->>'harness' AS harness, frontmatter->'transcript_archive'->>'conversation_key_hash' AS conversation_key_hash, frontmatter->'transcript_archive'->>'day' AS day
     FROM pages WHERE source_id = $1 AND frontmatter->'transcript_archive'->>'conversation_key_hash' = ANY($2::text[])`,
    [sourceId, [...new Set(days.map(day => day.conversation_key_hash))], leaving]);
  const shown = Map.groupBy(rows, row => shownDay(row));
  return new Map(days.map(day => [dayKey(day), (shown.get(dayKey(day)) ?? []).filter(row => !partsOf(day).includes(row.slug))]));
}

/** What a page's file shows, as `shownDay` says it; null for a file whose frontmatter cannot be read. */
function fileShows(file: string): string | null {
  const { errors, frontmatter } = parseMarkdown(readFileSync(file, 'utf8'), 'page.md', { validate: true });
  return errors?.some(error => error.code === 'YAML_PARSE' || error.code === 'MISSING_CLOSE') ? null
    : shownDay(frontmatter.transcript_archive as Partial<DayId> | undefined, frontmatter.transcript_archive_index as { day?: unknown } | undefined);
}

/** Does a day index's file hold somebody's changes that no commit has? One an earlier run wrote and could not commit still has the checksum it was written with. */
function editedIndex(root: string, slug: string): boolean {
  if (isUneditedDayIndex(readFileSync(join(root, `${slug}.md`), 'utf8'))) return false;
  const status = git(root, ['status', '--porcelain', '--untracked-files=all', '--ignored', '--', ...literalPathspecs([`${slug}.md`])]);
  return status.code !== 0 || !!status.stdout.trim();
}

/**
 * Of these pages whose file is not in the checkout, those Git has a say about: `tracked` still belongs to the current
 * commit (an unfinished clone, a sparse checkout, an uncommitted removal), `removed` was taken out by a commit, also one
 * another computer made. A checkout without a readable commit says nothing.
 */
function missingFiles(root: string, slugs: string[]): { tracked: Set<string>; removed: Set<string> } {
  const files = [...new Set(slugs)].map(slug => `${slug}.md`);
  const list = (args: string[], of: string[]): Set<string> => {
    const out = new Set<string>();
    for (let i = 0; i < of.length; i += 500) {
      const run = git(root, [...args, '--', ...literalPathspecs(of.slice(i, i + 500))]);
      if (run.code === 0) for (const file of run.stdout.split('\0')) if (file) out.add(file.trim().replace(/\.md$/, ''));
    }
    return out;
  };
  const tracked = list(['ls-tree', '-z', '--name-only', 'HEAD'], files);
  return { tracked, removed: list(['log', '-z', '--relative', '--no-renames', '--diff-filter=D', '--name-only', '--format=', 'HEAD'], files.filter(file => !tracked.has(file.slice(0, -'.md'.length)))) };
}

/**
 * What a write of a chat day that is not finished did to one page: the messages it put there (`ids`), or without them the
 * page's removal, begun or done. With `request` it was only accepted, so it may still wait or have come to nothing.
 */
export interface PageStep { slug: string; ids?: string[]; request?: string }

/** By `dayKey`, the steps of these days without those that came to nothing; only one that still waits keeps its `request`. A row of an earlier release names just its requests. */
async function stepsOf(engine: BrainEngine, days: ArchiveLedgerEntry[]): Promise<Map<string, PageStep[]>> {
  const requests = days.flatMap(day => day.steps?.flatMap(step => step.request ?? []) ?? day.pending?.requests ?? []);
  const rows = requests.length ? await engine.executeRaw<{ id: string; slug: string; operation: string; state: string }>('SELECT request_id::text AS id, slug, operation, state FROM persistence_requests WHERE request_id::text = ANY($1::text[])', [requests]) : [];
  const found = new Map(rows.map(row => [row.id, row]));
  const named = (request: string): PageStep[] => { const row = found.get(request); return row ? [{ slug: row.slug, request, ...(row.operation === 'delete_page' ? {} : { ids: [] }) }] : []; };
  return new Map(days.map(day => [dayKey(day), (day.steps ?? (day.pending?.requests ?? []).flatMap(named)).flatMap(({ request, ...step }): PageStep[] => {
    const state = request && found.get(request)?.state;
    if (!request || state === 'committed') return [step];
    return state && !isTerminalWriteState(state as WriteRequestState) ? [{ ...step, request }] : [];
  })]));
}

/** The day's pages known to be saved: one of them that is missing was taken away by the user. */
function savedPages(day: ArchiveLedgerEntry, steps: PageStep[]): Set<string> {
  const out = new Set(baseOf(day));
  for (const step of steps) if (!step.ids) out.delete(step.slug); else if (!step.request) out.add(step.slug);
  return out;
}

/** Did the coordinator accept the day's write, and has none of it come to nothing? `done`: is all of it published? */
async function acceptedWhole(engine: BrainEngine, day: ArchiveLedgerEntry, done = false): Promise<boolean> {
  if (!day.pending?.requests.length) return false;
  const rows = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE request_id::text = ANY($1::text[])', [day.pending.requests]);
  return rows.length === day.pending.requests.length && rows.every(({ state }) => state === 'committed' || (!done && !isTerminalWriteState(state as WriteRequestState)));
}

/**
 * Records a write of a day that did not finish, or is about to remove pages. A write that was accepted has a record of its
 * own, with the last version saved whole (`base`). Any other leaves the record before it as it was and only adds its steps.
 */
export async function recordUnfinished(engine: BrainEngine, write: { ledger?: ArchiveLedgerEntry; prior?: ArchiveLedgerEntry; outcome: { status: string } }, steps: PageStep[]): Promise<void> {
  if (!write.ledger) return;
  const { hash, complete, ids, messages, source, ...day } = write.ledger, prior = write.prior?.slug ? write.prior : undefined;
  const all = [...prior ? (await stepsOf(engine, [prior])).get(dayKey(prior))! : [], ...steps];
  const row = { steps: all.filter((step, i) => !all.slice(i + 1).some(later => later.slug === step.slug && !later.request && (later.ids || !step.request))) };
  if (write.outcome.status !== 'accepted') return writeLedger(engine, { ...prior ?? day, ...row, pending: { requests: prior?.pending?.requests ?? [], hash: '', complete: false } });
  const whole = prior && (prior.hash || await acceptedWhole(engine, prior, true) ? prior : prior.base);
  await writeLedger(engine, { ...day, ids, messages, source, ...row, ...(whole ? { base: { slug: whole.slug, parts: whole.parts, ids: whole.ids, messages: whole.messages } } : {}),
    pending: { requests: steps.flatMap(step => step.request ?? []), hash: hash ?? '', complete: complete === true } });
}

/** The last version of the day that is on its pages whole, or will be once what waits is published: a chat that lost some of its messages does not replace the day. */
export async function savedVersion(engine: BrainEngine, day: ArchiveLedgerEntry): Promise<ArchiveLedgerEntry['base']> {
  if (!day.slug || (day.hash && !day.steps)) return day.slug ? day : undefined;
  if (!day.hash && await acceptedWhole(engine, day)) return day;
  const pages = baseOf(day), steps = (await stepsOf(engine, [day])).get(dayKey(day))!;
  const states = await pageStates(engine, day.source_id, pages);
  const version = day.base ?? (day.hash ? day : undefined);
  if (!version || pages.some(slug => states.get(slug)?.state === 'live' || !steps.some(step => step.slug === slug && !step.ids))) return version;
  const moved = new Set(steps.flatMap(step => step.ids ?? [])); // its pages were removed, so what counts is what the day's new pages have of it
  return moved.size ? { ...version, ids: version.ids?.filter(id => moved.has(id)) } : undefined;
}

/** Of the pages the day no longer has (`parts` are its pages now) those to remove. One stays when a write that did not finish put messages on it that the chat has lost since (`has`). */
export async function sparePages(engine: BrainEngine, day: ArchiveLedgerEntry, parts: string[], has: (id: string) => boolean): Promise<string[]> {
  if (!day.slug) return [];
  const steps = (await stepsOf(engine, [day])).get(dayKey(day))!;
  return partsOf(day).filter(slug => !parts.includes(slug) && steps.every(step => step.slug !== slug || !step.ids || step.ids.every(has)));
}

/** Is one of these pages there, and is it the day's? */
export async function anyLive(engine: BrainEngine, day: ArchiveLedgerEntry, slugs: string[]): Promise<boolean> {
  return slugs.length > 0 && [...(await pageStates(engine, day.source_id, slugs)).values()].some(({ state, shows }) => state === 'live' && shows === dayKey(day));
}

/**
 * Of the recorded days, those with a page that is gone; `beforeWrite` also reads the files. Each part of a long day is
 * looked at by itself: one that lives on under another name was moved, not deleted, unless the user purged a page of the day. The brain decides: it deleted or
 * purged the page (`leaving`: is about to), under its own name or the one it was moved to. A source with a
 * checkout (`root`) can be ahead of the brain, so there a file that a commit removed is gone too, and a page the brain
 * does not have proves nothing: it may be committed and not synced yet, in a checkout that is missing, half cloned or
 * another repository. Such a day keeps the mark an earlier run or the purge of the page gave it. A page of something
 * else that now has the day's name is not the day: whoever put it there removed the day's page first.
 */
export async function deletedDays(engine: BrainEngine, days: ArchiveLedgerEntry[], root: string | null, opts: { beforeWrite?: boolean; leaving?: number[] } = {}): Promise<Set<ArchiveLedgerEntry>> {
  const { beforeWrite = false, leaving = [] } = opts;
  const out = new Set<ArchiveLedgerEntry>();
  const recorded = days.filter(day => day.slug);
  for (const sourceId of new Set(recorded.map(day => day.source_id))) {
    const own = recorded.filter(day => day.source_id === sourceId);
    const states = await pageStates(engine, sourceId, own.flatMap(partsOf), leaving);
    const away = (slug: string) => ['deleted', 'purged'].includes(states.get(slug)?.state ?? '');
    const absent = new Set(root ? own.flatMap(partsOf).filter(slug => !away(slug) && !existsSync(join(root, `${slug}.md`))) : []);
    const files = root && absent.size ? missingFiles(root, [...absent]) : null;
    const removed = (day: ArchiveLedgerEntry, slug: string) => (!root ? !states.has(slug)
      : absent.has(slug) && ((!states.has(slug) && !!day.deleted) || (!files!.tracked.has(slug) && files!.removed.has(slug))));
    const replaced = (day: ArchiveLedgerEntry, slug: string) => (states.get(slug)?.state === 'live' && states.get(slug)!.shows !== dayKey(day))
      || (!!root && beforeWrite && existsSync(join(root, `${slug}.md`)) && ![dayKey(day), null].includes(fileShows(join(root, `${slug}.md`))));
    const steps = await stepsOf(engine, own);
    // A row of an update accepted by an earlier release does not say that the day was saved before; its deleted page does, and the mark an earlier run gave it.
    const saved = (day: ArchiveLedgerEntry, slug: string) => savedPages(day, steps.get(dayKey(day))!).has(slug) || (slug === day.slug && !!day.deleted);
    const moved = await movedPages(engine, sourceId, own, leaving), purged = await purgedDays(engine, sourceId, own);
    const gone = (day: ArchiveLedgerEntry, slug: string) => {
      const state = states.get(slug)?.state;
      if (state !== 'live' && (state === 'purged' || purged.has(dayKey(day))) && (slug === day.slug || saved(day, slug))) return true;
      const elsewhere = moved.get(dayKey(day))!.filter(page => page.part === partNumber(slug));
      if (elsewhere.some(page => page.live)) return false;
      if (!saved(day, slug)) return slug === day.slug && !day.steps?.some(step => step.slug === slug) && away(slug);
      return away(slug) || removed(day, slug) || replaced(day, slug) || (elsewhere.length > 0 && !states.has(slug) && !(root && !absent.has(slug)));
    };
    for (const day of own) if (partsOf(day).some(slug => gone(day, slug))) out.add(day);
  }
  return out;
}

/**
 * Before the brain purges these pages for good: marks the days they were, because a source with a folder shows
 * no sign afterwards that the user deleted anything. The next run takes the days out of their index pages. Runs in the
 * purge's own transaction.
 */
export async function markPurgedDays(engine: BrainEngine, pageIds: number[]): Promise<void> {
  const pages = await engine.executeRaw<{ source_id: string; slug: string } & Partial<DayId>>(
    `SELECT source_id, slug, frontmatter->'transcript_archive'->>'harness' AS harness, frontmatter->'transcript_archive'->>'conversation_key_hash' AS conversation_key_hash, frontmatter->'transcript_archive'->>'day' AS day
     FROM pages WHERE id = ANY($1::int[])`, [pageIds]);
  for (const sourceId of new Set(pages.map(page => page.source_id))) {
    const own = pages.filter(page => page.source_id === sourceId && (shownDay(page) || page.slug.startsWith('conversations/')));
    if (!own.length) continue;
    const slugs = new Set(own.map(page => page.slug)), shown = new Set(own.map(page => shownDay(page)));
    const days = (await readArchiveLedger(engine, sourceId)).filter(day => day.slug && (shown.has(dayKey(day)) || partsOf(day).some(slug => slugs.has(slug))));
    const gone = days.length ? [...await deletedDays(engine, days, await checkoutOf(engine, sourceId), { leaving: pageIds })] : [];
    for (const day of gone) if (!day.deleted) await writeLedger(engine, { ...day, deleted: true });
    if (gone.length) await queueDayIndexes(engine, sourceId, gone.map(day => day.day));
  }
}

/**
 * Marks the ledger rows to match which days the user deleted (a restored page unmarks its row), also those out of range:
 * later a plain folder shows no sign that the page was ever there. Returns a
 * check that skips those days before their text is read, and counts the messages (`ids`) that came after the deletion.
 * A brain that turned shared archives a checkout's days into `<source>-owner`, so a day deleted in the one source stays
 * deleted in the other (`twin`).
 */
export async function deletedDaySkipper(engine: BrainEngine, run: {
  ledger: Map<string, ArchiveLedgerEntry>;
  twin: string;
  /** A brain with a coordinator holds every page it wrote, so no checkout is asked. */
  managed: boolean;
  inRange: (day: string) => boolean;
  root: string | null;
  touched: Set<string>;
  write: boolean;
  result: Pick<ArchiveRunResult, 'days'>;
}): Promise<(day: DayId, ids?: string[]) => boolean> {
  const days = [...run.ledger.values()];
  const own = await deletedDays(engine, days, run.root);
  for (const day of days) {
    if (own.has(day) === !!day.deleted) continue;
    const { deleted, ...row } = day;
    const next: ArchiveLedgerEntry = deleted ? row : { ...row, deleted: true };
    run.ledger.set(dayKey(day), next);
    if (!run.write) continue;
    if (run.inRange(day.day)) run.touched.add(day.day);
    await writeLedger(engine, next);
  }
  const twin = (await readArchiveLedger(engine, run.twin)).filter(day => run.inRange(day.day) && !run.ledger.has(dayKey(day)));
  const gone = new Map([...own, ...await deletedDays(engine, twin, run.managed ? null : await checkoutOf(engine, run.twin))].map(day => [dayKey(day), day]));
  return (day, ids) => {
    const saved = gone.get(dayKey(day));
    if (!saved) return false;
    const now = [...new Set(ids)];
    const unsaved = saved.ids ? now.filter(id => !saved.ids!.includes(id)).length : Math.max(0, now.length - (saved.messages ?? now.length));
    run.result.days.push({ harness: day.harness, conversation_key_hash: day.conversation_key_hash, day: day.day, status: 'deleted', ...(ids ? { messages: now.length, unsaved_messages: unsaved } : {}) });
    return true;
  };
}

/**
 * The writes left once two kinds are taken out: days whose page was deleted since the run read its record, and pages (day
 * indexes too) with a name that now belongs to something else, whatever the record says. Nobody's page is written over or removed.
 */
export async function dropDeletedDays<W extends { ledger?: ArchiveLedgerEntry; prior?: ArchiveLedgerEntry; parts: { slug: string }[]; staleSlugs: string[]; outcome: { day: string; status: string; message?: string } }>(engine: BrainEngine, sourceId: string, writes: W[], root: string | null): Promise<W[]> {
  const gone = await deletedDays(engine, writes.flatMap(write => (write.prior ? [write.prior] : [])), root, { beforeWrite: true });
  const slugsOf = (write: W) => [...write.parts.map(part => part.slug), ...write.staleSlugs];
  const states = await pageStates(engine, sourceId, writes.flatMap(slugsOf));
  const taken = (write: W, slug: string) => {
    const page = states.get(slug), key = write.ledger ? dayKey(write.ledger) : indexKey(write.outcome.day);
    if (page && page.state !== 'purged' && page.shows !== key) return true;
    if (!root || !existsSync(join(root, `${slug}.md`))) return false;
    return fileShows(join(root, `${slug}.md`)) !== key || (!write.ledger && editedIndex(root, slug));
  };
  const purged = await purgedDays(engine, sourceId, writes.flatMap(write => write.ledger ?? []));
  return writes.filter(write => {
    const purge = write.ledger && write.parts.some(part => states.get(part.slug)?.state !== 'live') ? purged.get(dayKey(write.ledger)) : undefined;
    if (write.prior && gone.has(write.prior)) write.outcome.status = 'deleted';
    else if (purge) Object.assign(write.outcome, { status: 'error', code: 'purged_content', message: `purged_content: a page of this day was purged from this source, so what this day still needs was not saved; gbrain pages unpurge ${purge[0]!.slug} lets it back in` });
    else {
      const other = slugsOf(write).find(slug => taken(write, slug));
      if (!other) return true;
      Object.assign(write.outcome, { status: 'kept', message: `${other} has something else on it, changes nobody committed, or frontmatter that cannot be read, so it is left as it is and was not written; rename, commit or repair that page, then run the archive again` });
    }
    return false;
  });
}

/** Says how many deleted days were left out and how many new messages with them, and counts those of purged days for `gbrain doctor`. */
export async function noteDeletedDays(engine: BrainEngine, result: Pick<ArchiveRunResult, 'days' | 'info' | 'dry_run'>, sources: string[]): Promise<void> {
  const deleted = result.days.filter(day => day.status === 'deleted');
  if (!deleted.length) return;
  const unsaved = deleted.reduce((sum, day) => sum + (day.unsaved_messages ?? 0), 0);
  result.info.push(`${deleted.length} conversation day(s) you deleted were not saved again${unsaved ? `, and ${unsaved} new message(s) on them were not saved` : ''}; gbrain transcripts archive allow <slug> lets the archive save one`);
  if (result.dry_run) return;
  for (const day of deleted) {
    if (day.unsaved_messages) await noteUnsavedMessages(engine, sources, { frontmatter: { transcript_archive: { conversation_key_hash: day.conversation_key_hash, day: day.day, harness: day.harness } } }, { total: day.messages, unsaved: day.unsaved_messages });
  }
}

export interface AllowedDay { slug: string; harness: string; day: string; source_id: string }

/**
 * gbrain transcripts archive allow: the owner lets the archive save a deleted day again. Drops the day's ledger row, in
 * the source it was deleted from and in the twin that skips it too, and the purge records of its pages, also under a name
 * they were moved to, which would refuse the same content. Writes no page. Null when no deleted day has this slug.
 */
export async function allowDeletedDay(ctx: OperationContext, opts: { slug: string; sourceId?: string }): Promise<AllowedDay | null> {
  const { sourceId } = await effectiveSource(ctx.engine, opts.sourceId);
  const twin = sourceId.endsWith('-owner') ? sourceId.slice(0, -'-owner'.length) : `${sourceId}-owner`;
  const rows = [...await readArchiveLedger(ctx.engine, sourceId), ...await readArchiveLedger(ctx.engine, twin)];
  const named = rows.filter(row => row.slug && partsOf(row).includes(opts.slug));
  let found: ArchiveLedgerEntry | undefined;
  for (const row of named) if (!found && (await deletedDays(ctx.engine, [row], await checkoutOf(ctx.engine, row.source_id), { beforeWrite: true })).size) found = row;
  if (!found) return null;
  const { unpurgePage } = await import('../persistence/page-purge.ts');
  for (const row of rows.filter(row => row.slug && dayKey(row) === dayKey(found))) {
    for (const { slug, content_hash, request_id } of (await purgedDays(ctx.engine, row.source_id, [row], partsOf(row))).get(dayKey(row)) ?? []) await unpurgePage(ctx, { slug, source_id: row.source_id }, { contentHashes: [content_hash], ...(request_id ? { requestId: request_id } : {}) });
    await ctx.engine.unsetConfig(ledgerKey(row.source_id, row.harness, row.conversation_key_hash, row.day));
  }
  return { slug: found.slug!, harness: found.harness, day: found.day, source_id: found.source_id };
}
