import type { SubagentHandlerData } from '../minions/types.ts';
import { conversationPageRef } from '../cycle/transcript-discovery.ts';
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import { storedWriteSlug } from '../persistence/legacy-slug-put.ts';
import { normalizeSlug } from '../utils.ts';
import { hiddenLines, readsHiddenInput } from './hidden-inputs.ts';

/** A page a stored page is written from. `hidden`: the text that was read held a facts or takes row other readers don't get. */
export interface OriginPage { source_id: string; slug: string; hidden?: boolean }

/** True when a reader of `sourceId` can't read one of the origins, or a facts or takes row in it. */
export function originsHidden(engine: BrainEngine, origins: readonly OriginPage[], sourceId: string): Promise<boolean> {
  return readsHiddenInput(engine, origins.map(page => ({ table: 'pages' as const, sourceId: page.source_id, slug: page.slug, hidden: page.hidden === true })), sourceId, { rawPages: true });
}

const MORE_READERS = 'more people can read this page than the conversation the text comes from';

const leftOut = (slug: string) => new OperationError('permission_denied', `${slug}: ${MORE_READERS}, so the text was left out.`,
  'Leave this page as it is and keep the text on the page you write for this conversation.');

/**
 * The pages a synthesis child writes from. A job an earlier version queued names its conversation in `dream_output`, or
 * only by the last part of its name in the job's key: then every conversation of that name counts, and one that is gone
 * counts as closed. Its prompt shows whether the text held a hidden row, also one the owner removed since. A transcript
 * file (`.txt`, `.md`) has no reading limits.
 */
export async function childOriginPages(engine: BrainEngine, jobId: number, job: SubagentHandlerData): Promise<readonly OriginPage[] | undefined> {
  if (job.origin_pages || job.oneshot_slug_suffix === undefined) return job.origin_pages;
  const named = job.dream_output ? conversationPageRef(job.dream_output.raw_source) : undefined;
  if (named === null) return undefined;
  if (named) return originsAsRead(engine, job, [named], job.dream_output!.transcript_hash);
  const [row] = await engine.executeRaw<{ key: string | null }>(`SELECT COALESCE(idempotency_key, data->>'__released_idempotency_key') AS key FROM minion_jobs WHERE id=$1`, [jobId]);
  const key = /^dream:synth-v2:[^:]*:filename:([^:]*):([0-9a-f]+)/.exec(row?.key ?? '');
  if (!key) return undefined;
  const name = decodeURIComponent(key[1]!), source_id = job.source_id ?? 'default';
  if (/\.(txt|md)$/.test(name)) return undefined;
  const pages = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND type='conversation' AND (slug=$2 OR right(slug, length($2)+1)='/' || $2)`, [source_id, name]);
  return pages.length ? originsAsRead(engine, job, pages.map(({ slug }) => ({ source_id, slug })), key[2]!) : [{ source_id, slug: name, hidden: true }];
}

/** Marks the pages whose text, as the job was given it, held a hidden row. One part of a split conversation can start inside a table, so there the whole page decides, and one that changed since counts as hidden. The rows are looked for in the same read that compares the hash. */
async function originsAsRead(engine: BrainEngine, job: SubagentHandlerData, pages: readonly OriginPage[], hash: string): Promise<readonly OriginPage[]> {
  if (hiddenLines(job.prompt).length) return pages.map(page => ({ ...page, hidden: true }));
  if (!/-c\d+$/.test(job.oneshot_slug_suffix!)) return pages;
  return Promise.all(pages.map(async page => {
    const [same] = await engine.executeRaw<{ body: string }>(
      `SELECT compiled_truth AS body FROM pages WHERE source_id=$1 AND slug=$2 AND left(encode(sha256(convert_to(compiled_truth,'UTF8')),'hex'), length($3))=$3`, [page.source_id, page.slug, hash]);
    return same && !hiddenLines(same.body).length && !await originsHidden(engine, [page], page.source_id) ? page : { ...page, hidden: true };
  }));
}

/** Refuses a timeline entry written from such origins on a page other readers may get. */
export async function assertTimelineTakesOrigins(engine: BrainEngine, slug: string, origins: readonly OriginPage[] | undefined, sourceId = 'default'): Promise<void> {
  if (!origins?.length) return;
  const wanted = normalizeSlug(slug);
  const page = await engine.getPage(await storedWriteSlug(engine, sourceId, slug, wanted) ?? wanted, { sourceId });
  if (page && page.frontmatter?.visibility !== 'private' && await originsHidden(engine, origins, sourceId)) throw leftOut(slug);
}

/**
 * A page written from other pages is no more open than they are: it gets `visibility: private` when a reader of its
 * source can't read one of them, or a facts or takes row in it. A page that is private already stays private. An open
 * page (`stored`) the dream cycle didn't make is refused instead: its readers keep it as it is.
 */
export async function limitToOrigins(engine: BrainEngine, slug: string, frontmatter: Record<string, unknown>, stored: Record<string, unknown> | null | undefined,
  origins: readonly OriginPage[] | undefined, sourceId = 'default'): Promise<void> {
  if (!origins?.length) return;
  if (stored?.visibility !== 'private') {
    if (!await originsHidden(engine, origins, sourceId)) return;
    if (stored && stored.dream_generated !== true) throw leftOut(slug);
  }
  frontmatter.visibility = 'private';
}

/** The writes these synthesis children left out for that reason, for the run's report. */
export async function readLeftOutWrites(engine: BrainEngine, jobIds: readonly number[]): Promise<Array<{ job_id: number; slug: string }>> {
  if (!jobIds.length) return [];
  const rows = await engine.executeRaw<{ job_id: number | string; slug: string }>(
    `SELECT DISTINCT job_id, input->>'slug' AS slug FROM subagent_tool_executions
      WHERE job_id=ANY($1::bigint[]) AND status='failed' AND strpos(error, $2)>0 AND input->>'slug' IS NOT NULL ORDER BY job_id, slug`, [[...jobIds], MORE_READERS]);
  return rows.map(row => ({ job_id: Number(row.job_id), slug: row.slug }));
}
