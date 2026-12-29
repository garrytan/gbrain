/**
 * The link patterns of src/core/link-extraction.ts and src/core/link-temporal-evidence.ts, each with
 * a scanner that reads the text once (src/core/text-scan.ts).
 */
import { finder, kept, matchesAt, NONE, type FindStart } from './text-scan.ts';

/**
 * Dirs that pass-2b wikilinks (`[[people/alice]]`) are typed under. The other slug shapes accept
 * ANY_DIR_SEGMENT and rely on the callers' page-existence checks.
 */
export const DIR_PATTERN = '(?:people|companies|meetings|concepts|deal|civic|project|projects|source|media|yc|tech|finance|personal|openclaw|entities|reference)';

/**
 * #2576 (bug 2): a plausible top-level slug directory — lowercase alnum
 * with dashes/underscores, digit-leading allowed (`90-people`). Used where
 * the hardcoded DIR_PATTERN whitelist used to silently drop every
 * user-invented directory (`ops/`, `notes/`, custom schema-pack dirs).
 * Candidates matched through this are validated for page existence
 * downstream, so a wider net creates no dead edges — only candidates.
 */
export const ANY_DIR_SEGMENT = '[a-z0-9][a-z0-9_-]*';

/**
 * Starts of `[label](target)` whose target passes `targetMatches(at)`. The label holds no `]`, so it
 * opens at the first `[` after the previous `]`; a later `[` has the same target and fares no better.
 */
function markdownStarts(text: string, targetMatches: (at: number) => boolean): FindStart {
  const nextClose = finder(text, '](');
  const nextOpen = finder(text, '[');
  return from => {
    for (let close = nextClose(from); close !== NONE; close = nextClose(close + 1)) {
      const open = nextOpen(Math.max(from, text.lastIndexOf(']', close - 1) + 1));
      if (open < close - 1 && targetMatches(close + 2)) return open;
    }
    return -1;
  };
}

/** Whether a target that stops at `stop` closes there: at its `)`, or at a `#anchor` with a `)` after it. */
function closesAt(text: string, nextParen: (from: number) => number, stop: number): boolean {
  return text[stop] === ')' || (text[stop] === '#' && nextParen(stop) !== NONE);
}

/**
 * Starts of `[[target#anchor|Display]]`. `target(i)` returns where the target text begins for the
 * brackets at `i`, or -1. `stops` are the characters that end the target.
 */
function wikilinkStarts(text: string, target: (at: number) => number, stops: RegExp, opts: { oneLine?: boolean; emptyDisplay?: boolean } = {}): FindStart {
  const nextOpen = finder(text, '[[');
  const nextClose = finder(text, ']');
  const nextStop = finder(text, stops);
  const nextPipe = finder(text, '|');
  const nextLine = finder(text, '\n');
  return from => {
    for (let open = nextOpen(from); open !== NONE; open = nextOpen(open + 1)) {
      const inside = open + 2;
      const close = nextClose(inside);
      if (close === NONE) return -1;
      if (text[close + 1] !== ']') continue;
      const stop = nextStop(inside);
      if (stop > close || text[stop] === '\n' || text[stop] === '[') continue;
      if (opts.oneLine && nextLine(inside) < close) continue;
      if (!opts.emptyDisplay && nextPipe(inside) === close - 1) continue;
      const start = target(open);
      if (start !== -1 && stop > start) return open;
    }
    return -1;
  };
}

/** End of `head` matched at `at`, or -1. */
function headAt(text: string, head: RegExp): (at: number) => number {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- a sticky copy of one of this module's own patterns
  const re = new RegExp(head.source, 'y');
  return at => {
    re.lastIndex = at;
    return re.test(text) ? re.lastIndex : -1;
  };
}

/**
 * Match `[Name](path)` markdown links pointing at page-shaped paths.
 * Accepts both filesystem-relative format (`[Name](../people/slug.md)`)
 * AND engine-slug format (`[Name](people/slug)`).
 *
 * Captures: name, slug (dir/name, possibly deeper).
 *
 * The regex permits an optional `../` prefix (any number) and an optional
 * `.md` suffix so the same function works for both filesystem and DB content.
 *
 * #2576 (bug 2): the first segment is ANY_DIR_SEGMENT, not the DIR_PATTERN
 * whitelist — `[Pointer](../ops/services/pointer-agent.md)` must produce a
 * candidate for a brain that has an `ops/` directory. Nonexistent targets
 * are dropped by the callers' existence checks, exactly as before.
 */
export const ENTITY_REF_RE = new RegExp(
  `\\[([^\\]]+)\\]\\((?:/|(?:\\.\\.\\/)*)(${ANY_DIR_SEGMENT}\\/[^)\\s#]+?)(?:\\.md)?(?:#[^)]*)?\\)`,
  'g',
);
const ENTITY_REF_HEAD_RE = new RegExp(`(?:/|(?:\\.\\.\\/)*)${ANY_DIR_SEGMENT}\\/`);

export function entityRefMatches(text: string): Generator<RegExpExecArray> {
  const head = headAt(text, ENTITY_REF_HEAD_RE);
  const nextStop = finder(text, /[)\s#]/);
  const nextParen = finder(text, ')');
  return matchesAt(text, ENTITY_REF_RE, markdownStarts(text, at => {
    const path = head(at);
    if (path === -1) return false;
    const stop = nextStop(at);
    return stop > path && closesAt(text, nextParen, stop);
  }));
}

/**
 * #3190: same-directory markdown link — `[Name](slug.md)` whose target has
 * NO directory segment and NO scheme (`/`, `:` excluded). A trailing
 * `#anchor` is stripped (#4995), as every wikilink regex here already does.
 * #4873: an explicit `./` prefix (`[Name](./slug.md)`, `[Name](./sub/x.md)`)
 * is the same page-dir-relative intent — the FS walker's join() eats it — so
 * the relative arm admits `/` in the tail. The arm takes ANY leading run of
 * `./` / `../` segments (`[Name](../slug.md)`, `[Name](./../slug.md)`): pass 1
 * only claims `../` targets that carry a directory segment, so a parent-dir
 * sibling link had no DB candidate at all while the FS walker's join() linked
 * it — the sweep reconcile then pruned the edge (same class as #4873).
 * Captures: name, dot-prefix run, relative tail, bare tail. The `.md` suffix
 * is REQUIRED (mirrors the FS extractor's mdPattern) so bare parenthetical
 * prose (`[sic](reference)`) never produces a ref. Resolution against the
 * linking page's directory happens in extractPageLinks (this module has no
 * page context here).
 */
export const SAME_DIR_MD_RE = /\[([^\]]+)\]\((?:((?:\.{1,2}\/)+)([^):#\s]+?)|([^)/:#\s]+?))\.md(?:#[^)]*)?\)/g;

export function sameDirMatches(text: string): Generator<RegExpExecArray> {
  const dots = headAt(text, /\.{1,2}\//);
  const nextStop = finder(text, /[):#\s]/);
  const nextParen = finder(text, ')');
  const nextSlash = finder(text, '/');
  return matchesAt(text, SAME_DIR_MD_RE, markdownStarts(text, at => {
    const stop = nextStop(at);
    if (stop === NONE || !closesAt(text, nextParen, stop) || !text.startsWith('.md', stop - 3)) return false;
    const relative = dots(at);
    return stop - 3 > (relative === -1 ? at : relative) && (relative !== -1 || nextSlash(at) > stop);
  }));
}

/** The filesystem walker's `[text](relative/path.md)`. Captures: text, path. */
export const FILE_LINK_RE = /\[([^\]]+)\]\(([^)#]+\.md)(?:#[^)]*)?\)/g;

export function fileLinkMatches(text: string): Generator<RegExpExecArray> {
  const nextStop = finder(text, /[)#]/);
  const nextParen = finder(text, ')');
  return matchesAt(text, FILE_LINK_RE, markdownStarts(text, at => {
    const stop = nextStop(at);
    return stop !== NONE && stop - 3 > at && text.startsWith('.md', stop - 3) && closesAt(text, nextParen, stop);
  }));
}

/**
 * Match Obsidian-style `[[path]]` or `[[path|Display Text]]` wikilinks.
 * Captures: slug (dir/...), displayName (optional).
 *
 * Same dir whitelist as ENTITY_REF_RE. Strips trailing `.md`, strips section
 * anchors (`#heading`), skips external URLs. Wiki KBs use this format almost
 * exclusively so missing it leaves the graph empty.
 */
export const WIKILINK_RE = new RegExp(
  `\\[\\[(${DIR_PATTERN}\\/[^|\\]#]+?)(?:#[^|\\]]*?)?(?:\\|([^\\]]+?))?\\]\\]`,
  'g',
);
const WIKILINK_HEAD_RE = new RegExp(`\\[\\[${DIR_PATTERN}\\/`);

export function wikilinkMatches(text: string): Generator<RegExpExecArray> {
  return matchesAt(text, WIKILINK_RE, wikilinkStarts(text, headAt(text, WIKILINK_HEAD_RE), /[|\]#]/));
}

/**
 * v0.17.0: qualified wikilink `[[source-id:dir/slug]]` or
 * `[[source-id:dir/slug|Display Text]]`. The source-id segment pins the
 * target to a specific sources(id) row, overriding the local-first
 * fallback used by unqualified `[[slug]]` references.
 *
 * Captures: sourceId, slug (dir/...), displayName (optional).
 *
 * Matched BEFORE WIKILINK_RE so `[[wiki:topics/ai]]` isn't mis-parsed by
 * the unqualified regex (the source prefix would not satisfy DIR_PATTERN
 * anyway, but the two-pass approach keeps intent crystal-clear).
 */
export const QUALIFIED_WIKILINK_RE = new RegExp(
  `\\[\\[([a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?):([^|\\]#\\n[]+?)(?:#[^|\\]]*?)?(?:\\|([^\\]]+?))?\\]\\]`,
  'g',
);
const QUALIFIED_HEAD_RE = /\[\[[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?:/;

export function qualifiedWikilinkMatches(text: string): Generator<RegExpExecArray> {
  return matchesAt(text, QUALIFIED_WIKILINK_RE, wikilinkStarts(text, headAt(text, QUALIFIED_HEAD_RE), /[|\]#\n[]/));
}

/**
 * Issue #972: generic Obsidian-style wikilink — matches `[[anything]]`
 * with no DIR_PATTERN gate. Wiki/topic/learning pages frequently link
 * via `[[bare-name]]` (`[[Fast-Weigh]]`, `[[2026-05-07-cost-plan]]`,
 * `[[struktura]]`) where the literal text isn't a canonical slug; the
 * resolver is responsible for matching it to the real page via
 * basename uniqueness.
 *
 * Used AFTER QUALIFIED_WIKILINK_RE and WIKILINK_RE pick off their
 * cases — the masked-ranges pass in extractEntityRefs prevents
 * double-emission. Refs from this pass are tagged
 * `needsResolution: true` so callers know to run them through a
 * SlugResolver before the page-existence check.
 *
 * Regex shape is the union of the two existing wikilink regexes,
 * minus the DIR_PATTERN gate. The character class disallows pipe,
 * close-bracket, hash (anchor separator), newline, and open-bracket
 * so we never match across line breaks or capture nested `[[...]]`.
 *
 * Adapted from PR #1233 (rayers).
 */
export const WIKILINK_GENERIC_RE = /\[\[([^|\]#\n[]+?)(?:#[^|\]\n]*?)?(?:\|([^\]\n]+?))?\]\]/g;

export function genericWikilinkMatches(text: string): Generator<RegExpExecArray> {
  return matchesAt(text, WIKILINK_GENERIC_RE, wikilinkStarts(text, open => open + 2, /[|\]#\n[]/, { oneLine: true }));
}

/** The filesystem walker's `[[path]]` or `[[path|Display]]`, anchor included in the path. Captures: path. */
export const FILE_WIKILINK_RE = /\[\[([^|\]]+?)(?:\|[^\]]*?)?\]\]/g;

export function fileWikilinkMatches(text: string): Generator<RegExpExecArray> {
  return matchesAt(text, FILE_WIKILINK_RE, wikilinkStarts(text, open => open + 2, /[|\]]/, { emptyDisplay: true }));
}

/**
 * Issue #972 (codex [P2]): a markdown link whose LABEL contains a wikilink,
 * e.g. `[see [[acme]]](companies/acme.md)`. Pass-1's ENTITY_REF_RE can't match
 * the nested `]]` so it never spans this; without masking, the generic 2c pass
 * would emit a stray basename ref for the inner `[[acme]]`. Mask the whole
 * span out of the 2c scan so a wikilink inside a markdown label is inert.
 */
export const MARKDOWN_LABEL_WIKILINK_RE = /\[[^\]\n]*\[\[[^\]\n]+\]\][^\]\n]*\]\([^)\n]+\)/g;

export function labelWikilinkMatches(text: string): Generator<RegExpExecArray> {
  const nextInnerClose = finder(text, ']]');
  const nextOpen = finder(text, '[');
  const nextInnerOpen = finder(text, '[[');
  const nextClose = finder(text, ']');
  const nextParen = finder(text, ')');
  const nextLine = finder(text, '\n');
  const nextLineAfter = finder(text, '\n');
  let line = 0;
  return matchesAt(text, MARKDOWN_LABEL_WIKILINK_RE, from => {
    for (let inner = nextInnerClose(from); inner !== NONE; inner = nextInnerClose(inner + 1)) {
      while (nextLine(line) < inner) line = nextLine(line) + 1;
      const open = nextOpen(Math.max(from, line, text.lastIndexOf(']', inner - 1) + 1));
      if (open > inner || nextInnerOpen(open + 1) > inner - 3) continue;
      const close = nextClose(inner + 2);
      if (text[close + 1] !== '(') continue;
      const end = nextParen(close + 2);
      if (end !== NONE && end > close + 2 && nextLineAfter(inner) > end) return open;
    }
    return -1;
  });
}

/** Any `[[...]]` span, for blanking wikilinks out of the bare-path scan. */
export const WIKILINK_SPAN_RE = /\[\[[^\]]*\]\]/g;

export function wikilinkSpanMatches(text: string): Generator<RegExpExecArray> {
  const nextOpen = finder(text, '[[');
  const nextClose = finder(text, ']');
  return matchesAt(text, WIKILINK_SPAN_RE, from => {
    for (let open = nextOpen(from); open !== NONE; open = nextOpen(open + 1)) {
      const close = nextClose(open + 2);
      if (close === NONE) return -1;
      if (text[close + 1] === ']') return open;
    }
    return -1;
  });
}

/** Bare slug reference in prose (`see people/alice-example`). Captures: the path. */
export const BARE_PATH_RE = new RegExp(`\\b(${ANY_DIR_SEGMENT}\\/[a-z0-9][a-z0-9/-]*[a-z0-9])\\b`, 'g');

export function barePathMatches(text: string): Generator<RegExpExecArray> {
  const nextSlash = finder(text, '/');
  const nextWord = finder(text, /\b[a-z0-9]/);
  const tail = headAt(text, /[a-z0-9][a-z0-9/-]*[a-z0-9]\b/);
  return matchesAt(text, BARE_PATH_RE, from => {
    for (let slash = nextSlash(from); slash !== NONE; slash = nextSlash(slash + 1)) {
      let dir = slash;
      while (dir > from && /[a-z0-9_-]/.test(text[dir - 1]!)) dir--;
      const start = nextWord(dir);
      if (start < slash && tail(slash + 1) !== -1) return start;
    }
    return -1;
  });
}

/** Starts of `[label](target` on one line, where `closes(stop)` accepts the target's end: its `)` or the white space after it. */
function cueLinkStarts(text: string, closes: (stop: number, target: number) => boolean): FindStart {
  const nextClose = finder(text, '](');
  const nextOpen = finder(text, '[');
  const nextLine = finder(text, '\n');
  const nextStop = finder(text, /[)\s]/);
  let line = 0;
  return from => {
    for (let close = nextClose(from); close !== NONE; close = nextClose(close + 1)) {
      while (nextLine(line) < close) line = nextLine(line) + 1;
      const open = nextOpen(Math.max(from, line, text.lastIndexOf(']', close - 1) + 1));
      if (open < close && closes(nextStop(close + 2), close + 2)) return open;
    }
    return -1;
  };
}

/** A markdown link in prose, for relationship cues. Captures: target. */
export const CUE_MD_LINK_RE = /\[[^\]\n]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

export function cueMarkdownLinkMatches(text: string): Generator<RegExpExecArray> {
  const nextInk = finder(text, /\S/);
  const nextQuote = finder(text, '"');
  return matchesAt(text, CUE_MD_LINK_RE, cueLinkStarts(text, (stop, target) => {
    if (stop === target || stop === NONE) return false;
    if (text[stop] === ')') return true;
    const title = nextInk(stop);
    return text[title] === '"' && text[nextQuote(title + 1) + 1] === ')';
  }));
}

/** A `[[target]]` or `[[target|Display]]` in prose, for relationship cues. Captures: target. */
export const CUE_WIKILINK_RE = /\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]/g;

export function cueWikilinkMatches(text: string): Generator<RegExpExecArray> {
  return matchesAt(text, CUE_WIKILINK_RE, wikilinkStarts(text, open => open + 2, /[|\]\n]/, { oneLine: true, emptyDisplay: true }));
}

/** Any link in prose, for blanking links out of a line. */
export const CUE_SPAN_RE = /\[[^\]\n]*\]\([^)\s]*\)|\[\[[^\]\n]*\]\]/g;

export function cueSpanMatches(text: string): Generator<RegExpExecArray> {
  const link = kept(cueLinkStarts(text, stop => text[stop] === ')'));
  const nextOpen = finder(text, '[[');
  const nextClose = finder(text, ']');
  const nextLine = finder(text, '\n');
  const wikilink = kept(from => {
    for (let open = nextOpen(from); open !== NONE; open = nextOpen(open + 1)) {
      const close = nextClose(open + 2);
      if (close === NONE) return -1;
      if (text[close + 1] === ']' && nextLine(open) > close) return open;
    }
    return -1;
  });
  return matchesAt(text, CUE_SPAN_RE, from => {
    const starts = [link(from), wikilink(from)].filter(at => at !== -1);
    return starts.length === 0 ? -1 : Math.min(...starts);
  });
}

/** `Started works_at [[companies/acme]]`: the explicit grammar of a dated line. Captures: verb, relation, wikilink target, link target. */
export const EXPLICIT_CUE_RE = /\b(Started|Ended)\s+([a-z][a-z0-9_]*)\s+(?:\[\[([^\]|\n]+)(?:\|[^\]\n]*)?\]\]|\[[^\]\n]*\]\(([^)\s]+)\))/g;

export function explicitCueMatches(text: string): Generator<RegExpExecArray> {
  const heads = [...text.matchAll(/\b(?:Started|Ended)\s+[a-z][a-z0-9_]*\s+\[/g)];
  const nextClose = finder(text, ']');
  const nextLine = finder(text, '\n');
  const nextStop = finder(text, /[)\s]/);
  let i = 0;
  return matchesAt(text, EXPLICIT_CUE_RE, from => {
    for (; i < heads.length; i++) {
      if (heads[i]!.index < from) continue;
      const open = heads[i]!.index + heads[i]![0].length - 1;
      const close = nextClose(open);
      if (close === NONE) return -1;
      if (nextLine(open) < close) continue;
      if (text[open + 1] === '[' && text[close + 1] === ']' && !/[|\]]/.test(text[open + 2]!)) return heads[i]!.index;
      if (text[close + 1] !== '(') continue;
      const stop = nextStop(close + 2);
      if (stop > close + 2 && text[stop] === ')') return heads[i]!.index;
    }
    return -1;
  });
}
