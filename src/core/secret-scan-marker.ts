/**
 * secret-scan-marker.ts: what a rule may claim of a match that reaches into a redaction marker or an earlier claim
 * (#13182). A marker is never claimed: `gbrain secrets restore` finds an original by its exact store-backed marker
 * (`<REDACTED:<rule>:ss_<12 hex>>`), so a second repair must leave every marker as it is. The text around a marker or
 * a claimed credential is claimed only while it reads as a credential of its own, never because it touches one:
 * a path after a token (`/api/v1/users`), a host after a URL's userinfo and a lone `/` are ordinary text.
 */
const MARKER_RE = /<REDACTED:[A-Za-z0-9_-]{1,64}(?::ss_[0-9a-f]{12})?>/g;
const MARKER_BEFORE_RE = /<REDACTED:([A-Za-z0-9_-]{1,64})(?::ss_[0-9a-f]{12})?>$/;
/** Longest marker, rounded up. */
const MARKER_MAX_CHARS = 96;
/** Shortest text beside a claim or marker that the generic rules read as a credential. */
const LEFTOVER_MIN_CHARS = 8;
/** The rules whose value class takes in ordinary text beside a credential; the others match one credential's exact shape. */
const GENERIC_RULES = new Set(['bearer', 'high_entropy_assignment', 'labeled_credential', 'cookie_header']);
const USERINFO_RULE_RE = /url_credentials$/;
/** The start of a URL's userinfo match: its scheme, then its user name. */
const USERINFO_RE = /^((?:[a-z][a-z0-9+.-]{0,31}:\/\/)?)([^:/@]*)(:?)/i;
/** Separators, words, numbers and words with trailing digits (`/sendMessage?chat_id=123`, `.example.com/v1`). */
const PLAIN_TEXT_RE = /^(?:(?:[^A-Za-z0-9%]|%[0-9A-Fa-f]{2}|%(?![0-9A-Fa-f]{2}))[A-Za-z]*[0-9]*)*$/;
const URL_START_RE = /^(?:[/?#&<>:.,=~+@-]|%[0-9A-Fa-f]{2}|[a-z][a-z0-9+.-]{0,31}:\/\/)/i;
const URL_SEPARATOR_RE = /[/?#&<>:,=@|]|%[0-9A-Fa-f]{2}/g;
const VALUE_CUT_RE = /[/?#&<>:.,=@|]|%[0-9A-Fa-f]{2}/g;
/** A word that reads as a typed password: both cases, then digits, 12+ characters. */
const PASSWORD_WORD_RE = /^(?=.{12})(?=[A-Za-z]*[a-z])(?=[A-Za-z]*[A-Z])[A-Za-z]+[0-9]+$/;
/** The secret of an `<id>:<secret>` or `<secret>:<id>` pair: a letter with a digit or a symbol, and not a port. */
const PAIR_SECRET_RE = /^(?:[:|;](?!\d{2,5}(?:[/?#]|$)|\/\/)|(?=.*[:|;]$))(?=.{5})(?=.*[A-Za-z])(?=.*[^A-Za-z\s_./:|;-])/;
const OWN_LABEL_RE = /^[\w-]{0,64}(?:key|token|secret|passw?or?d|passwd|passphrase|credential)[\w-]{0,64}["']?\s?[:=]/i;
const HOST_RE = /^@?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*(?=[/?#%:]|$)/;
/** A Bot API parameter whose value is an opaque id, not a credential. */
const FILE_ID_RE = /(?:\?|&|%3F|%26)file_id(?:=|%3D)$/i;
const FILE_ID_MAX_CHARS = 16;
/** A bot token, or its marker, in a Bot API URL or a Bearer header: the path after it is a method or a file, never a credential. */
const BOT_URL_RE = /(?:(?:\/|%2F)bot|bearer\s{1,8})(?:<REDACTED:telegram_bot_token(?::ss_[0-9a-f]{12})?>|\d{6,12}:[\w-]{35})$/i;
const BOT_PATH_RE = /^(?:\\?\/|%2F)(?:(?!%3F|%23|%26)[^?#&\s"'])*/i;
/** A file name with its extension, and an id, in a URL's path. */
const FILE_NAME_RE = /^[\w%-]+(?:\.[a-z][a-z0-9]{1,4}){1,2}$/i;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** A Bot API method or a page name, acronyms included (`getHTTPResponse2027`). */
const PATH_NAME_RE = /^[A-Za-z]+[0-9]{1,4}$/;
const TEMPLATE_RE = /^\$[{(]/;
/** How many places a value's end is looked for. */
const MAX_CUTS = 8;

export interface MarkerBitmaps { stored: Uint8Array; all: Uint8Array }

/** Per-character maps of the store-backed markers and of every marker on `line`, or null when it has none. */
export function markerBitmaps(line: string): MarkerBitmaps | null {
  if (!line.includes('<REDACTED:')) return null;
  let maps: MarkerBitmaps | null = null;
  for (const { index, 0: marker } of line.matchAll(MARKER_RE)) {
    maps ??= { stored: new Uint8Array(line.length), all: new Uint8Array(line.length) };
    maps.all.fill(1, index, index + marker.length);
    if (marker.includes(':ss_')) maps.stored.fill(1, index, index + marker.length);
  }
  return maps;
}

/** The markers `rule` may not reach into: all of them for the URL userinfo rules, which read a plain marker's colon as `user:password`. */
export const markersFor = (rule: string, maps: MarkerBitmaps): Uint8Array => USERINFO_RULE_RE.test(rule) ? maps.all : maps.stored;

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

export interface LeftoverRule {
  name: string;
  /** The entropy gates every generic rule shares. */
  looksRandom: (text: string) => boolean;
  /** A label outside every marker names one closed value (quoted, labeled or a cookie), which can be an `<id>:<secret>` pair. */
  pair: boolean;
  /** The labeled rules' own check. */
  validate?: (text: string) => boolean;
}

/**
 * What `rule` claims of the text at [start, end), left over from its match by an earlier claim or a marker: the
 * credentials in it, each cut to its own characters, and nothing when it is ordinary text. The scanner replaces such a
 * claim only where it stands and never searches for a copy of it. `after`: the rule of the claim that ends at `start`,
 * if any. `exact`: a marker or a bot token cut the match, so the text around it stays. `isWords`: dictionary-like text.
 */
export function leftoverClaims(line: string, start: number, end: number, rule: LeftoverRule, after: string | undefined, exact: boolean, isWords: (text: string) => boolean): Array<{ start: number; end: number }> {
  const text = line.slice(start, end);
  const before = after ?? MARKER_BEFORE_RE.exec(line.slice(Math.max(0, start - MARKER_MAX_CHARS), start))?.[1];
  const trim = (part: string) => part.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
  const isRandom = (part: string) => part.length >= LEFTOVER_MIN_CHARS && !TEMPLATE_RE.test(part) && !FILE_NAME_RE.test(part) && !UUID_RE.test(trim(part)) && !isWords(trim(part)) && rule.looksRandom(part);
  const isOpaque = (segment: string) => segment !== '' && !isWords(segment) && !(before === 'telegram_bot_token' && PATH_NAME_RE.test(segment)) && !FILE_NAME_RE.test(segment) && !UUID_RE.test(segment);
  const looksSecret = (part: string) => isRandom(part) || (PASSWORD_WORD_RE.test(trim(part)) && !TEMPLATE_RE.test(part));
  if (USERINFO_RULE_RE.test(rule.name)) {
    // An earlier vendor claim keeps its own characters and this rule takes the rest of the userinfo, separators too.
    if (!exact) return [{ start, end }];
    // The user name goes with the password it was found with, and stays once that password is a marker.
    const [, scheme, user, colon] = USERINFO_RE.exec(text)!;
    const nameStays = !!scheme && text.length === scheme.length + user!.length + colon!.length && !looksSecret(user!);
    const from = start + scheme!.length + (nameStays || !user ? user!.length + colon!.length : 0), to = end - (/[:@]$/.test(text) ? 1 : 0);
    return from < to ? [{ start: from, end: to }] : [];
  }
  if (!GENERIC_RULES.has(rule.name)) return /[A-Za-z0-9]/.test(text) ? [{ start, end }] : [];
  // The label names the whole value, so what another claim left of it is secret too (`API_KEY="<id>:<secret>"`). Beside
  // a marker or a bot token that holds only for the other half of such a pair.
  if (rule.name !== 'bearer' && (!exact || (rule.pair && PAIR_SECRET_RE.test(text)))) return /[A-Za-z0-9]/.test(text) ? [{ start: start + (/^[/:|,;]/.test(text) ? 1 : 0), end: end - (exact && /[:|;]$/.test(text) ? 1 : 0) }] : [];
  // `<token>:<password>` or `<token>/<password>` after a credential label: the label names the last part too.
  if (rule.name === 'labeled_credential' && before && /^[/:][^/]+$/.test(text) && rule.validate?.(text.slice(1))) return [{ start: start + 1, end }];
  // A credential label of its own right after a marker (`<marker>TOKEN=...`): the rules read it from there.
  if (before && OWN_LABEL_RE.test(text)) return [];
  const host = HOST_RE.exec(text);
  const hostEnd = host && (text[0] === '@' || (before && USERINFO_RULE_RE.test(before))) && (host[1] !== undefined || !looksSecret(host[0])) ? host[0].length : 0;
  const out: Array<{ start: number; end: number }> = [];
  let from = hostEnd || (before === 'telegram_bot_token' && BOT_URL_RE.test(line.slice(Math.max(0, start - MARKER_MAX_CHARS), start)) && BOT_PATH_RE.exec(text)?.[0].length) || 0;
  if (!from && !URL_START_RE.test(text)) {
    // Written directly against the claim or marker: one value, up to where the rest of the match is plain text.
    let cuts = 0;
    from = text.length;
    for (const { index } of text.matchAll(VALUE_CUT_RE)) {
      if (++cuts > MAX_CUTS) break;
      if (index > 0 && PLAIN_TEXT_RE.test(text.slice(index)) && /[A-Za-z0-9]/.test(text.slice(index))) { from = index; break; }
    }
    // Text right after the label is what the rule's own gates judge; text after a claim or marker also has to read as no words.
    const value = text.slice(0, from);
    if (looksSecret(value) || (!before && value.length >= LEFTOVER_MIN_CHARS && rule.looksRandom(value)) || (rule.name === 'labeled_credential' && rule.validate?.(value))) out.push({ start, end: start + from });
    else from = 0;
  }
  // The rest of a URL or list: hosts, words, file names and ids stay, and only a random-looking part is claimed.
  const rest = text.slice(from);
  let at = 0;
  const base = start + from;
  const typedWords = (a: number, b: number) => {
    for (const { index, 0: word } of rest.slice(a, b).matchAll(/[A-Za-z0-9]{12,}/g)) if (PASSWORD_WORD_RE.test(word)) out.push({ start: base + a + index, end: base + a + index + word.length });
  };
  const part = (to: number) => {
    if (before === 'telegram_bot_token' && FILE_ID_RE.test(rest.slice(Math.max(0, at - FILE_ID_MAX_CHARS), at))) return;
    const inPath = /(?:\/|%2F)$/i.test(rest.slice(Math.max(0, at - 3), at));
    if (!inPath && !rest.slice(at, to).includes('/')) {
      if (looksSecret(rest.slice(at, to))) out.push({ start: base + at, end: base + to });
      else typedWords(at, to);
      return;
    }
    // Segments between slashes: neighbours that are no words are one value, because base64 may hold a `/`. A word with
    // digits in the path after a marker or bot token is a name (`/GetUserProfile2026`).
    const segments: Array<[number, number]> = [];
    for (let a = at; a <= to;) {
      const slash = rest.indexOf('/', a), b = slash < 0 || slash > to ? to : slash;
      segments.push([a, b]);
      a = b + 1;
    }
    for (let k = 0; k < segments.length; k++) {
      let last = k;
      while (last < segments.length && isOpaque(rest.slice(...segments[last]!))) last++;
      last = Math.max(k, last - 1);
      const [a, b] = [segments[k]![0], segments[last]![1]];
      if (isOpaque(rest.slice(...segments[k]!)) && isRandom(rest.slice(a, b))) out.push({ start: base + a, end: base + b });
      else if (!exact || (k === 0 && !inPath)) typedWords(a, b);
      k = last;
    }
  };
  for (const { index, 0: separator } of rest.matchAll(URL_SEPARATOR_RE)) {
    if (index < at || (separator === '/' && index > at)) continue;
    part(index);
    at = index + separator.length;
  }
  part(rest.length);
  return out;
}
