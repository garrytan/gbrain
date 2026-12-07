import { XMLParser } from 'fast-xml-parser';
import { htmlToText } from '../google/google-render.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import {
  computeWorkKey,
  looksLikeXmlFeed,
  normalizePublicDisplayUrl,
  safeHostOf,
} from './url-resolve.ts';
import { worksFeedNotXml } from './errors.ts';
import type { FeedConfig, NormalizedWorkItem, StructuredPerson } from './types.ts';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  processEntities: false,
  allowBooleanAttributes: true,
  trimValues: false,
  parseTagValue: false,
  parseAttributeValue: false,
});

const LOCAL_MD_LINK_RE = /\[([^\]]+)\]\(((?!https?:\/\/|mailto:)[^)\s]+)\)/gi;

/** Safely decode ONLY predefined XML entities + valid Unicode numeric char refs (no DOCTYPE/XXE). */
export function decodeSafeXmlEntities(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_m, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&mdash;', '—')
    .replaceAll('&ndash;', '–')
    .replaceAll('&hellip;', '…')
    .replaceAll('&amp;', '&');
}

function safeCodePoint(n: number): string {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return '';
  if (n >= 0xd800 && n <= 0xdfff) return '';
  return String.fromCodePoint(n);
}

/**
 * External text sanitization pipeline (Plan §3.2 #4):
 * 1. Safe XML predefined entity + decimal/hex char-ref decode
 * 2. htmlToText
 * 3. Residual HTML tag strip
 * 4. neutralizeOutsideText (gbrain markers, timeline sentinels, transcript anchors, NULs)
 * 5. Neutralize wikilinks [[...]] and local markdown entity links [Name](dir/slug)
 */
export function sanitizeExternalText(raw: string): string {
  if (!raw) return '';
  const decoded = decodeSafeXmlEntities(raw);
  const plain = htmlToText(decoded);
  const stripped = plain.replace(/<[^>]*>/g, '');
  const neutralized = neutralizeOutsideText(stripped);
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

function textOf(node: unknown): string {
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

function extractPodcastTranscriptUrl(item: Record<string, unknown>): string | null {
  for (const node of asArray(item['podcast:transcript'])) {
    if (!node || typeof node !== 'object') continue;
    const obj = node as Record<string, unknown>;
    const url = typeof obj['@_url'] === 'string' ? obj['@_url'].trim() : '';
    const type = String(obj['@_type'] ?? '').toLowerCase();
    if (!url) continue;
    if (!type || type.includes('vtt') || type.includes('srt') || type.includes('text/plain') || type.includes('text/html') || type.includes('json')) {
      return url;
    }
  }
  return null;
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
    parsed = xmlParser.parse(xmlText) as Record<string, unknown>;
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

function parseAtomFeed(atom: Record<string, unknown>, feed: FeedConfig): ParsedFeedResult {
  const feedTitle = sanitizeInlineTitle(textOf(atom.title)) || null;
  const feedAuthorNode = atom.author as Record<string, unknown> | string | undefined;
  const feedAuthor = sanitizeInlineTitle(
    typeof feedAuthorNode === 'string' ? feedAuthorNode : textOf(feedAuthorNode?.name ?? feedAuthorNode),
  ) || null;
  const entries = asArray(atom.entry);
  const items: NormalizedWorkItem[] = [];
  const rejectedItems: RejectedFeedItem[] = [];
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const ytId = textOf(entry['yt:videoId']).trim() || null;
    const guid = textOf(entry.id).trim() || null;
    const rawLink = extractAtomLink(entry.link) ?? (ytId ? `https://www.youtube.com/watch?v=${ytId}` : null);
    let displayUrl = '';
    if (rawLink) {
      try {
        displayUrl = normalizePublicDisplayUrl(rawLink);
      } catch (err) {
        rejectedItems.push({
          rawKey: computeWorkKey({ youtubeVideoId: ytId, feedId: feed.feed_id, guid: guid ?? textOf(entry.title) }),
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
      typeof entryAuthorNode === 'string' ? entryAuthorNode : textOf(entryAuthorNode?.name ?? entryAuthorNode),
    ) || null;
    const tags = asArray(entry.category)
      .map((c) => sanitizeInlineTitle(typeof c === 'string' ? c : String((c as Record<string, unknown>)['@_term'] ?? textOf(c))))
      .filter(Boolean);
    items.push({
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
    });
  }
  return { feedTitle, feedAuthor, items, ...(rejectedItems.length ? { rejectedItems } : {}) };
}

function parseRssChannel(channel: Record<string, unknown>, rdfItems: unknown, feed: FeedConfig): ParsedFeedResult {
  const feedTitle = sanitizeInlineTitle(textOf(channel.title)) || null;
  const feedAuthor = sanitizeInlineTitle(
    textOf(channel['itunes:author']) || textOf(channel['dc:creator']) || textOf(channel.author) || textOf(channel.managingEditor),
  ) || null;
  const rawItems = asArray(channel.item ?? rdfItems);
  const items: NormalizedWorkItem[] = [];
  const rejectedItems: RejectedFeedItem[] = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    const rawLinkText = textOf(item.link).trim();
    const rawLink = rawLinkText ? decodeSafeXmlEntities(rawLinkText).trim() : null;
    const guid = textOf(item.guid).trim() || null;
    let displayUrl = '';
    if (rawLink) {
      try {
        displayUrl = normalizePublicDisplayUrl(rawLink);
      } catch (err) {
        rejectedItems.push({
          rawKey: computeWorkKey({ feedId: feed.feed_id, guid: guid ?? textOf(item.title) }),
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
    const rawTxUrl = extractPodcastTranscriptUrl(item);
    const transcriptUrl = rawTxUrl ? decodeSafeXmlEntities(rawTxUrl).trim() : null;
    const tags = asArray(item.category).map((c) => sanitizeInlineTitle(textOf(c))).filter(Boolean);
    items.push({
      work_key: workKey,
      display_url: displayUrl || feed.display_url,
      has_explicit_url: Boolean(displayUrl),
      title,
      published_at: toIsoDate(textOf(item.pubDate) || textOf(item['dc:date'])),
      subtype: feed.subtype,
      description,
      ...(bodyText ? { body_text: bodyText } : {}),
      transcript_url: transcriptUrl,
      source_channel: feedTitle,
      duration,
      author_name: itemAuthor ?? feedAuthor,
      item_author_explicit: Boolean(itemAuthor),
      ...(people.length ? { people } : {}),
      ...(guests.length ? { guests } : {}),
      tags,
      public_verified: true,
      feed_id: feed.feed_id,
    });
  }
  return { feedTitle, feedAuthor, items, ...(rejectedItems.length ? { rejectedItems } : {}) };
}

/** Parse VTT, SRT, or YouTube timedtext XML captions into clean sanitized plain text. */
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
  const withoutHeader = trimmed.replace(/^\uFEFF?WEBVTT[^\n]*\n+/i, '');
  const lines = withoutHeader.split(/\r?\n/).filter((line) => {
    const t = line.trim();
    if (!t) return false;
    if (/^\d+$/.test(t)) return false;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*/.test(t)) return false;
    if (/^(NOTE|STYLE|REGION)\b/.test(t)) return false;
    return true;
  });
  return sanitizeExternalText(lines.join(' ')).replace(/\s+/g, ' ').trim();
}
