import { XMLParser } from 'fast-xml-parser';
import { neutralizeOutsideText } from '../outside-content.ts';
import {
  computeWorkKey,
  looksLikeXmlFeed,
  normalizePublicDisplayUrl,
  safeHostOf,
} from './url-resolve.ts';
import { captionTurns, isCaptionFile, jsonTranscriptTurns, type SpeakerTurn } from './captions.ts';
import { worksFeedNotXml } from './errors.ts';
import { decodeSafeXmlEntities, plainTextFromHtml, replaceSpans } from './outside-html.ts';
import type { FeedConfig, NormalizedWorkItem, StructuredPerson } from './types.ts';

export { decodeSafeXmlEntities };

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: false,
  allowBooleanAttributes: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
  // XHTML text is made of elements: kept as written, or it parses into an object with no text of its own.
  stopNodes: ['feed.title', 'feed.entry.title', 'feed.entry.summary', 'feed.entry.content'],
});

/**
 * CDATA is literal text: its markup characters are held as pairs of noncharacters until the entities around it are decoded, so
 * a node with both is decoded once throughout. A noncharacter the feed itself holds is doubled, so it is never read as a pair.
 */
const HELD = '\uFDD0';
const HELD_CHARS: Readonly<Record<string, string>> = { [HELD]: HELD, '\uFDD1': '&', '\uFDD2': '<', '\uFDD3': '>' };
const holdCdata = (xml: string): string => replaceSpans(xml.replaceAll(HELD, HELD + HELD), /<!\[CDATA\[/g, /\]\]>/g,
  text => text.replaceAll('&', HELD + '\uFDD1').replaceAll('<', HELD + '\uFDD2').replaceAll('>', HELD + '\uFDD3'));
const releaseCdata = (text: string): string => text.replace(/\uFDD0([\uFDD0-\uFDD3])/g, (_m, held: string) => HELD_CHARS[held]!);

const LOCAL_MD_LINK_RE = /\[([^\]]+)\]\(((?!https?:\/\/|mailto:)[^)\s]+)\)/gi;

/**
 * External text sanitization pipeline (Plan §3.2 #4):
 * 1. plainTextFromHtml: tags out, entities decoded, a `<` that is text kept, no live tag left
 * 2. neutralizeOutsideText (gbrain markers, timeline sentinels, transcript anchors, NULs)
 * 3. Neutralize wikilinks [[...]] and local markdown entity links [Name](dir/slug)
 */
export function sanitizeExternalText(raw: string): string {
  if (!raw) return '';
  const neutralized = neutralizeOutsideText(plainTextFromHtml(raw));
  return neutralized
    .replaceAll('[[', '\\[\\[')
    .replaceAll(']]', '\\]\\]')
    .replace(LOCAL_MD_LINK_RE, (_m, label: string, target: string) => `\\[${label}\\]\\(${target}\\)`);
}

export function sanitizeInlineTitle(raw: string): string {
  return sanitizeExternalText(raw).replace(/\s+/g, ' ').trim();
}

function asArray<T>(v: T | T[] | undefined | null): T[] {
  if (v === undefined || v === null) return [];
  return Array.isArray(v) ? v : [v];
}

/** The text a feed gives an element: its XML escaping undone once, XHTML content as the markup it is. */
function textOf(node: unknown): string {
  const xhtml = node !== null && typeof node === 'object' && (node as Record<string, unknown>)['@_type'] === 'xhtml';
  return xhtml ? rawTextOf(node) : releaseCdata(decodeSafeXmlEntities(nodeText(node)));
}

/** An element's text as the feed wrote it, for keys and links: they were always read this way, and a changed key is a new work. */
function rawTextOf(node: unknown): string {
  return releaseCdata(nodeText(node));
}

function nodeText(node: unknown): string {
  if (typeof node === 'string') return node;
  if (typeof node === 'number' || typeof node === 'boolean') return String(node);
  if (node && typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    if (typeof obj['#text'] === 'string') return obj['#text'];
    if (typeof obj['#cdata'] === 'string') return obj['#cdata'];
  }
  return '';
}

function toIsoDate(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  if (/^\d{8}$/.test(trimmed)) return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString().slice(0, 10);
}

function extractAtomLink(links: unknown): string | null {
  const list = asArray(links);
  for (const l of list) {
    if (typeof l === 'string' && l.trim()) return l.trim();
    if (l && typeof l === 'object') {
      const obj = l as Record<string, unknown>;
      const rel = String(obj['@_rel'] ?? 'alternate').toLowerCase();
      const href = obj['@_href'];
      if (rel === 'alternate' && typeof href === 'string' && href.trim()) return decodeSafeXmlEntities(href).trim();
    }
  }
  for (const l of list) {
    if (l && typeof l === 'object' && typeof (l as Record<string, unknown>)['@_href'] === 'string') {
      return decodeSafeXmlEntities(String((l as Record<string, unknown>)['@_href'])).trim();
    }
  }
  return null;
}

function extractPodcastPeople(item: Record<string, unknown>): StructuredPerson[] {
  const out: StructuredPerson[] = [];
  for (const node of asArray(item['podcast:person'])) {
    const name = sanitizeInlineTitle(textOf(node));
    if (!name) continue;
    const rawRole = node && typeof node === 'object' ? String((node as Record<string, unknown>)['@_role'] ?? '').toLowerCase() : '';
    const role: StructuredPerson['role'] = rawRole === 'host' ? 'host'
      : rawRole === 'guest' ? 'guest'
      : rawRole === 'author' || rawRole === 'creator' ? 'author'
      : 'other';
    out.push({ name, role });
  }
  return out;
}

/**
 * The first transcript in a format that can name its speakers, else the first readable one, and the next best to read when
 * that one gives no text. SubRip and plain text have no place for a name; SubRip under its standard type comes last, since
 * releases before #13206 passed over it.
 */
function podcastTranscripts(item: Record<string, unknown>): Pick<NormalizedWorkItem, 'transcript_url' | 'transcript_fallback_url'> {
  const tiers: [string[], string[], string[]] = [[], [], []];
  for (const node of asArray(item['podcast:transcript'])) {
    if (!node || typeof node !== 'object') continue;
    const obj = node as Record<string, unknown>;
    const url = typeof obj['@_url'] === 'string' ? obj['@_url'].trim() : '';
    const type = String(obj['@_type'] ?? '').toLowerCase();
    if (!url) continue;
    if (!type || type.includes('vtt') || type.includes('text/html') || type.includes('json')) tiers[0].push(url);
    else if (type.includes('srt') || type.includes('text/plain')) tiers[1].push(url);
    else if (type.includes('subrip')) tiers[2].push(url);
  }
  const [best, next] = tiers.filter(t => t.length);
  const url = best?.[0], fallback = next?.[0] ?? best?.[1];
  return { transcript_url: url ?? null, ...(fallback ? { transcript_fallback_url: fallback } : {}) };
}

export interface RejectedFeedItem {
  rawKey: string;
  title: string;
  error: unknown;
}

export interface ParsedFeedResult {
  feedTitle: string | null;
  feedAuthor: string | null;
  items: NormalizedWorkItem[];
  rejectedItems?: RejectedFeedItem[];
}

export function parseFeedXml(
  xmlText: string,
  contentType: string,
  feed: FeedConfig,
): ParsedFeedResult {
  const safeHost = safeHostOf(feed.fetch_url);
  if (!looksLikeXmlFeed(xmlText, contentType)) {
    throw worksFeedNotXml(safeHost, contentType);
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = xmlParser.parse(holdCdata(xmlText)) as Record<string, unknown>;
  } catch {
    throw worksFeedNotXml(safeHost, contentType);
  }
  if (parsed.feed && typeof parsed.feed === 'object') {
    return parseAtomFeed(parsed.feed as Record<string, unknown>, feed);
  }
  const rss = parsed.rss as Record<string, unknown> | undefined;
  const channel = (rss?.channel ?? (parsed['rdf:RDF'] as Record<string, unknown> | undefined)?.channel) as Record<string, unknown> | undefined;
  if (channel && typeof channel === 'object') {
    const rdfItems = (parsed['rdf:RDF'] as Record<string, unknown> | undefined)?.item;
    return parseRssChannel(channel, rdfItems, feed);
  }
  throw worksFeedNotXml(safeHost, contentType);
}

/**
 * #13604: a page is keyed by its item's link, and some feeds give many items one link: the show's home page in every
 * episode, or one page with an anchor per entry (the anchor is no part of the key). Every item was then written over the
 * one before it. Each item with a link also gets a key by its own id (the one an item without a link has), and
 * `shares_link` when that link is not its alone; sync.ts `underItsOwnKey` picks between the two.
 */
function withOwnKeys(parsed: ReadonlyArray<{ item: NormalizedWorkItem; guid: string | null }>, feed: FeedConfig, rawHome: string | null): NormalizedWorkItem[] {
  let home: string | null = null;
  try { home = rawHome ? normalizePublicDisplayUrl(rawHome) : null; } catch { home = null; }
  const keysByLink = new Map<string, Set<string>>();
  const keyed = parsed.map(({ item, guid }) => {
    if (!item.has_explicit_url || item.work_key.startsWith('yt:')) return item;
    const own_key = computeWorkKey({ feedId: feed.feed_id, guid: guid ?? `${item.title}\n${item.published_at ?? ''}` });
    keysByLink.set(item.work_key, (keysByLink.get(item.work_key) ?? new Set<string>()).add(own_key));
    return { ...item, own_key };
  });
  return keyed.map(item => (item.own_key && (item.display_url === home || keysByLink.get(item.work_key)!.size > 1) ? { ...item, shares_link: true } : item));
}

function parseAtomFeed(atom: Record<string, unknown>, feed: FeedConfig): ParsedFeedResult {
  const feedTitle = sanitizeInlineTitle(textOf(atom.title)) || null;
  const feedAuthorNode = atom.author as Record<string, unknown> | string | undefined;
  const feedAuthor = sanitizeInlineTitle(
    textOf(typeof feedAuthorNode === 'string' ? feedAuthorNode : feedAuthorNode?.name ?? feedAuthorNode),
  ) || null;
  const entries = asArray(atom.entry);
  const parsed: Array<{ item: NormalizedWorkItem; guid: string | null }> = [];
  const rejectedItems: RejectedFeedItem[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const ytId = rawTextOf(entry['yt:videoId']).trim() || null;
    const guid = rawTextOf(entry.id).trim() || null;
    const rawLink = extractAtomLink(entry.link) ?? (ytId ? `https://www.youtube.com/watch?v=${ytId}` : null);
    let displayUrl = '';
    if (rawLink) {
      try {
        displayUrl = normalizePublicDisplayUrl(rawLink);
      } catch (err) {
        rejectedItems.push({
          rawKey: computeWorkKey({ youtubeVideoId: ytId, feedId: feed.feed_id, guid: guid ?? rawTextOf(entry.title) }),
          title: sanitizeInlineTitle(textOf(entry.title)) || 'rejected-entry',
          error: err,
        });
        continue;
      }
    }
    if (!displayUrl && !ytId && !guid) continue;
    const workKey = computeWorkKey({ youtubeVideoId: ytId, displayUrl: displayUrl || null, feedId: feed.feed_id, guid });
    const title = sanitizeInlineTitle(textOf(entry.title)) || workKey;
    const mediaGroup = (entry['media:group'] && typeof entry['media:group'] === 'object'
      ? entry['media:group'] as Record<string, unknown>
      : null);
    const rawDesc = textOf(mediaGroup?.['media:description']) || textOf(entry.summary) || textOf(entry.content);
    const description = sanitizeExternalText(rawDesc);
    const bodyText = feed.kind === 'blog' ? sanitizeExternalText(textOf(entry.content) || rawDesc) : undefined;
    const entryAuthorNode = entry.author as Record<string, unknown> | string | undefined;
    const itemAuthor = sanitizeInlineTitle(
      textOf(typeof entryAuthorNode === 'string' ? entryAuthorNode : entryAuthorNode?.name ?? entryAuthorNode),
    ) || null;
    const tags = asArray(entry.category)
      .map((c) => sanitizeInlineTitle(typeof c === 'string' ? textOf(c) : typeof (c as Record<string, unknown>)['@_term'] === 'string' ? decodeSafeXmlEntities((c as Record<string, string>)['@_term']!) : textOf(c)))
      .filter(Boolean);
    parsed.push({ guid, item: {
      work_key: workKey,
      display_url: displayUrl || feed.display_url,
      has_explicit_url: Boolean(displayUrl),
      title,
      published_at: toIsoDate(textOf(entry.published) || textOf(entry.updated)),
      subtype: feed.subtype,
      description,
      ...(bodyText ? { body_text: bodyText } : {}),
      source_channel: feedTitle,
      author_name: itemAuthor ?? feedAuthor,
      item_author_explicit: Boolean(itemAuthor),
      tags,
      youtube_video_id: ytId,
      public_verified: true,
      feed_id: feed.feed_id,
    } });
  }
  return { feedTitle, feedAuthor, items: withOwnKeys(parsed, feed, extractAtomLink(atom.link)), ...(rejectedItems.length ? { rejectedItems } : {}) };
}

function parseRssChannel(channel: Record<string, unknown>, rdfItems: unknown, feed: FeedConfig): ParsedFeedResult {
  const feedTitle = sanitizeInlineTitle(textOf(channel.title)) || null;
  const feedAuthor = sanitizeInlineTitle(
    textOf(channel['itunes:author']) || textOf(channel['dc:creator']) || textOf(channel.author) || textOf(channel.managingEditor),
  ) || null;
  const rawItems = asArray(channel.item ?? rdfItems);
  const parsed: Array<{ item: NormalizedWorkItem; guid: string | null }> = [];
  const rejectedItems: RejectedFeedItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const rawLinkText = rawTextOf(item.link).trim();
    const rawLink = rawLinkText ? decodeSafeXmlEntities(rawLinkText).trim() : null;
    const guid = rawTextOf(item.guid).trim() || null;
    let displayUrl = '';
    if (rawLink) {
      try {
        displayUrl = normalizePublicDisplayUrl(rawLink);
      } catch (err) {
        rejectedItems.push({
          rawKey: computeWorkKey({ feedId: feed.feed_id, guid: guid ?? rawTextOf(item.title) }),
          title: sanitizeInlineTitle(textOf(item.title)) || 'rejected-item',
          error: err,
        });
        continue;
      }
    }
    if (!displayUrl && !guid) continue;
    const workKey = computeWorkKey({ displayUrl: displayUrl || null, feedId: feed.feed_id, guid });
    const title = sanitizeInlineTitle(textOf(item.title)) || workKey;
    const rawEncoded = textOf(item['content:encoded']);
    const rawDesc = textOf(item.description) || textOf(item['itunes:summary']);
    const description = sanitizeExternalText(rawDesc || rawEncoded);
    const bodyText = feed.kind === 'blog' && rawEncoded ? sanitizeExternalText(rawEncoded) : undefined;
    const itemAuthor = sanitizeInlineTitle(
      textOf(item['dc:creator']) || textOf(item['itunes:author']) || textOf(item.author),
    ) || null;
    const duration = sanitizeInlineTitle(textOf(item['itunes:duration'])) || null;
    const people = extractPodcastPeople(item);
    const guests = people.filter((p) => p.role === 'guest').map((p) => p.name);
    const { transcript_url: rawTxUrl, transcript_fallback_url: rawFallbackUrl } = podcastTranscripts(item);
    const transcriptUrl = rawTxUrl ? decodeSafeXmlEntities(rawTxUrl).trim() : null;
    const tags = asArray(item.category).map((c) => sanitizeInlineTitle(textOf(c))).filter(Boolean);
    parsed.push({ guid, item: {
      work_key: workKey,
      display_url: displayUrl || feed.display_url,
      has_explicit_url: Boolean(displayUrl),
      title,
      published_at: toIsoDate(textOf(item.pubDate) || textOf(item['dc:date'])),
      subtype: feed.subtype,
      description,
      ...(bodyText ? { body_text: bodyText } : {}),
      transcript_url: transcriptUrl,
      ...(rawFallbackUrl ? { transcript_fallback_url: decodeSafeXmlEntities(rawFallbackUrl).trim() } : {}),
      source_channel: feedTitle,
      duration,
      author_name: itemAuthor ?? feedAuthor,
      item_author_explicit: Boolean(itemAuthor),
      ...(people.length ? { people } : {}),
      ...(guests.length ? { guests } : {}),
      tags,
      public_verified: true,
      feed_id: feed.feed_id,
    } });
  }
  return { feedTitle, feedAuthor, items: withOwnKeys(parsed, feed, decodeSafeXmlEntities(rawTextOf(asArray(channel.link)[0])).trim() || null), ...(rejectedItems.length ? { rejectedItems } : {}) };
}

/**
 * A transcript file (WebVTT, SubRip, podcast JSON, YouTube timedtext XML, HTML or plain text) as clean sanitized text: one
 * paragraph, or one `Name: …` paragraph per turn when the file names its speakers.
 */
export function parseCaptionsToText(raw: string, contentType = ''): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (contentType.includes('xml') || trimmed.startsWith('<?xml') || trimmed.startsWith('<transcript') || trimmed.startsWith('<timedtext')) {
    try {
      const parsed = xmlParser.parse(trimmed) as Record<string, unknown>;
      const root = (parsed.transcript ?? (parsed.timedtext as Record<string, unknown> | undefined)?.body ?? parsed) as Record<string, unknown>;
      const nodes = asArray(root.text ?? root.p);
      const parts = nodes.map((n) => sanitizeExternalText(textOf(n))).filter(Boolean);
      if (parts.length > 0) return parts.join(' ').replace(/\s+/g, ' ').trim();
    } catch {
      // Fall through to VTT/plain parser
    }
  }
  const turns: SpeakerTurn[] = contentType.includes('json') || trimmed.startsWith('{')
    ? jsonTranscriptTurns(trimmed) ?? (contentType.includes('json') ? [] : [{ speaker: null, lines: [trimmed] }])
    : isCaptionFile(trimmed) ? captionTurns(raw.trimStart()) : [{ speaker: null, lines: [trimmed] }];
  return turns.map(({ speaker, lines }) => {
    const text = sanitizeExternalText(lines.join(' ')).replace(/\s+/g, ' ').trim();
    return speaker && text ? `${sanitizeInlineTitle(speaker)}: ${text}` : text;
  }).filter(Boolean).join('\n\n');
}
