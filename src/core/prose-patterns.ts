/** The markup patterns `assessProse` (src/core/content-sanity.ts) strips, each with a scanner that reads the text once (src/core/text-scan.ts). */
import { finder, matchesAt, NONE } from './text-scan.ts';

// gbrain's own facts/takes fences (#5822): their table cells are the page's
// structured facts, written by gbrain itself, so they are excluded like code.
export const GBRAIN_FENCE_RE = /<!--- gbrain:([a-z_-]+):begin -->[\s\S]*?<!--- gbrain:\1:end -->/g;

export function gbrainFenceMatches(text: string): Generator<RegExpExecArray> {
  const lastEnd = new Map(Array.from(text.matchAll(/<!--- gbrain:([a-z_-]+):end -->/g), m => [m[1]!, m.index]));
  const begins = [...text.matchAll(/<!--- gbrain:([a-z_-]+):begin -->/g)].filter(m => (lastEnd.get(m[1]!) ?? -1) > m.index);
  let i = 0;
  return matchesAt(text, GBRAIN_FENCE_RE, from => {
    while (i < begins.length && begins[i]!.index < from) i++;
    return begins[i]?.index ?? -1;
  });
}

export const HTML_TAG_RE = /<\/?[a-z][^>]*>/gi;

export function htmlTagMatches(text: string): Generator<RegExpExecArray> {
  const nextTag = finder(text, /<\/?[a-zA-Z]/);
  const nextEnd = finder(text, '>');
  return matchesAt(text, HTML_TAG_RE, from => {
    const tag = nextTag(from);
    return tag === NONE || nextEnd(tag) === NONE ? -1 : tag;
  });
}

export const MD_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
// Keep anchor text, drop the URL: [text](url) -> text
export const MD_LINK_RE = /\[([^\]]*)\]\([^)]*\)/g;

const markupMatches = (regex: RegExp, opener: string) => (text: string): Generator<RegExpExecArray> => {
  const nextClose = finder(text, '](');
  const nextOpen = finder(text, opener);
  const nextEnd = finder(text, ')');
  return matchesAt(text, regex, from => {
    for (let close = nextClose(from); close !== NONE && nextEnd(close) !== NONE; close = nextClose(close + 1)) {
      const open = nextOpen(Math.max(from, text.lastIndexOf(']', close - 1) + 1));
      if (open < close) return open;
    }
    return -1;
  });
};

export const imageMatches = markupMatches(MD_IMAGE_RE, '![');
export const linkMatches = markupMatches(MD_LINK_RE, '[');
