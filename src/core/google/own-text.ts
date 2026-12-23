/**
 * Text a person saved on a Google page. The page's mail (event, contact) is rendered again whenever it changes, and that
 * render never had this text. So every write moves it into one section below the mail and carries the section along, as
 * the facts fence is carried.
 *
 * What a person wrote is what the page holds and the text gbrain last rendered does not: `pages.write_origin` says who
 * wrote the text now on the page, and the newest version with a connector origin is that last render. A page from before
 * the origin was recorded uses the oldest version that shows the same messages; with its history whole and no such
 * version, nobody has written on it since its last render. With neither, everything the new render lacks is kept, since a
 * line too many can be deleted and a lost one can't be brought back.
 */
import type { BrainEngine } from '../engine.ts';
import type { ParsedMarkdown } from '../markdown.ts';
import type { Page } from '../types.ts';
import { HASH_EPHEMERAL_FRONTMATTER_KEYS } from '../utils.ts';
import { stripFactsFence } from '../facts-fence.ts';
import { stripTakesFence } from '../takes-fence.ts';
import { stableJson } from '../persistence/digest.ts';
import { RECONCILE_SAFETY_KEYS } from '../persistence/reconcile-safety.ts';
import { CONNECTOR_AUTHOR_PREFIX } from '../persistence/content-author-schema.ts';
import { materializeSegmentedBody } from '../page-body/ingest.ts';
import { extractTimelineFromContent } from '../timeline-extract.ts';
import { gmailRedactionOn, redactMailSecrets } from './gmail-redact.ts';
import { openFrontmatterSql, READERS_ASIDE } from '../engine-sql/google-hidden.ts';

const HEADING = '## Notes added to this page';
/** Opens the section; mail never holds it as it is, because gbrain changes such marks in text from outside. */
export const OWN_TEXT_BEGIN = '<!--- gbrain:own-text:begin -->';
const END = '<!--- gbrain:own-text:end -->';
const SECTION_RE = new RegExp(`(?:^${HEADING}[ \\t]*\\n\\s*)?^${OWN_TEXT_BEGIN}$\\n?([\\s\\S]*)^${END}$`, 'm');
const ORIGIN = `${CONNECTOR_AUTHOR_PREFIX}google`;
/** SQL: `alias` (a page or a version) has the text of a render. A receipts patch changes only the frontmatter, so it says nothing about the text. */
const renderedSql = (alias: string) => `COALESCE(starts_with(${alias}.write_origin->>'channel', '${CONNECTOR_AUTHOR_PREFIX}') AND strpos(${alias}.write_origin->>'channel', 'receipts') = 0, false)`;

/** SQL: a version `v` shows the same messages as the page `p`. */
const sameMailSql = (v: string, p: string) => ['message_ids', 'message_id', 'message_count'].map((key) => `${v}.frontmatter->'${key}' IS NOT DISTINCT FROM ${p}.frontmatter->'${key}'`).join(' AND ');
/** SQL: the version `v` holds what the page `p` holds. */
const sameTextSql = (v: string, p: string) => [...['compiled_truth', 'timeline', 'title', 'body_generation'].map((key) => `${v}.${key} IS NOT DISTINCT FROM ${p}.${key}`), `${v}.frontmatter IS NOT DISTINCT FROM ${openFrontmatterSql(p)}`].join(' AND ');
/** SQL: no writer is recorded for the text of `p`, and its whole history has no other text for the same messages: it is as gbrain rendered it before origins were recorded. */
export const untouchedRenderSql = (p: string) => `(${p}.write_origin IS NULL AND ${p}.version_history_gap_at IS NULL AND NOT EXISTS (SELECT 1 FROM page_versions pv WHERE pv.page_id = ${p}.id AND ${sameMailSql('pv', p)} AND NOT (${sameTextSql('pv', p)})))`;

type Text = Pick<Page, 'compiled_truth' | 'timeline' | 'title'> & { frontmatter: Record<string, unknown> };
type Rendered = Pick<ParsedMarkdown, 'compiled_truth' | 'timeline' | 'title' | 'frontmatter'>;

/** The page text without the section and without gbrain's own fences, and what the section holds. */
function split(body: string): { mail: string; section: string } {
  const section = SECTION_RE.exec(body)?.[1] ?? '';
  return { mail: stripTakesFence(stripFactsFence(body.replace(SECTION_RE, ''))).replace(/^## (?:Facts|Takes)[ \t]*$/gm, ''), section };
}

/** A page's mail alone, for a model that is to read only that. */
export const withoutOwnText = (body: string): string => body.replace(SECTION_RE, '').trimEnd();

/** The heading of the timeline, or a line gbrain writes there itself. */
const MARK_RE = /^(?:## Timeline$|<!--\s*(?:timeline|gbrain:).*-->$|-\s+\*\*\d{4}-\d{2}-\d{2}\*\*\s*\|\s*Referenced in\s+\[)/i;
const ENTRY_RE = /^(?:-\s+\*\*|###\s+)\d{4}-\d{2}-\d{2}/;

/**
 * The lines of `timeline` the next render lacks. A dated line goes when its entry stays without it: the managed writer keeps
 * the entries `carried` holds and deletes the row of any other; without it every row stays.
 */
async function withoutEntries(engine: BrainEngine, pageId: number, timeline: string, carried: string | null): Promise<string> {
  if (!timeline) return '';
  const rows: Array<{ date: string; summary: string }> = carried !== null ? extractTimelineFromContent(carried, '')
    : await engine.executeRaw<{ date: string; summary: string }>("SELECT to_char(date, 'YYYY-MM-DD') AS date, summary FROM timeline_entries WHERE page_id = $1", [pageId]);
  const stored = new Set(rows.map((r) => `${r.date} ${r.summary}`));
  return timeline.split('\n').filter((line) => !MARK_RE.test(line.trim())
    && !(ENTRY_RE.test(line.trim()) && extractTimelineFromContent(line.trim(), '').some((e) => stored.has(`${e.date} ${e.summary}`)))).join('\n').trim();
}

/** The parts of `text` whose lines are in none of `known`, counting a line that is there twice twice. */
function added(text: string, ...known: string[]): string[] {
  const left = new Map<string, number>();
  for (const one of known) {
    const seen = new Map<string, number>();
    for (const line of one.split('\n').map((l) => l.trim())) seen.set(line, (seen.get(line) ?? 0) + 1);
    for (const [line, n] of seen) left.set(line, Math.max(n, left.get(line) ?? 0));
  }
  const parts: string[] = [];
  let part: string[] = [];
  for (const line of text.split('\n')) {
    const key = line.trim();
    const n = left.get(key) ?? 0;
    if (key === '') part.push(line);
    else if (n > 0) { left.set(key, n - 1); parts.push(part.join('\n')); part = []; }
    else part.push(line);
  }
  return [...parts, part.join('\n')].map((p) => p.replace(/^\s*\n|\s+$/g, '')).filter(Boolean);
}

/** Frontmatter gbrain sets itself; any other field that no render has is a person's and is kept as a line of text. */
const SYSTEM_KEYS = new Set([...HASH_EPHEMERAL_FRONTMATTER_KEYS, ...RECONCILE_SAFETY_KEYS, 'title', 'type', 'tags', 'visibility', 'readable_by', 'trust_tier', 'source_kind', 'ingested_via', 'source_uri',
  'gmail_attachment_receipts', 'speaker_owner', 'thread_incomplete', 'noise', 'ingest_tier', 'facts_backstop', 'extract_atoms', 'conversation_parseable', 'address_names_removed_mail', READERS_ASIDE]);

function addedFields(page: Text, known: Rendered, render: Rendered): string[] {
  const value = (v: unknown) => typeof v === 'string' ? v : stableJson(v);
  const fields = Object.entries(page.frontmatter).filter(([key, v]) => !SYSTEM_KEYS.has(key) && v != null
    && !(key in known.frontmatter) && !(key in render.frontmatter)).map(([key, v]) => `${key}: ${value(v)}`);
  return [...(page.title && ![known.title, render.title].includes(page.title) ? [`title: ${page.title}`] : []), ...fields];
}

/** The page's last render, `sure` when its origin says so. 'page': the page is it. Null when no version is known to be it. */
async function lastRender(engine: BrainEngine, page: { id: number; source_id: string }): Promise<{ text: Rendered; sure: boolean } | 'page' | null> {
  const [v] = await engine.executeRaw<Rendered & { id: number | null; untouched: boolean; sure: boolean; frontmatter: unknown; segmented: boolean; body_generation: number | string | null }>(
    `SELECT v.id, ${untouchedRenderSql('p')} AS untouched, ${renderedSql('v')} AS sure, v.compiled_truth, v.timeline, v.title, v.frontmatter, v.body_storage = 'segmented' AS segmented, v.body_generation
       FROM pages p LEFT JOIN page_versions v ON v.page_id = p.id AND (${renderedSql('v')} OR (p.version_history_gap_at IS NULL AND ${sameMailSql('v', 'p')}))
      WHERE p.id = $1 ORDER BY ${renderedSql('v')} DESC, CASE WHEN ${renderedSql('v')} THEN -v.id ELSE v.id END LIMIT 1`, [page.id]);
  if (v?.untouched) return 'page';
  if (!v || v.id === null) return null;
  const body = v.segmented ? await materializeSegmentedBody(engine, page.id, page.source_id, { generation: Number(v.body_generation) }).catch(() => null) : v; // silent-read-ok: an unreadable version is no known render, so more is kept
  return body && { sure: v.sure, text: { compiled_truth: body.compiled_truth ?? '', timeline: body.timeline ?? '', title: v.title ?? '', frontmatter: (typeof v.frontmatter === 'string' ? JSON.parse(v.frontmatter) : v.frontmatter ?? {}) as Record<string, unknown> } };
}

/**
 * What a person wrote on the stored page (its body whole), or an empty text. `render` is what the page is about to become.
 * `managed`: the managed writer saves it. `mixed`: the last render is not known, so the text also holds every line of a message that is gone from the page.
 */
export async function ownTextOf(engine: BrainEngine, page: Page | null, render: Rendered, managed = false): Promise<{ text: string; mixed: boolean }> {
  if (!page) return { text: '', mixed: false };
  const { mail, section } = split(page.compiled_truth ?? '');
  const [row] = await engine.executeRaw<{ rendered: boolean }>(`SELECT ${renderedSql('p')} OR COALESCE(content_author = $2 AND content_author_hash = content_hash, false) AS rendered FROM pages p WHERE id = $1`, [page.id, ORIGIN]);
  const found: string[] = [];
  const last = row?.rendered ? 'page' : await lastRender(engine, { id: Number(page.id), source_id: page.source_id });
  if (last !== 'page') {
    const text = { ...page, frontmatter: (page.frontmatter ?? {}) as Record<string, unknown> };
    const known = last?.text ?? render;
    found.push(...added(mail, split(known.compiled_truth).mail, ...(last?.sure ? [] : [split(render.compiled_truth).mail])), addedFields(text, known, render).join('\n'));
    found.push(await withoutEntries(engine, Number(page.id), added(page.timeline ?? '', known.timeline ?? '', render.timeline ?? '').join('\n\n'), managed ? render.timeline ?? '' : null));
  }
  const kept = [section.trim(), ...found].filter(Boolean).join('\n\n').split('\n').filter((line) => line.trim() !== OWN_TEXT_BEGIN && line.trim() !== END).join('\n').trim();
  return { text: kept && await gmailRedactionOn(engine) ? redactMailSecrets(kept) : kept, mixed: last === null && found.some(Boolean) };
}

/** The origin of a render, for a write the managed gate does not stamp. */
export async function markRendered(tx: Pick<BrainEngine, 'executeRaw'>, sourceId: string, slug: string): Promise<void> {
  await tx.executeRaw(`UPDATE pages SET write_origin = jsonb_build_object('channel', $3::text) WHERE source_id = $1 AND slug = $2 AND write_origin->>'channel' IS DISTINCT FROM $3`, [sourceId, slug, ORIGIN]);
}

/** `body` with a person's text in its section. */
export const withOwnText = (body: string, own: string): string => own ? `${body.trimEnd()}\n\n${HEADING}\n\n${OWN_TEXT_BEGIN}\n${own}\n${END}` : body;
