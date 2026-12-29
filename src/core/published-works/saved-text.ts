/**
 * #13360: what a saved work's page already holds, before a sync, an add, a refresh or an import writes it again.
 *
 * - Text somebody edited stays. An edit is other words in the page: frontmatter, spacing, fact, take and link rows and an
 *   attached transcript are not, because a rewrite carries them over (frontmatter is gbrain's here).
 * - An article keeps its text when the new item brings none, or only the first part of it.
 */
import type { BrainEngine } from '../engine.ts';
import { stripFenceSections } from '../cycle/concept-publication.ts';
import { locateLinksFence, stripLinksSection } from '../links-fence.ts';
import { parseMarkdown } from '../markdown.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { CONNECTOR_AUTHOR_PREFIX, verifiedContentAuthor, writtenTextHash } from '../persistence/content-author-schema.ts';
import { wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import { extractProviderTranscript, hasOwnerTranscriptFence, stripOwnerTranscriptBlock, stripProviderTranscriptSection } from './transcript-fence.ts';
import { PUBLISHED_WORKS_KIND, type NormalizedWorkItem, type TranscriptStatus, type WorkRecord } from './types.ts';

/** `WorkRecord.text_hash` of a page gbrain wrote back with somebody's edit in it (a transcript attached, a role confirmed). */
const EDITED_TEXT = 'edited';
/** The same for text that nothing shows to be edited or not. The hash behind it tells an edit made since. */
const UNKNOWN_TEXT = 'unknown:';
export const unknownTextHash = (hash: string): string => UNKNOWN_TEXT + hash;

/** A body without the parts every rewrite carries over by itself. */
const ownText = (body: string): string => stripLinksSection(stripFenceSections(stripOwnerTranscriptBlock(body)));

export const workTextHash = (body: string): string => writtenTextHash(ownText(body));

/** The hash a rendered page will have once saved. An attached transcript replaces the provider's captions. */
export function renderedTextHash(markdown: string, relPath: string, ownerAttached: boolean): string {
  const body = parseMarkdown(markdown, relPath).compiled_truth;
  return workTextHash(ownerAttached ? stripProviderTranscriptSection(body) : body);
}

export interface SavedWorkPage {
  snapshot: PageSnapshot;
  hash: string;
  ownerAttached: boolean;
  /** The article's own words, null when the page has none. */
  article: string | null;
  /** The provider's captions, null when the page has none. */
  transcript: string | null;
  /** The table `gbrain link` keeps on the page, null when the page has none. */
  links: string | null;
}

export async function readSavedWorkPage(engine: BrainEngine, sourceId: string, slug: string): Promise<SavedWorkPage | null> {
  const snapshot = await wholeBodySnapshot(engine, await engine.readPageSnapshot(slug, { sourceId }), 'published-works publish');
  if (!snapshot) return null;
  const body = snapshot.page.compiled_truth ?? '';
  const own = ownText(body);
  const hasCaptions = snapshot.page.frontmatter?.transcript_status === 'available';
  const split = splitArticle(own, hasCaptions);
  const links = locateLinksFence(body);
  return {
    snapshot,
    hash: writtenTextHash(own),
    ownerAttached: hasOwnerTranscriptFence(body),
    article: split?.article ?? null,
    transcript: hasCaptions ? (split ? split.transcript : extractProviderTranscript(body)) : null,
    links: links && body.slice(links.start, links.end),
  };
}

/** The `## Content` section as rendered: the article may have headings of its own, so only the captions' heading (the last one) ends it. */
function splitArticle(own: string, hasCaptions: boolean): { article: string; transcript: string | null } | null {
  const start = /^## Content[ \t]*$/m.exec(own);
  if (!start) return null;
  const rest = own.slice(start.index + start[0].length);
  const captions = hasCaptions ? rest.lastIndexOf('\n## Transcript\n') : -1;
  if (captions === -1) return { article: rest.trim(), transcript: null };
  return { article: rest.slice(0, captions).trim(), transcript: rest.slice(captions + '\n## Transcript\n'.length).trim() || null };
}

/** The `## Description` of a page without a `## Content`: a feed that repeats the whole post in both fields saves it here only. */
const savedDescription = (saved: SavedWorkPage): string | null =>
  /^## Description[ \t]*\n([\s\S]*)$/m.exec(stripProviderTranscriptSection(ownText(saved.snapshot.page.compiled_truth ?? '')))?.[1]?.trim() || null;

export type TextOwner = 'gbrain' | 'somebody' | 'unknown';
/** A run stamps its record and saves the version it replaces within this time of each other. */
const RUN_MS = 10 * 60_000;

/**
 * Who wrote the text the page holds now. An earlier gbrain kept no fingerprint, and any change of the page, a fact or a
 * dated line too, clears its author: then the text is somebody's when a version saved after gbrain's last write has other
 * words, and otherwise nobody can tell.
 */
export async function textOwner(engine: BrainEngine, saved: SavedWorkPage, record: WorkRecord | undefined): Promise<TextOwner> {
  if (record?.text_hash?.startsWith(UNKNOWN_TEXT)) return record.text_hash === unknownTextHash(saved.hash) ? 'unknown' : 'somebody';
  if (record?.text_hash) return saved.hash === record.text_hash || saved.hash === record.prev_text_hash ? 'gbrain' : 'somebody';
  const { page, revision } = saved.snapshot;
  if (await verifiedContentAuthor(engine, page.id, revision) === `${CONNECTOR_AUTHOR_PREFIX}${PUBLISHED_WORKS_KIND}`) return 'gbrain';
  if (!record) return 'unknown';
  const since = Date.parse(record.updated_at) + RUN_MS;
  const versions = await engine.getVersions(page.slug, { sourceId: page.source_id });
  return versions.some((v) => Date.parse(String(v.snapshot_at)) > since && v.compiled_truth != null && workTextHash(v.compiled_truth) !== saved.hash) ? 'somebody' : 'unknown';
}

/** After a command wrote a page back with its text: the text's owner stays who it was. */
export function recordRewrittenText(rec: WorkRecord, before: SavedWorkPage | null, owner: TextOwner, body: string): void {
  if (owner === 'gbrain') {
    rec.text_hash = workTextHash(body);
    rec.prev_text_hash = before!.hash;
  } else rec.text_hash = owner === 'unknown' ? unknownTextHash(workTextHash(body)) : rec.text_hash ?? EDITED_TEXT;
}

const TAIL_RE = /\s*(?:\\?\[\s*(?:…|\.\.\.)\s*\\?\]|…|\.\.\.|\(more\)|(?:continue reading|read more|read the rest)\b[^.]{0,200}\W*|the post\b.{0,300}\bappeared first on\b.{0,200})\s*$/i;
const words = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The text without what a feed adds after an excerpt ("[…]", "Continue reading", "The post … appeared first on …"). */
function withoutTail(text: string): string {
  let out = words(text);
  for (let next = out.replace(TAIL_RE, ''); next !== out; next = out.replace(TAIL_RE, '')) out = next;
  return out;
}

const ARTICLE_SUBTYPES: readonly string[] = ['article', 'essay', 'blog'];

/**
 * The saved article text to keep on this write, or null when the item's own text goes in. A feed's text counts as an
 * excerpt when the saved text contains it; when the saved text came from the article's own page, any shorter feed text
 * does. The article's own page is believed when it says less, unless what it says ends like an excerpt.
 */
export function keptArticle(saved: SavedWorkPage | null, item: NormalizedWorkItem, incoming: { text: string; description: string }, record: WorkRecord | undefined, fromFeed: boolean): string | null {
  if (!saved) return null;
  if (saved.article === null) {
    const description = ARTICLE_SUBTYPES.includes(item.subtype) && !incoming.text ? savedDescription(saved) : null;
    const core = withoutTail(incoming.description);
    return description && core.length < words(description).length && words(description).includes(core) ? description : null;
  }
  if (!incoming.text) return saved.article;
  const stored = words(saved.article);
  const core = withoutTail(incoming.text);
  const partOfSaved = stored.includes(core);
  if (!fromFeed) return partOfSaved && core !== words(incoming.text) && core.length < stored.length ? saved.article : null;
  const savedFromPage = record?.article_from ? record.article_from === 'page' : record?.snapshot_only === true;
  return partOfSaved || (savedFromPage && core.length < stored.length) ? saved.article : null;
}

/** The people and tags an import row named, joined with the ones the item brings itself. */
export function withSupplied(item: NormalizedWorkItem, supplied: WorkRecord['supplied']): NormalizedWorkItem {
  if (!supplied) return item;
  const join = (key: 'guests' | 'topics' | 'tags') => supplied[key]?.length ? { [key]: [...new Set([...(item[key] ?? []), ...supplied[key]])] } : {};
  return { ...item, ...join('guests'), ...join('topics'), ...join('tags') };
}

const HOUR_MS = 3_600_000;
/** Hours from one request for a video's missing captions to the next. After the last one the video is left alone. */
const CAPTION_RETRY_HOURS = [1, 6, 24, 72, 168] as const;

/** Whether a saved work without captions is due to be asked for them again. */
export function captionsDue(record: WorkRecord, nowMs: number): boolean {
  if (record.transcript_status !== 'unavailable') return false;
  const { asked, at } = record.captions ?? { asked: 0, at: null };
  if (asked === 0 || !at) return true;
  const wait = CAPTION_RETRY_HOURS[asked - 1];
  return wait !== undefined && nowMs >= Date.parse(at) + wait * HOUR_MS;
}

export const captionStatusOf = (value: unknown): TranscriptStatus | null =>
  value === 'available' || value === 'owner_attached' || value === 'unavailable' ? value : null;
