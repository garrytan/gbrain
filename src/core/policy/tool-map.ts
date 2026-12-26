/**
 * The tool map (three-features plan PR 3, item 9; R2-I, R2-J): which harness tool calls are outside actions, and what
 * the hook extracts from each. An entry maps tool-name globs (`*` matches any run of characters) to a verb, with an
 * optional input matcher (a JSON pointer into the tool input and a regular expression its string must match, so a
 * shell entry gates `gbrain delete --purge` and leaves every other shell command alone) and JSON-pointer extractors for
 * the amount, currency and merchant. A tool no entry matches is unmapped and the hook stays silent.
 *
 * The map is a reserved config key (`policy.tool_map`) holding the entries and the owner's proof bound to their digest,
 * so only the owner changes it (gbrain policy map set|reset, or gbrain policy setup). A missing value is the shipped
 * default; a stored value whose proof does not verify reads as the default plus every stored entry, so an edited record
 * can add gates but never remove one. narrowing_only never writes it. GBrain's own MCP tools (mcp__gbrain__*) are never
 * mapped: dispatch enforces them (dispatch-guard.ts).
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { AGENT_VERBS, isAgentVerb, type AgentVerb } from '../agent-verbs.ts';
import { opError } from '../ops/contract.ts';
import { parseLimit, type PolicyLimit } from './fence.ts';
import { POLICY_HOOK_CUT_STRING } from '../context/policy-hook-ipc.ts';
import type { PolicyQuery } from './evaluate.ts';
import { confirmOnTerminal, confirmRequiredError, OWNER_SESSION_ENFORCE_ROUTE, POLICY_TOOL_MAP_KEY, withOwnerProof, type OwnerProof, type TerminalProbe } from './authority.ts';

export interface ToolMapEntry {
  id: string;
  tools: string[];
  verb: AgentVerb;
  /**
   * The call is mapped only when the string at `pointer` (in the tool input) matches: `words` when one shell segment
   * (split on | ; & and newlines) holds one of the word lists in order, checked in linear time; or an owner's `regex`,
   * which runs on at most MATCH_SCAN_MAX characters (a longer string counts as mapped, so it never fails open).
   */
  match?: { pointer: string; regex?: string; words?: string[][] };
  /** A fixed string the raw hook input must contain for the shell prefilter to start gbrain (required with match). */
  contains?: string;
  amount?: string;
  currency?: string;
  merchant?: string;
}

const SHELL_TOOLS = ['Bash', 'exec', 'shell', 'local_shell'];

/** The shipped default: gbrain's own irreversible shell deletes, and well-known send, spend and publish MCP tools. */
export const DEFAULT_TOOL_MAP: readonly ToolMapEntry[] = [
  { id: 'shell-gbrain-purge', tools: SHELL_TOOLS, verb: 'delete', contains: 'gbrain',
    match: { pointer: '/command', words: [['gbrain', 'delete', '--purge'], ['gbrain', 'purge-deleted'], ['gbrain', 'jobs', 'submit', 'purge']] } },
  { id: 'mcp-send', tools: ['mcp__*__send_email', 'mcp__*__send_message', 'mcp__*__gmail_send*', 'mcp__*__*post_message'], verb: 'send' },
  { id: 'mcp-spend', tools: ['mcp__*__create_payment*', 'mcp__*__purchase*', 'mcp__*__checkout*'], verb: 'spend', amount: '/amount', currency: '/currency', merchant: '/merchant' },
  { id: 'mcp-publish', tools: ['mcp__*__publish_post', 'mcp__*__create_tweet', 'mcp__*__post_tweet'], verb: 'publish' },
];

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GLOB_RE = /^[A-Za-z0-9_.*:-]{1,128}$/;
const POINTER_RE = /^(\/[^/]{1,64}){1,8}$/;
const WORD_RE = /^[^\s|;&]{1,64}$/;
/** The most characters an owner's match regex reads; a longer string counts as mapped. */
export const MATCH_SCAN_MAX = 8192;

/** One shell word as the words matcher compares it: quotes, a leading path and a trailing =value dropped. */
const bareWord = (w: string): string => w.replace(/^['"(]+|['")]+$/g, '').replace(/^.*\//, '').split('=')[0]!;

/**
 * Whether one shell segment of `value` holds one of `lists` as words in order (not necessarily adjacent). Linear. A
 * backslash line continuation joins its lines first. The commands split at | ; & and newlines (once outside quotes, so
 * `gbrain delete "a;b" --purge` stays one command, and once anywhere), and each is read twice: whole (so
 * `gbrain delete "$(cat f)" --purge` is a purge) and cut again at a command substitution, subshell or group (so
 * `echo $(gbrain delete x --purge)` is one too). Every reading only adds matches.
 */
function segmentHasWords(value: string, lists: readonly (readonly string[])[]): boolean {
  const joined = value.replace(/\\\r?\n/g, ' ');
  const unquoted: string[] = [];
  let current = '';
  let quote = '';
  for (const c of joined) {
    if (quote) quote = c === quote ? '' : quote;
    else if (c === '"' || c === "'") quote = c;
    else if ('|;&\n'.includes(c)) { unquoted.push(current); current = ''; continue; }
    current += c;
  }
  for (const segment of [...unquoted, current, ...joined.split(/[|;&\n]/), ...joined.split(/[|;&\n`(){}]/)]) {
    const progress = lists.map(() => 0);
    for (const raw of segment.split(/\s+/)) {
      const word = bareWord(raw);
      for (const [i, list] of lists.entries()) {
        if (word === list[progress[i]!]) progress[i]!++;
        if (progress[i] === list.length) return true;
      }
    }
  }
  return false;
}

/** The first problem with a map someone wrote, or null. */
export function toolMapProblem(entries: unknown): string | null {
  if (!Array.isArray(entries) || entries.length > 200) return 'the map is a list of at most 200 entries';
  const ids = new Set<string>();
  for (const [i, e] of entries.entries()) {
    const at = `entry ${i + 1}`;
    if (!e || typeof e !== 'object') return `${at} is not an object`;
    const x = e as Record<string, unknown>;
    if (typeof x.id !== 'string' || !ID_RE.test(x.id)) return `${at}: id is lowercase letters, digits, - or _ (at most 64)`;
    if (ids.has(x.id)) return `${at}: id ${x.id} appears twice`;
    ids.add(x.id);
    if (!Array.isArray(x.tools) || !x.tools.length || x.tools.some(t => typeof t !== 'string' || !GLOB_RE.test(t))) return `${at}: tools is a list of tool names or globs (letters, digits, _ . : - and *)`;
    if (!isAgentVerb(x.verb)) return `${at}: verb is one of ${AGENT_VERBS.join(', ')}`;
    if (x.match !== undefined) {
      const m = x.match as Record<string, unknown> | null;
      const words = m?.words;
      const wordsOk = Array.isArray(words) && words.length > 0 && words.length <= 16 && words.every(w => Array.isArray(w) && w.length > 0 && w.length <= 8 && w.every(s => typeof s === 'string' && WORD_RE.test(s)));
      if (!m || typeof m.pointer !== 'string' || !POINTER_RE.test(m.pointer) || (m.regex === undefined) === (words === undefined)
        || (m.regex !== undefined && (typeof m.regex !== 'string' || m.regex.length > 512)) || (words !== undefined && !wordsOk)) {
        return `${at}: match is {"pointer": "/field", "words": [["word", ...], ...]} or {"pointer": "/field", "regex": "..."}`;
      }
      // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- compiles the owner's own tool-map regex (at most 512 characters) only to check it parses; it is never run here
      if (typeof m.regex === 'string') try { new RegExp(m.regex); } catch { return `${at}: match.regex does not compile`; }
      if (typeof x.contains !== 'string' || !x.contains || /[\t\n]/.test(x.contains)) return `${at}: an entry with match needs contains (a fixed string its input always contains, such as gbrain)`;
    }
    for (const k of ['amount', 'currency', 'merchant'] as const) if (x[k] !== undefined && (typeof x[k] !== 'string' || !POINTER_RE.test(x[k] as string))) return `${at}: ${k} is a JSON pointer like /amount`;
  }
  return null;
}

export function toolMapDigest(entries: readonly ToolMapEntry[]): string {
  return createHash('sha256').update(`${POLICY_TOOL_MAP_KEY}=${JSON.stringify(entries)}`).digest('hex');
}

export interface ToolMapRead { entries: ToolMapEntry[]; source: 'default' | 'owner'; proof: OwnerProof | null; unverified: boolean }

export async function readToolMap(engine: Pick<BrainEngine, 'getConfig'>): Promise<ToolMapRead> {
  const raw = await engine.getConfig(POLICY_TOOL_MAP_KEY);
  if (raw === null) return { entries: [...DEFAULT_TOOL_MAP], source: 'default', proof: null, unverified: false };
  let stored: { entries?: unknown; proof?: OwnerProof } | null = null;
  try { stored = JSON.parse(raw) as { entries?: unknown; proof?: OwnerProof } | null; } catch { stored = null; } // silent-read-ok: an unreadable record reads unverified below and keeps every default gate
  const entries = stored && !toolMapProblem(stored.entries) ? stored.entries as ToolMapEntry[] : null;
  const proof = stored?.proof;
  if (entries && proof && (proof.method === 'terminal' || proof.method === 'owner_session') && proof.digest === toolMapDigest(entries)) return { entries, source: 'owner', proof, unverified: false };
  const extra = (entries ?? []).filter(e => !DEFAULT_TOOL_MAP.some(d => d.id === e.id));
  return { entries: [...DEFAULT_TOOL_MAP, ...extra], source: 'default', proof: null, unverified: true };
}

/** gbrain policy map set|reset: the owner confirms at the terminal, or `proof` comes from the owner session or setup's one code. */
export async function setToolMap(engine: BrainEngine, entries: ToolMapEntry[], opts: { proof?: (digest: string) => OwnerProof; probe?: TerminalProbe } = {}): Promise<{ status: 'unchanged' | 'changed'; entries: number }> {
  const problem = toolMapProblem(entries);
  if (problem) throw opError('invalid_params', `The tool map cannot be saved: ${problem}. Nothing was changed.`, 'Fix the map file and run gbrain policy map set <file> again; gbrain policy map --json prints the current one.');
  const read = await readToolMap(engine);
  const digest = toolMapDigest(entries);
  if (!read.unverified && toolMapDigest(read.entries) === digest) return { status: 'unchanged', entries: entries.length };
  const argv = ['gbrain', 'policy', 'map', 'set'];
  const proof = opts.proof ? opts.proof(digest)
    : await confirmOnTerminal({ argv, digest, probe: opts.probe, subject: 'tool map change', route: OWNER_SESSION_ENFORCE_ROUTE,
      summary: [`Tool map: ${read.entries.length} → ${entries.length} entries`, ...entries.map(e => `  ${e.id}: ${e.tools.join(', ')} → ${e.verb}${e.match ? ' (when its input matches)' : ''}`)] });
  if (proof.digest !== digest || proof.method === 'narrowing_only') throw confirmRequiredError(argv, { reason: 'declined' }, '', OWNER_SESSION_ENFORCE_ROUTE);
  await withOwnerProof(proof, () => engine.setConfig(POLICY_TOOL_MAP_KEY, JSON.stringify({ entries, proof })));
  return { status: 'changed', entries: entries.length };
}

function globRegex(glob: string): RegExp {
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- the glob is a validated tool-map pattern and every regex metacharacter in it is escaped, so the only operator is .*
  return new RegExp(`^${glob.split('*').map(s => s.replace(/[.+?^$|()[\]{}\\]/g, '\\$&')).join('.*')}$`);
}

function pointerValue(input: unknown, pointer: string): unknown {
  let at: unknown = input;
  for (const raw of pointer.split('/').slice(1)) {
    if (!at || typeof at !== 'object') return undefined;
    // nosemgrep: javascript.lang.security.audit.prototype-pollution.prototype-pollution-loop.prototype-pollution-loop -- a read-only walk down a JSON pointer; it never assigns into any object
    at = (at as Record<string, unknown>)[raw.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return at;
}

function amountOf(input: unknown, e: ToolMapEntry, truncated: boolean): PolicyLimit | undefined {
  const raw = e.amount ? pointerValue(input, e.amount) : undefined;
  if (typeof raw !== 'number' && typeof raw !== 'string') return undefined;
  const currency = e.currency ? pointerValue(input, e.currency) : undefined;
  if (truncated && [raw, currency].some(v => typeof v === 'string' && v.length >= POLICY_HOOK_CUT_STRING)) return undefined;
  return parseLimit(`${raw}${typeof currency === 'string' ? ` ${currency}` : ''}`.trim()) ?? undefined;
}

/** gbrain's own MCP tools are enforced at dispatch, never by the hook. */
export const isGbrainTool = (tool: string): boolean => /^mcp__gbrain[a-z0-9-]*__/i.test(tool);

export interface MappedCall { entry: ToolMapEntry; effect: PolicyQuery; ambiguous?: true }

/**
 * The first entry this call matches, with the effect extracted from its input; null when unmapped. `truncated`: the hook
 * cut long strings out of an input too large to send whole (hookInput), so an entry with an input matcher counts as
 * mapped, never as a miss; when more than one entry covers the tool, the first is returned marked `ambiguous`, since the
 * cut cannot tell which entry the full input matched.
 */
export function matchToolCall(entries: readonly ToolMapEntry[], tool: string, input: unknown, truncated = false): MappedCall | null {
  if (isGbrainTool(tool)) return null;
  for (const entry of entries) {
    if (!entry.tools.some(g => globRegex(g).test(tool))) continue;
    if (entry.match && !truncated) {
      const value = pointerValue(input, entry.match.pointer);
      if (typeof value !== 'string') continue;
      const hit = entry.match.words ? segmentHasWords(value, entry.match.words)
        // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp -- an owner regex from the validated tool map (at most 512 characters), run only on input under MATCH_SCAN_MAX; longer input fails closed
        : value.length > MATCH_SCAN_MAX || new RegExp(entry.match.regex ?? '(?!)').test(value);
      if (!hit) continue;
    }
    const merchant = entry.merchant ? pointerValue(input, entry.merchant) : undefined;
    const amount = amountOf(input, entry, truncated);
    const ambiguous = truncated && entries.filter(e => e.tools.some(g => globRegex(g).test(tool))).length > 1;
    return { entry, effect: { verb: entry.verb, ...(amount ? { amount } : {}), ...(typeof merchant === 'string' && merchant.trim() ? { merchant: merchant.trim().slice(0, 200) } : {}) }, ...(ambiguous ? { ambiguous: true as const } : {}) };
  }
  return null;
}

/** The shell prefilter's lines: a tool glob, a tab, and the fixed string the input must contain (empty for none, and for one that would not stay on its line). */
export function prefilterLines(entries: readonly ToolMapEntry[]): string {
  const hint = (contains: unknown): string => typeof contains === 'string' && !/[\t\r\n]/.test(contains) ? contains : '';
  return entries.flatMap(e => e.tools.map(t => `${t}\t${hint(e.contains)}`)).join('\n') + '\n';
}
