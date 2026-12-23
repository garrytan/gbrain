/**
 * The private mark on what the dream steps write: a page made from a page that not every reader of the brain gets
 * carries `visibility: private` itself. The mark is only passed on, from a page (or a transcript's own header) that has it.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { throwIfAborted } from '../abort-check.ts';
import { corpusFileSessionId } from '../context/corpus-segments.ts';
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown, serializeMarkdown } from '../markdown.ts';
import { maintenanceTransaction } from '../persistence/attribution.ts';
import { isDerivationPrivate } from '../search/private-visibility.ts';
import { executeRawJsonb } from '../sql-query.ts';
import { slugifyPath } from '../sync.ts';
import { sessionKey } from '../transcripts/discover.ts';
import { asOtherReader, hiddenPageSql } from '../trust/hidden-inputs.ts';
import { CONVERSATION_PAGE_URI_PREFIX, transcriptFrontmatter } from './transcript-discovery.ts';

export const PRIVATE_MARK = { visibility: 'private' } as const;

/** The slugs of `sourceId` that name a page not every reader gets; without `sourceId`, in any source. */
export async function closedSlugs(engine: BrainEngine, slugs: readonly string[], sourceId?: string): Promise<Set<string>> {
  if (!slugs.length) return new Set();
  const rows = await asOtherReader(engine, () => engine.executeRaw<{ slug: string }>(
    `SELECT DISTINCT p.slug FROM pages p WHERE p.slug=ANY($1::text[]) AND ($2::text IS NULL OR p.source_id=$2) AND ${hiddenPageSql('p')}`,
    [[...new Set(slugs)], sourceId ?? null]));
  return new Set(rows.map(row => row.slug));
}

/** Of `pageIds`, those that are closed themselves or were made from a page (as recorded with their write) that is closed now. */
export async function closedWithInputs(engine: BrainEngine, pageIds: readonly number[]): Promise<Set<number>> {
  const ids = pageIds.filter(id => Number.isSafeInteger(id));
  if (!ids.length) return new Set();
  const rows = await asOtherReader(engine, () => engine.executeRaw<{ id: number | string }>(
    `SELECT p.id FROM pages p WHERE p.id=ANY($1::bigint[]) AND (${hiddenPageSql('p')} OR EXISTS (
       SELECT 1 FROM derivation_inputs d JOIN pages i ON i.id=(CASE WHEN d.input_id ~ '^[0-9]{1,18}$' THEN d.input_id::bigint END)
        WHERE d.derived_table='pages' AND d.derived_id=p.id::text AND d.input_table='pages' AND ${hiddenPageSql('i')}))`,
    [ids]));
  return new Set(rows.map(row => Number(row.id)));
}

export interface TranscriptRef { filePath: string; content?: string }

/** The least length at which a session id inside a longer file name, or a file name equal to a page's, names one conversation. */
const NAME_KEY_MIN = 12;
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function fileText(ref: TranscriptRef): string | null {
  if (ref.content !== undefined) return ref.content;
  // silent-read-ok: a transcript that is gone or unreadable has no header to pass on; its name and session still count
  try { return readFileSync(ref.filePath, 'utf8'); } catch { return null; }
}

/** A transcript's header as an import of the file reads it (a block that strict YAML refuses is recovered), and the texts its page could hold. */
function readFile(text: string): { header: Record<string, unknown>; bodies: string[] } {
  const header = transcriptFrontmatter(text);
  try {
    const page = parseMarkdown(text);
    return { header: Object.keys(header).length ? header : page.frontmatter, bodies: [text.trim(), page.compiled_truth.trim()] };
  } catch { return { header, bodies: [text.trim()] }; }
}

/**
 * The transcripts whose conversation is private: a conversation page that not every reader gets, or a file whose own
 * header carries the mark, that is such a page's file, or that has the same name, the same session or the same text as such a page.
 * A conversation page that no longer exists counts only with `missing: 'private'`; a deleted one keeps its mark.
 */
export async function privateTranscripts(engine: BrainEngine, refs: readonly TranscriptRef[], opts: { missing: 'private' | 'open' }): Promise<Set<string>> {
  const closed = new Set<string>();
  const pages = refs.flatMap(({ filePath }) => {
    if (!filePath.startsWith(CONVERSATION_PAGE_URI_PREFIX)) return [];
    const rest = filePath.slice(CONVERSATION_PAGE_URI_PREFIX.length), cut = rest.indexOf('/');
    return [{ filePath, source_id: rest.slice(0, cut), slug: rest.slice(cut + 1) }];
  });
  const files = refs.filter(ref => !ref.filePath.startsWith(CONVERSATION_PAGE_URI_PREFIX));
  if (files.length) {
    const roots = await engine.executeRaw<{ id: string; local_path: string }>(
      `SELECT id, COALESCE(NULLIF(local_path, ''), CASE WHEN id = 'default' THEN $1::text END) AS local_path FROM sources
        WHERE COALESCE(NULLIF(local_path, ''), CASE WHEN id = 'default' THEN $1::text END) IS NOT NULL`, [(await engine.getConfig('sync.repo_path'))?.trim() || null]);
    for (const { filePath } of files) for (const root of roots) {
      if (!isAbsolute(filePath) || !isAbsolute(root.local_path)) continue;
      const path = relative(resolve(root.local_path), resolve(filePath));
      if (path && path !== '..' && !path.startsWith(`..${sep}`)) pages.push({ filePath, source_id: root.id, slug: slugifyPath(path) });
    }
  }
  if (pages.length) {
    const found = await asOtherReader(engine, () => engine.executeRaw<{ file: string; known: boolean; closed: boolean | null }>(
      `SELECT e."filePath" AS file, p.id IS NOT NULL AS known, CASE WHEN p.id IS NOT NULL THEN ${hiddenPageSql('p')} END AS closed
         FROM jsonb_to_recordset($1::text::jsonb) AS e("filePath" text, source_id text, slug text)
         LEFT JOIN pages p ON p.source_id=e.source_id AND p.slug=e.slug`, [JSON.stringify(pages)]));
    for (const row of found) {
      if (row.known ? row.closed !== false : opts.missing === 'private' && row.file.startsWith(CONVERSATION_PAGE_URI_PREFIX)) closed.add(row.file);
    }
  }
  const open = files.filter(ref => !closed.has(ref.filePath)).map(ref => {
    const text = fileText(ref);
    return { filePath: ref.filePath, ...(text === null ? { header: {}, bodies: [] } : readFile(text)) };
  });
  if (!open.length) return closed;
  const rows = await asOtherReader(engine, () => engine.executeRaw<{ slug: string; session: string | null; hash: string | null }>(
    `SELECT p.slug, p.frontmatter->'transcript_import'->>'session_id' AS session,
            CASE WHEN EXISTS (SELECT 1 FROM unnest($1::int[]) AS n(bytes) WHERE octet_length(p.compiled_truth) BETWEEN n.bytes AND n.bytes + 64)
              THEN encode(sha256(convert_to(btrim(p.compiled_truth, E' \\n\\r\\t'), 'UTF8')), 'hex') END AS hash
       FROM pages p WHERE p.type NOT IN ('atom', 'event', 'question') AND NOT (p.type = 'concept' AND p.frontmatter ? 'synthesized_by') AND ${hiddenPageSql('p')}`,
    [[...new Set(open.flatMap(file => file.bodies.map(body => Buffer.byteLength(body, 'utf8'))))]]));
  const hashes = new Set(rows.flatMap(row => row.hash ? [row.hash] : []));
  const names = new Set(rows.map(row => sessionKey(row.slug.split('/').pop() ?? '')).filter(key => key.length >= NAME_KEY_MIN));
  const sessions = new Set(rows.flatMap(row => row.session ? [sessionKey(row.session)] : []).filter(Boolean));
  for (const { filePath, header, bodies } of open) {
    const name = basename(filePath);
    const stem = sessionKey(name.replace(/\.(md|txt)$/i, ''));
    const named = [stem, sessionKey(corpusFileSessionId(name)),
      ...[header.session_id, (header.transcript_import as { session_id?: unknown } | undefined)?.session_id].flatMap(id => typeof id === 'string' ? [sessionKey(id)] : [])];
    if (isDerivationPrivate({ type: typeof header.type === 'string' ? header.type : null, frontmatter: header })
      || named.some(key => sessions.has(key)) || names.has(sessionKey(slugifyPath(name.replace(/\.(md|txt)$/i, ''))))
      || [...sessions].some(key => key.length >= NAME_KEY_MIN && stem.includes(key))
      || bodies.some(body => hashes.has(sha256(body)))) closed.add(filePath);
  }
  return closed;
}

export interface ReflectionInput { id: number; rawSource: string | null }

/** The reflections that not every reader gets, or whose source conversation is private now; a source that no longer exists says nothing. */
export async function closedReflections(engine: BrainEngine, reflections: readonly ReflectionInput[]): Promise<Set<number>> {
  const closed = await closedWithInputs(engine, reflections.map(r => r.id));
  const sources = [...new Set(reflections.flatMap(r => r.rawSource && !closed.has(r.id) ? [r.rawSource] : []))];
  const privateSources = await privateTranscripts(engine, sources.map(filePath => ({ filePath })), { missing: 'open' });
  return new Set(reflections.flatMap(r => closed.has(r.id) || (r.rawSource && privateSources.has(r.rawSource)) ? [r.id] : []));
}

/** What a dream child writes from (SubagentHandlerData.made_from): read again at each write, since a page can be marked private while the child runs. */
export interface MadeFrom { transcript?: string; reflections?: ReflectionInput[] }

export async function madeFromPrivate(engine: BrainEngine, from: MadeFrom): Promise<boolean> {
  if (from.transcript && (await privateTranscripts(engine, [{ filePath: from.transcript }], { missing: 'private' })).size) return true;
  return !!from.reflections?.length && (await closedReflections(engine, from.reflections)).size > 0;
}

/** Puts the private mark on stored pages of an unmanaged brain (a managed one publishes it with the page). The page's earlier state stays as a version, so its file, which holds that state, takes the mark too. */
export async function markPagesPrivate(engine: BrainEngine, refs: ReadonlyArray<{ slug: string; source_id: string }>, signal?: AbortSignal): Promise<void> {
  for (const { slug, source_id } of refs) {
    throwIfAborted(signal, '[dream] private mark');
    await maintenanceTransaction(engine, async tx => {
      const open = await tx.executeRaw(`SELECT 1 FROM pages WHERE slug = $1 AND source_id = $2 AND deleted_at IS NULL AND frontmatter->>'visibility' IS DISTINCT FROM 'private'`, [slug, source_id]);
      if (!open.length) return;
      await tx.createVersion(slug, { sourceId: source_id });
      await executeRawJsonb(tx, `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || $3::jsonb WHERE slug = $1 AND source_id = $2`, [slug, source_id], [PRIVATE_MARK]);
    });
  }
}

/** `content` (a page's whole Markdown) with the private mark in its header. */
export function withPrivateMark(content: string): string {
  const page = parseMarkdown(content);
  return serializeMarkdown({ ...page.frontmatter, ...PRIVATE_MARK }, page.compiled_truth, page.timeline ?? '', { type: page.type, title: page.title, tags: page.tags });
}

/** Synthesis output refs, each marked private when its transcript is private now or was when its child was submitted. */
export async function withPrivateSources<R extends { raw_source?: string }>(engine: BrainEngine, refs: R[], transcripts: readonly TranscriptRef[],
  submittedPrivate: ReadonlySet<string>): Promise<Array<R & { private?: boolean }>> {
  const byPath = new Map(transcripts.map(t => [t.filePath, t]));
  const read = [...new Set(refs.flatMap(ref => ref.raw_source ? [ref.raw_source] : []))].map(filePath => byPath.get(filePath) ?? { filePath });
  const now = await privateTranscripts(engine, read, { missing: 'private' });
  return refs.map(ref => ref.raw_source && (now.has(ref.raw_source) || submittedPrivate.has(ref.raw_source)) ? { ...ref, private: true } : ref);
}
