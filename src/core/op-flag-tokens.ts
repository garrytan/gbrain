/**
 * Token predicates shared by the op-command flag parser (`parseOpArgs`) and
 * its pre-dispatch validator (`findUnknownOpFlag`), both in `src/cli.ts`.
 *
 * They live here rather than in cli.ts because the two call sites must never
 * disagree about what a flag swallows: the parser decides what becomes a
 * param, and the validator mirrors that traversal to decide whether a token
 * it skipped was an unknown flag. A predicate defined twice drifts; one
 * defined once and imported cannot.
 */

import type { OperationMeta } from './ops/contract.ts';

/**
 * #4602: the ONE definition of "a literal true/false value token" — parseOpArgs
 * consumes it as a boolean flag's value, and findUnknownOpFlag mirrors the
 * traversal so the token counts as consumed.
 */
export const isBooleanLiteral = (tok: string | undefined): boolean =>
  tok === 'true' || tok === 'false';

export function hasDryRunFlag(args: readonly string[]): boolean {
  return args.some((arg, i) => {
    const flag = /^--dry[-_]?run(?:=(.*))?$/is.exec(arg);
    if (flag === null) return false;
    const explicit = flag[1];
    if (explicit !== undefined) return explicit.toLowerCase() !== 'false' && explicit !== '0';
    return args[i + 1]?.toLowerCase() !== 'false';
  });
}

export type JsonStringArrayParse =
  | { kind: 'array'; items: string[] }
  | { kind: 'malformed' }
  | { kind: 'not_json_array' };

const WIKILINK_PREFIX_RE = /^\[\[[^\[\]"{},]+\]\](?:$|\s*,|\s+[^\s,\[\]])/;
const MALFORMED_JSON_ARRAY_RE =
  /^\[\s*(?:["'{,\[]|(?:null|true|false|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s*(?:[,\]\s]|$))/;

/**
 * True when `trimmed` starts with a single flat closed bracket tag followed by
 * title text (e.g. `[Draft] Q1`, `["Q1"] Report`, `['24] Budget`, `[{TODO}] Fix`),
 * skipping `]` characters inside balanced double-quoted strings so malformed
 * JSON arrays like `["[Draft] Q1",]` are never misclassified as tag titles.
 */
function isClosedBracketTagTitle(trimmed: string): boolean {
  let inDoubleQuote = false;
  let escaped = false;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inDoubleQuote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDoubleQuote = false;
      continue;
    }
    if (ch === '"') inDoubleQuote = true;
    else if (ch === ',' || ch === '[') return false;
    else if (ch === ']') return i > 1 && /^\s+[^\s,\[\]]/.test(trimmed.slice(i + 1));
  }
  return false;
}

/**
 * Shared parser for parameters accepting `anyOf: [string[], string]` (CLI
 * `opStructuredValue` and MCP `parseEntityList`). Distinguishes valid JSON
 * string arrays (`'["a","b"]'`, `'[]'`), malformed or non-string JSON arrays
 * (`'["a"'`, `'["[Draft] Q1",]'`, `'[1e2,"a",]'`, `'[[["a"]]'`, `"['a']"`, `'['`),
 * and literal bracket-tag titles or wikilinks (`'[Draft] Q1, Acme'`,
 * `'["Q1"] Report'`, `"['24] Budget, Acme"`, `'[[2025]], Acme'`).
 */
export function parseJsonStringArray(text: string): JsonStringArrayParse {
  const trimmed = text.trim();
  if (!trimmed.startsWith('[')) return { kind: 'not_json_array' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    if (WIKILINK_PREFIX_RE.test(trimmed) || isClosedBracketTagTitle(trimmed)) {
      return { kind: 'not_json_array' };
    }
    if (trimmed === '[' || MALFORMED_JSON_ARRAY_RE.test(trimmed)) return { kind: 'malformed' };
    return { kind: 'not_json_array' };
  }
  if (!Array.isArray(parsed) || !parsed.every((v): v is string => typeof v === 'string')) {
    return { kind: 'malformed' };
  }
  return { kind: 'array', items: parsed };
}

/**
 * #5700: the ONE definition of "a flag this command knows" — an op-contract
 * param, one of the CLI-locals parseOpArgs/findUnknownOpFlag handle by name
 * (`json`, `dry-run`, `source`, `explain`, `help`), or the `--no-<boolean>`
 * form.
 *
 * parseOpArgs uses it to refuse letting a non-boolean flag swallow such a
 * token as its value: `gbrain put x --content --source default` stored the
 * literal "--source" as the page body, dropped the real --source (so the write
 * landed on an ambient source instead of the requested one) and never read the
 * stdin pipe, because `content` was already set. Flag order alone decided
 * whether the body or the flag won.
 *
 * `--` is excluded: it is the end-of-flags separator, never a value or a flag.
 * A token that merely starts with `--` but names no flag of this command (a
 * markdown body opening with an em-dash, say) is not a known flag and stays a
 * value.
 */
export const isKnownOpFlag = (op: OperationMeta, tok: string | undefined): boolean => {
  if (!tok || !tok.startsWith('--') || tok === '--') return false;
  const eq = tok.indexOf('=');
  if (eq >= 0 && eq <= 2) return false; // `--=x` is junk, not a flag
  const raw = (eq > 2 ? tok.slice(2, eq) : tok.slice(2)).replace(/-/g, '_');
  if (!raw) return false;
  if (raw === 'json' || raw === 'dry_run' || raw === 'source' || raw === 'explain' || raw === 'help') {
    return true;
  }
  if (op.name === 'edit_page' && (raw === 'edits_file' || raw === 'section_file')) return true;
  if (op.params[raw]) return true;
  if (raw.startsWith('no_') && op.params[raw.slice(3)]?.type === 'boolean') return true;
  return false;
};
