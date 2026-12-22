/**
 * secret-scan-marker.ts: what a rule may claim of a match that reaches into a redaction marker or an earlier claim
 * (#13182). A marker is never claimed: `gbrain secrets restore` finds an original by its exact store-backed marker
 * (`<REDACTED:<rule>:ss_<12 hex>>`), so a second repair must leave every marker as it is. The scanner reads a marker as
 * filler (`maskMarkers`), so a rule name inside one is never a label.
 */
const MARKER_RE = /<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/g;
/** Longest marker, rounded up. */
const MARKER_MAX_CHARS = 96;
/** Stands in for a marker's characters: part of a quoted, cookie or userinfo value, never of a label, a bearer value or a vendor key. */
const FILLER = '\u0001';
/** The rules that claim whatever their label or header names; the others match one credential's exact shape. */
const GENERIC_RULES = new Set(['bearer', 'high_entropy_assignment', 'labeled_credential', 'cookie_header']);
const USERINFO_RULE_RE = /url_credentials$/;
/** The start of a URL's userinfo match: its scheme, then its user name. */
const USERINFO_RE = /^((?:[a-z][a-z0-9+.-]{0,31}:\/\/)?)([^:/@]*)(:?)/i;
/** The secret of an `<id>:<secret>` or `<secret>:<id>` pair: a letter with a digit or a symbol, and not a port. */
const PAIR_SECRET_RE = /^(?:[:|;)](?!\d{2,5}(?:[/?#]|$)|\/\/)|(?=.*[:|;]$))(?=.{5})(?=.*[A-Za-z])(?=.*[^A-Za-z\s_./:|;-])/;
/** A value written directly against a marker or bot token: letters and digits, 7+ characters. */
const GLUED_RE = /^(?=[^0-9]*[0-9])(?=[^A-Za-z]*[A-Za-z])[A-Za-z0-9][^/?#&]{6,}$/;
/** The start of a labeled value, before the token or marker in it: a letter with a digit or a symbol, and no path. */
const OPENING_RE = /^(?=.{5})(?=.*[A-Za-z])(?=.*[^A-Za-z\s_:|;-])[^/.]+$/;
const PIECES_RE = /[/?#&=:|,;@<>]|%[0-9A-F]{2}/i;
/** A Bot API method, a word or a number in a path (`getHTTPResponse2027`). */
const NAME_RE = /^(?:[A-Za-z]+[0-9]{1,4}|[0-9]*)$/;
const FILE_NAME_RE = /\.[a-z][a-z0-9]{1,8}$/i;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** Shortest text beside a marker or bot token claimed only because it looks random. */
const RANDOM_MIN_CHARS = 8;

/** 1 for each character of a store-backed marker on `line` (`all`: of any marker), or null when it has none. */
export function markerBitmap(line: string, all: boolean): Uint8Array | null {
  if (!line.includes('<REDACTED:')) return null;
  let map: Uint8Array | null = null;
  for (const { index, 0: marker } of line.matchAll(MARKER_RE)) if (all || marker.includes(':ss_')) (map ??= new Uint8Array(line.length)).fill(1, index, index + marker.length);
  return map;
}

/** `line` with every marker `markerBitmap(line, all)` covers replaced by `filler` of the same length. */
export const maskMarkers = (line: string, all: boolean, filler = FILLER): string =>
  line.replace(MARKER_RE, (marker) => all || marker.includes(':ss_') ? filler.repeat(marker.length) : marker);

const AFTER_MARKER_RE = /^(?!%[0-9A-Fa-f]{2})[^\s"'`/?#&@.,;:=()[\]{}<>|\\]{12,512}(?![=:])/;

/** Each run of 12+ characters directly after a marker, with no label (`<marker>xy95q7...`): its start and its text. */
export function* textAfterMarkers(line: string, markers: Uint8Array): Generator<[number, string]> {
  for (let a = 1; a < line.length; a++) {
    const value = markers[a - 1] && !markers[a] ? AFTER_MARKER_RE.exec(line.slice(a, a + 513))?.[0] : undefined;
    if (value) yield [a, value];
  }
}

const BOT_MARKER_END_RE = /<REDACTED:telegram_bot_token(?::ss_[0-9a-f]{12})?>$/;
export const endsWithBotMarker = (line: string, end: number): boolean => BOT_MARKER_END_RE.test(line.slice(Math.max(0, end - MARKER_MAX_CHARS), end));

/** True when a claim of `rule` starts or ends between `from` and `to`. */
export function edgeWithin(edges: ReadonlyMap<number, string> | null, rule: string, from: number, to: number): boolean {
  if (edges) for (let at = from; at < to; at++) if (edges.get(at) === rule) return true;
  return false;
}

/** The URL userinfo rules also skip plain markers, whose colon they read as `user:password`. */
export const readsUserinfo = (rule: string): boolean => USERINFO_RULE_RE.test(rule);

/** True when [start, end) of `text` overlaps a store-backed marker. */
export function inMarker(text: string, start: number, end: number): boolean {
  const from = Math.max(0, start - MARKER_MAX_CHARS), around = text.slice(from, end + MARKER_MAX_CHARS);
  if (!around.includes('<REDACTED:')) return false;
  for (const { index, 0: marker } of around.matchAll(MARKER_RE)) if (marker.includes(':ss_') && from + index < end && from + index + marker.length > start) return true;
  return false;
}

/** `text.indexOf(value, from)`, past every occurrence that overlaps a store-backed marker (a value can equal its id). */
export function indexOutsideMarkers(text: string, value: string, from = 0): number {
  let at = text.indexOf(value, from);
  while (at !== -1 && inMarker(text, at, at + value.length)) at = text.indexOf(value, at + 1);
  return at;
}

/** The sub-ranges of [start, end) that no claim and no marker covers. */
export function* freeRanges(taken: Uint8Array | null, markers: Uint8Array | null, start: number, end: number): Generator<[number, number]> {
  for (let a = start, k = start; k <= end; k++) {
    if (k < end && !taken?.[k] && !markers?.[k]) continue;
    if (a < k) yield [a, k];
    a = k + 1;
  }
}

/** Part of an unquoted value too, and of no label: `KEY=<marker>/<secret>` and `Bearer <marker>:<secret>` match whole. */
export const VALUE_FILLER = '-';

/** Where the secret of an `<id>:<secret>` value in [start, end) starts when only its id is claimed or a marker, or -1. */
export function secretAfterClaimedId(line: string, taken: Uint8Array | null, markers: Uint8Array | null, start: number, end: number, isSecret: (value: string) => boolean): number {
  for (const [a, b] of freeRanges(taken, markers, start, end)) if (a > start && b === end && line[a] === ':' && isSecret(`id000${line.slice(a, b)}`)) return a + 1;
  return -1;
}

export interface LeftoverRule {
  name: string;
  /** The entropy gates every generic rule shares. */
  looksRandom: (text: string) => boolean;
  /** Dictionary-like text. */
  isWords: (text: string) => boolean;
  /** The labeled rules' own check. */
  validate?: (text: string) => boolean;
}
export type Neighbour = 'bot' | 'marker' | undefined;

/**
 * The part of `text`, left over from `rule`'s match by an earlier claim or a marker, that is claimed too, as offsets in
 * `text`; the scanner replaces it only where it stands. Beside another rule's claim that is all of it: the label names
 * the whole value (`API_KEY="<id>:<secret>"`). `before`/`after`: a marker or a bot token on that side. The text there is
 * claimed when it is the other half of a pair, a value written against it, or random.
 */
export function leftoverClaim(text: string, rule: LeftoverRule, before: Neighbour, after: Neighbour): [number, number] | null {
  const exact = before !== undefined || after !== undefined;
  if (!exact && readsUserinfo(rule.name)) return [0, text.length];
  if (!/[A-Za-z0-9]/.test(text)) return null;
  if (readsUserinfo(rule.name)) {
    // The scheme, the user name whose password is a marker or token, and the separators stay.
    const [, scheme, user, colon] = USERINFO_RE.exec(text)!;
    const prefix = scheme!.length + user!.length + colon!.length;
    const from = (scheme && text.length === prefix && !rule.looksRandom(user!)) || !user ? prefix : scheme!.length;
    const to = text.length - (/[:@]$/.test(text) ? 1 : 0);
    return from < to ? [from, to] : null;
  }
  if (!exact || !GENERIC_RULES.has(rule.name)) return [0, text.length];
  // `<token>:<password>` or `<token>/<password>` after a credential label.
  if (before && rule.name === 'labeled_credential' && /^[/:][^/]+$/.test(text) && rule.validate?.(text.slice(1))) return [1, text.length];
  const from = before && /^[:|;)/]/.test(text) ? 1 : 0, to = text.length - (after && /[:|;]$/.test(text) ? 1 : 0);
  if (PAIR_SECRET_RE.test(text) || (before && GLUED_RE.test(text)) || (!before && OPENING_RE.test(text))) return [from, to];
  // Otherwise the random part of a path or a list: from the first piece that is no name to the last one, since base64
  // may hold a `/`.
  let first = -1, last = -1, at = 0;
  for (const piece of text.split(PIECES_RE)) {
    const start = text.indexOf(piece, at);
    at = start + piece.length;
    if (piece === '' || rule.isWords(piece) || NAME_RE.test(piece) || UUID_RE.test(piece) || FILE_NAME_RE.test(piece)) continue;
    if (first < 0) first = start;
    last = at;
  }
  return last - first >= RANDOM_MIN_CHARS && rule.looksRandom(text.slice(first, last)) ? [first, last] : null;
}
