/**
 * Mechanical GBrain read-tool and secret-reveal tool detection for experience redaction.
 *
 * Kept separate from schema.ts so lightweight transcript/plugin bundles that only need
 * timestamp helpers or types do not pull OPERATION_MANIFEST into the slim OpenClaw plugin.
 */
import { OPERATION_MANIFEST } from '../operation-manifest.generated.ts';
import { isValidSourceId } from '../source-id.ts';

const BRAIN_SECRET_REVEAL_TOOL_NAMES: ReadonlySet<string> = new Set([
  'reveal_secret',
]);

const BRAIN_CLI_SECRET_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'secrets',
  'creds',
  'reveal-secret',
  'reveal_secret',
]);

const CONTENT_AND_SECRET_READ_OPS: ReadonlySet<string> = new Set([
  'get_page',
  'get_chunks',
  'get_versions',
  'get_raw_data',
  'get_skill',
  'get_skill_asset',
  'list_brain_skillpack',
  'sync_brain_skills',
  'memory_recall',
  'reveal_secret',
  'get_action',
  'ledger_entries',
  'questions_list',
  'questions_status',
  // Legacy / alias names
  'list_skills',
  'chronicle_list',
  'chronicle_get',
  'chronicle_search',
  'open_loops_list',
]);

function buildBrainReadToolNames(): ReadonlySet<string> {
  const names = new Set<string>(CONTENT_AND_SECRET_READ_OPS);
  for (const op of Object.values(OPERATION_MANIFEST)) {
    if (op.name === 'fetch') continue; // 'fetch' is gated on explicit gbrain server prefix so generic web fetch is untouched
    const redaction = op.outputRedaction;
    if (
      redaction === 'retrieval' ||
      (typeof redaction === 'object' && redaction !== null && 'retrieval' in redaction)
    ) {
      names.add(op.name);
    }
  }
  return names;
}

const BRAIN_READ_TOOL_NAMES: ReadonlySet<string> = buildBrainReadToolNames();

function buildBrainCliReadSubcommands(): ReadonlySet<string> {
  const subs = new Set<string>([
    ...BRAIN_CLI_SECRET_SUBCOMMANDS,
    'get', 'fetch', 'find', 'links', 'backlinks', 'timeline', 'conflicts', 'contradictions',
    'trajectory', 'experts', 'anomalies', 'orphans', 'salience', 'list', 'chunks', 'versions',
    'history', 'raw-data', 'takes', 'beliefs', 'transcripts', 'skills', 'skill', 'skill-asset',
    'brain-skillpack', 'chronicle', 'experience', 'synthesize', 'learned', 'at-risk', 'household',
    'profile', 'calibration', 'wanted', 'ontology', 'quarantine', 'code', 'questions', 'ledger',
    'actions', 'orient', 'day', 'on-this-day', 'since', 'last-seen', 'graph', 'graph-query',
    'compile-context', 'edge-proposals', 'memory-proposals', 'whoknows',
    'core', 'loops', 'waiting', 'pages', 'claims',
  ]);
  for (const opName of BRAIN_READ_TOOL_NAMES) {
    subs.add(opName);
    subs.add(opName.replaceAll('_', '-'));
  }
  for (const op of Object.values(OPERATION_MANIFEST)) {
    if (!BRAIN_READ_TOOL_NAMES.has(op.name)) continue;
    const hintName = (op as { cliHints?: { name?: string } }).cliHints?.name;
    if (typeof hintName === 'string' && hintName.trim()) {
      const firstWord = hintName.trim().split(/\s+/)[0]!.toLowerCase();
      if (firstWord) subs.add(firstWord);
    }
  }
  return subs;
}

const BRAIN_CLI_READ_SUBCOMMANDS: ReadonlySet<string> = buildBrainCliReadSubcommands();

const CLI_GLOBAL_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--source', '--source-id', '--brain', '--room', '--wait', '--progress-interval',
  '--profile', '--home', '--config', '--db', '--url', '--token', '--member',
  '--timeout', '--format', '--as', '--seat', '--output', '-o', '-s', '-c', '-b',
]);

const SHELL_NAMES: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const SHELL_WRAPPER_WITH_VALUE: ReadonlySet<string> = new Set(['timeout', 'nice', 'sudo', 'xargs', 'env']);

function tokenizeShellSegment(seg: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < seg.length) {
        const next = seg[i + 1]!;
        if (next === '\n') { i++; continue; }
        if (next === '\r' && seg[i + 2] === '\n') { i += 2; continue; }
        cur += seg[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < seg.length) {
      const next = seg[i + 1]!;
      if (next === '\n') { i++; continue; }
      if (next === '\r' && seg[i + 2] === '\n') { i += 2; continue; }
      cur += seg[++i]!;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}

function isGbrainExecutableToken(tok: string): boolean {
  const norm = tok.replace(/\\/g, '/').toLowerCase();
  const base = norm.slice(norm.lastIndexOf('/') + 1);
  return base === 'gbrain' || base === 'gbrain.exe' || norm.endsWith('/src/cli.ts') || norm === 'src/cli.ts';
}

const REDIRECT_ONLY_RE = /^(?:\d*(?:>>?|<<?|<>|&>|>&\d*|<&\d*))$/;
const REDIRECT_WITH_TARGET_RE = /^(?:\d*(?:>>?|<<?|<>|&>).+)$/;
const RUNTIME_VALUE_FLAGS = new Set(['-c', '--config', '--cwd', '--env-file', '-r', '--preload', '--require', '--conditions', '--tsconfig-override']);

function stripShellWrappers(tokens: string[]): { idx: number; nestedShellScript?: string } {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (t === '(' || t === '{' || t === '!' || t === 'if' || t === 'elif' || t === 'while' || t === 'until' || t === 'do' || t === 'then' || t === 'else') { i++; continue; }
    if (REDIRECT_ONLY_RE.test(t)) {
      i++;
      if (!/[<>]&\d+$/.test(t) && i < tokens.length) i++;
      continue;
    }
    if (REDIRECT_WITH_TARGET_RE.test(t)) { i++; continue; }
    const base = t.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? t.toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    if (base === 'eval') {
      const rest = tokens.slice(i + 1).join(' ').trim();
      return { idx: tokens.length, ...(rest ? { nestedShellScript: rest } : {}) };
    }
    if (base === 'npx' || base === 'bunx' || base === 'command' || base === 'nohup' || base === 'time' || base === 'exec') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const fl = tokens[i]!;
        i++;
        if ((fl === '-p' || fl === '--package') && i < tokens.length) i++;
      }
      continue;
    }
    if (base === 'bun' || base === 'node') {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const fl = tokens[i]!;
        i++;
        if (!fl.includes('=') && RUNTIME_VALUE_FLAGS.has(fl) && i < tokens.length) i++;
      }
      if (tokens[i] === 'run' || tokens[i] === 'x') i++;
      continue;
    }
    if (SHELL_WRAPPER_WITH_VALUE.has(base)) {
      i++;
      if (base === 'timeout' && i < tokens.length && !tokens[i]!.startsWith('-')) { i++; continue; }
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const fl = tokens[i]!;
        if (fl === '--') { i++; break; }
        i++;
        if (base === 'env') {
          const splitEq = fl.indexOf('=');
          if (splitEq > 0 && fl.slice(0, splitEq) === '--split-string') {
            const splitCmd = fl.slice(splitEq + 1).trim();
            if (splitCmd) return { idx: tokens.length, nestedShellScript: splitCmd };
            continue;
          }
          if (fl === '--split-string' || /^-[A-Za-z]*S$/.test(fl)) {
            if (i < tokens.length) {
              const splitCmd = tokens[i]!.trim();
              if (splitCmd) return { idx: tokens.length, nestedShellScript: splitCmd };
              i++;
            }
            continue;
          }
          if (fl.startsWith('-S') && fl.length > 2) {
            const splitCmd = fl.slice(2).trim();
            if (splitCmd) return { idx: tokens.length, nestedShellScript: splitCmd };
            continue;
          }
        }
        if (
          !fl.includes('=') &&
          (fl === '-u' || fl === '-n' || fl === '-I' || fl === '-L' || fl === '-P' || fl === '-d' || fl === '-s' || fl === '-k' || fl === '-C' || fl === '--chdir' || fl === '--unset') &&
          i < tokens.length
        ) {
          i++;
        }
      }
      if (base === 'timeout' && i < tokens.length && !tokens[i]!.startsWith('-')) i++;
      continue;
    }
    if (SHELL_NAMES.has(base)) {
      let j = i + 1;
      while (j < tokens.length && (tokens[j]!.startsWith('-') || tokens[j]!.startsWith('+'))) {
        const fl = tokens[j]!;
        if (fl === '--') { j++; break; }
        j++;
        if (fl === '-o' || fl === '+o' || fl === '-O' || fl === '+O') {
          if (j < tokens.length) j++;
          continue;
        }
        if (/^-[A-Za-z]*c[A-Za-z]*$/.test(fl) && j < tokens.length) {
          return { idx: tokens.length, nestedShellScript: tokens[j] };
        }
      }
      break;
    }
    break;
  }
  return { idx: i };
}

function parseGbrainCliTokens(tokens: string[]): { sub: string; rest: string[] } | null {
  const { idx } = stripShellWrappers(tokens);
  let i = idx;
  if (i >= tokens.length || !isGbrainExecutableToken(tokens[i]!)) return null;
  i++;
  while (i < tokens.length) {
    const tok = tokens[i]!;
    if (tok === '--') { i++; break; }
    if (tok.startsWith('-')) {
      if (tok.includes('=')) { i++; continue; }
      if (CLI_GLOBAL_VALUE_FLAGS.has(tok.toLowerCase())) { i += 2; continue; }
      i++;
      continue;
    }
    break;
  }
  const sub = tokens[i]?.toLowerCase();
  if (!sub) return null;
  return { sub, rest: tokens.slice(i + 1) };
}

const CALL_VALUE_FLAGS = new Set(['--source', '-s', '--source-id', '--brain', '-b']);

function extractCallSubcommandTool(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === '--') return rest[i + 1]?.toLowerCase();
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && CALL_VALUE_FLAGS.has(tok.toLowerCase())) i++;
      continue;
    }
    return tok.toLowerCase();
  }
  return undefined;
}

function isGbrainSecretSubcommand(sub: string, rest: string[]): boolean {
  if (BRAIN_CLI_SECRET_SUBCOMMANDS.has(sub)) return true;
  if (sub === 'call') {
    const op = extractCallSubcommandTool(rest);
    if (!op) return false;
    return BRAIN_SECRET_REVEAL_TOOL_NAMES.has(op) || op.includes('secret') || op.includes('cred');
  }
  return false;
}

const RULES_READ_ACTIONS: ReadonlySet<string> = new Set(['list', 'show', 'get', 'status', 'search']);
const WORKS_READ_ACTIONS: ReadonlySet<string> = new Set(['list', 'transcript', 'show', 'get', 'search', 'read']);
const STORAGE_READ_ACTIONS: ReadonlySet<string> = new Set(['export', 'get', 'find', 'list', 'show', 'cat', 'read']);

function extractFirstPositional(rest: readonly string[]): string | undefined {
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i]!;
    if (tok === '--') return rest[i + 1]?.toLowerCase();
    if (tok.startsWith('-')) {
      if (!tok.includes('=') && CLI_GLOBAL_VALUE_FLAGS.has(tok.toLowerCase())) i++;
      continue;
    }
    return tok.toLowerCase();
  }
  return undefined;
}

function isGbrainReadSubcommand(sub: string, rest: string[]): boolean {
  if (isGbrainSecretSubcommand(sub, rest)) return true;
  if (sub === 'call') {
    const op = extractCallSubcommandTool(rest);
    if (!op) return false;
    return (
      op === 'fetch' ||
      BRAIN_READ_TOOL_NAMES.has(op) ||
      op.startsWith('chronicle_') ||
      op.startsWith('volunteer_') ||
      op.startsWith('code_')
    );
  }
  if (sub === 'rules') {
    const action = extractFirstPositional(rest);
    return action === undefined || RULES_READ_ACTIONS.has(action);
  }
  if (sub === 'works') {
    const action = extractFirstPositional(rest);
    return action === undefined || WORKS_READ_ACTIONS.has(action);
  }
  if (sub === 'storage') {
    const action = extractFirstPositional(rest);
    return action !== undefined && STORAGE_READ_ACTIONS.has(action);
  }
  return BRAIN_CLI_READ_SUBCOMMANDS.has(sub);
}

function segmentInvokesGbrainSecret(tokens: string[], depth = 0): boolean {
  if (depth > 4) return false;
  const { nestedShellScript } = stripShellWrappers(tokens);
  if (nestedShellScript) return commandInvokesGbrainSecret(nestedShellScript, depth + 1);
  const parsed = parseGbrainCliTokens(tokens);
  return parsed !== null && isGbrainSecretSubcommand(parsed.sub, parsed.rest);
}

function commandInvokesGbrainSecret(cmd: string, depth = 0): boolean {
  if (depth > 4) return false;
  if (splitShellSegments(cmd).some((seg) => segmentInvokesGbrainSecret(tokenizeShellSegment(seg), depth))) {
    return true;
  }
  for (const sub of extractCommandSubstitutions(cmd)) {
    if (commandInvokesGbrainSecret(sub, depth + 1)) return true;
  }
  return false;
}

function segmentInvokesGbrainRead(tokens: string[], depth = 0): boolean {
  if (depth > 4) return false;
  const { nestedShellScript } = stripShellWrappers(tokens);
  if (nestedShellScript) return commandInvokesGbrainRead(nestedShellScript, depth + 1);
  const parsed = parseGbrainCliTokens(tokens);
  return parsed !== null && isGbrainReadSubcommand(parsed.sub, parsed.rest);
}

function extractCommandSubstitutions(cmd: string): string[] {
  const subs: string[] = [];
  let inDoubleQuote = false;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = !inDoubleQuote;
      continue;
    }
    if (ch === "'" && !inDoubleQuote) {
      while (++i < cmd.length && cmd[i] !== "'") { /* single-quoted literal */ }
      continue;
    }
    if ((ch === '$' || (!inDoubleQuote && (ch === '<' || ch === '>'))) && cmd[i + 1] === '(') {
      let depth = 1;
      const start = i + 2;
      let j = start;
      let subQuote: '"' | "'" | null = null;
      for (; j < cmd.length && depth > 0; j++) {
        const sj = cmd[j]!;
        if (subQuote === "'") {
          if (sj === "'") subQuote = null;
          continue;
        }
        if (sj === '\\') { j++; continue; }
        if (subQuote === '"') {
          if (sj === '"') subQuote = null;
          continue;
        }
        if (sj === '"' || sj === "'") { subQuote = sj; continue; }
        if (sj === '(') depth++;
        else if (sj === ')') depth--;
      }
      if (depth === 0) {
        subs.push(cmd.slice(start, j - 1));
        i = j - 1;
      }
      continue;
    }
    if (ch === '`') {
      const start = i + 1;
      let j = start;
      while (j < cmd.length && cmd[j] !== '`') {
        if (cmd[j] === '\\') j++;
        j++;
      }
      if (j < cmd.length) {
        subs.push(cmd.slice(start, j));
        i = j;
      }
    }
  }
  return subs;
}

function splitShellSegments(cmd: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) {
        const next = cmd[i + 1]!;
        if (next === '\n') { i++; continue; }
        if (next === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
        cur += ch + cmd[++i]!;
        continue;
      }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) {
      const next = cmd[i + 1]!;
      if (next === '\n') { i++; continue; }
      if (next === '\r' && cmd[i + 2] === '\n') { i += 2; continue; }
      cur += ch + cmd[++i]!;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '|' || ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      if (ch === '|' && cmd[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? cmd[i - 1] : '';
      const next = cmd[i + 1] ?? '';
      if (prev === '>' || prev === '<' || next === '>') {
        cur += ch;
        continue;
      }
      if (cur.trim()) segments.push(cur);
      cur = '';
      if (next === '&') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur);
  return segments;
}

export function commandInvokesGbrainRead(cmd: string, depth = 0): boolean {
  if (depth > 4) return false;
  if (splitShellSegments(cmd).some((seg) => segmentInvokesGbrainRead(tokenizeShellSegment(seg), depth))) {
    return true;
  }
  for (const sub of extractCommandSubstitutions(cmd)) {
    if (commandInvokesGbrainRead(sub, depth + 1)) return true;
  }
  return false;
}

const SLUG_POSITIONAL_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'get', 'get-page', 'get_page', 'fetch', 'entity', 'links', 'get-links', 'get_links',
  'backlinks', 'get-backlinks', 'get_backlinks', 'timeline', 'get-timeline', 'get_timeline',
  'entity-timeline', 'entity_timeline', 'conflicts', 'find-conflicts', 'find_conflicts',
  'chunks', 'get-chunks', 'get_chunks', 'versions', 'get-versions', 'get_versions', 'history',
]);

function extractSourceFlagFromTokens(tokens: readonly string[]): string | undefined {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    const eq = tok.indexOf('=');
    if (eq > 0) {
      const k = tok.slice(0, eq).toLowerCase();
      if (k === '--source' || k === '--source-id') {
        const val = tok.slice(eq + 1).trim();
        if (val && isValidSourceId(val)) return val;
      }
      continue;
    }
    const low = tok.toLowerCase();
    if ((low === '--source' || low === '--source-id' || low === '-s') && i + 1 < tokens.length) {
      const val = tokens[i + 1]!.trim();
      if (val && isValidSourceId(val)) return val;
      i++;
    }
  }
  return undefined;
}

function extractGbrainCliReadSourceFromTokens(tokens: string[], depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const { idx, nestedShellScript } = stripShellWrappers(tokens);
  if (nestedShellScript) {
    return extractGbrainCliReadSource(nestedShellScript, depth + 1);
  }
  const parsed = parseGbrainCliTokens(tokens);
  if (!parsed || !isGbrainReadSubcommand(parsed.sub, parsed.rest)) return undefined;
  const afterSub = extractSourceFlagFromTokens(parsed.rest);
  if (afterSub) return afterSub;
  const beforeSub = extractSourceFlagFromTokens(tokens.slice(idx + 1, tokens.length - parsed.rest.length - 1));
  if (beforeSub) return beforeSub;
  if (parsed.sub === 'call') {
    for (const arg of parsed.rest) {
      if (arg.startsWith('{')) {
        try {
          const obj = JSON.parse(arg) as Record<string, unknown>;
          const raw = typeof obj.source_id === 'string' ? obj.source_id : typeof obj.source === 'string' ? obj.source : undefined;
          if (raw && isValidSourceId(raw.trim())) return raw.trim();
        } catch { /* ignore non-JSON arg */ }
      }
    }
  }
  for (let k = idx - 1; k >= 0; k--) {
    const tok = tokens[k]!;
    if (tok.startsWith('GBRAIN_SOURCE=')) {
      const val = tok.slice('GBRAIN_SOURCE='.length).trim();
      if (val && isValidSourceId(val)) return val;
    }
  }
  return undefined;
}

/** Extract explicit --source / --source-id / -s target from a gbrain CLI read command so cross-source citations remain purgeable. */
export function extractGbrainCliReadSource(cmd: string, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  for (const seg of splitShellSegments(cmd)) {
    const found = extractGbrainCliReadSourceFromTokens(tokenizeShellSegment(seg), depth);
    if (found) return found;
  }
  for (const sub of extractCommandSubstitutions(cmd)) {
    const nested = extractGbrainCliReadSource(sub, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

function normalizeRawToolInput(rawInput: unknown): unknown {
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      } catch { /* keep string */ }
    }
  }
  return rawInput;
}

function extractStringLiteralsFromCode(code: string): string[] {
  const out: string[] = [];
  const maxLiteralLen = 4096;
  const maxLiterals = 256;
  let i = 0;
  while (i < code.length && out.length < maxLiterals) {
    const q = code[i]!;
    if (q === '/' && code[i + 1] === '/') {
      const nl = code.indexOf('\n', i + 2);
      i = nl === -1 ? code.length : nl + 1;
      continue;
    }
    if (q === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (q !== '"' && q !== "'" && q !== '`') {
      i++;
      continue;
    }
    const start = i + 1;
    let j = start;
    let closed = false;
    const limit = Math.min(code.length, start + maxLiteralLen);
    while (j < limit) {
      const ch = code[j]!;
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (q !== '`' && ch === '\n') {
        break;
      }
      if (ch === q) {
        closed = true;
        break;
      }
      j++;
    }
    if (closed) {
      if (j > start) out.push(code.slice(start, j));
      i = j + 1;
    } else {
      i = j < code.length && code[j] === '\n' ? j + 1 : j;
    }
  }
  return out;
}

function codeInvokesGbrainSecret(code: string): boolean {
  if (/\b(?:gbrain[-_.]?io|gbrain)['"\]\s.]*\.?\s*(?:reveal_secret|secrets?\b|creds?\b)/i.test(code)) return true;
  if (/\breveal_secret\s*\(/.test(code)) return true;
  for (const lit of extractStringLiteralsFromCode(code)) {
    if (commandInvokesGbrainSecret(lit)) return true;
  }
  return false;
}

function codeInvokesGbrainRead(code: string): boolean {
  if (codeInvokesGbrainSecret(code)) return true;
  if (/tools\s*(?:\.\s*gbrain|\[\s*['"]gbrain(?:-io)?['"]\s*\])/i.test(code)) return true;
  for (const lit of extractStringLiteralsFromCode(code)) {
    if (commandInvokesGbrainRead(lit)) return true;
  }
  return false;
}

export function inferToolSourceIdFromInput(rawInput: unknown): string | undefined {
  const norm = normalizeRawToolInput(rawInput);
  if (norm && typeof norm === 'object' && !Array.isArray(norm)) {
    const rec = norm as Record<string, unknown>;
    const direct = typeof rec.source_id === 'string' ? rec.source_id : typeof rec.source === 'string' ? rec.source : undefined;
    if (direct && isValidSourceId(direct.trim())) return direct.trim();
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string') {
        const s = extractGbrainCliReadSource(val);
        if (s) return s;
      } else if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        const argv = val as string[];
        const s = extractGbrainCliReadSourceFromTokens(argv) ?? extractGbrainCliReadSource(argv.join(' '));
        if (s) return s;
      }
    }
    return undefined;
  }
  if (typeof norm === 'string') return extractGbrainCliReadSource(norm);
  return undefined;
}

function extractGbrainCliReadSlugFromTokens(tokens: string[], depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const { nestedShellScript } = stripShellWrappers(tokens);
  if (nestedShellScript) {
    return extractGbrainCliReadSlug(nestedShellScript, depth + 1);
  }
  const parsed = parseGbrainCliTokens(tokens);
  if (!parsed || !isGbrainReadSubcommand(parsed.sub, parsed.rest)) return undefined;
  if (parsed.sub === 'call') {
    for (const arg of parsed.rest) {
      if (arg.startsWith('{')) {
        try {
          const obj = JSON.parse(arg) as Record<string, unknown>;
          if (typeof obj.slug === 'string' && obj.slug.trim()) return obj.slug.trim().split('#')[0];
        } catch { /* ignore non-JSON arg */ }
      }
    }
    return undefined;
  }
  if (SLUG_POSITIONAL_SUBCOMMANDS.has(parsed.sub)) {
    for (let i = 0; i < parsed.rest.length; i++) {
      const tok = parsed.rest[i]!;
      if (tok === '--') {
        const next = parsed.rest[i + 1];
        if (next) return next.split('#')[0];
        break;
      }
      if (tok.startsWith('-')) {
        const low = tok.toLowerCase();
        if (!tok.includes('=') && (CLI_GLOBAL_VALUE_FLAGS.has(low) || SLUG_SUBCOMMAND_VALUE_FLAGS.has(low))) i++;
        continue;
      }
      return tok.split('#')[0];
    }
  }
  return undefined;
}

/** Extract the target page slug from a gbrain CLI read command (including bash -c / subshells) so plain-text reads remain purgeable by slug. */
export function extractGbrainCliReadSlug(cmd: string, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  for (const seg of splitShellSegments(cmd)) {
    const found = extractGbrainCliReadSlugFromTokens(tokenizeShellSegment(seg), depth);
    if (found) return found;
  }
  for (const sub of extractCommandSubstitutions(cmd)) {
    const nested = extractGbrainCliReadSlug(sub, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

export function inferToolSlugFromInput(rawInput: unknown): string | undefined {
  const norm = normalizeRawToolInput(rawInput);
  if (typeof norm === 'string') return extractGbrainCliReadSlug(norm);
  if (norm && typeof norm === 'object' && !Array.isArray(norm)) {
    const rec = norm as Record<string, unknown>;
    if (typeof rec.slug === 'string' && rec.slug.trim()) return rec.slug.trim();
    if (typeof rec.page === 'string' && rec.page.trim()) return rec.page.trim();
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string') {
        const slug = extractGbrainCliReadSlug(val);
        if (slug) return slug;
      } else if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        const argv = val as string[];
        const slug = extractGbrainCliReadSlugFromTokens(argv) ?? extractGbrainCliReadSlug(argv.join(' '));
        if (slug) return slug;
      }
    }
  }
  return undefined;
}

export function normalizeToolLeafName(toolName: string): string {
  const trimmed = toolName.trim();
  const byDoubleUnderscore = trimmed.split('__');
  const tail = byDoubleUnderscore[byDoubleUnderscore.length - 1] ?? trimmed;
  const byColon = tail.split(':');
  const afterColon = byColon[byColon.length - 1] ?? tail;
  const bySlash = afterColon.split('/');
  const afterSlash = bySlash[bySlash.length - 1] ?? afterColon;
  const byDot = afterSlash.split('.');
  return (byDot[byDot.length - 1] ?? afterSlash).toLowerCase();
}

const SLUG_SUBCOMMAND_VALUE_FLAGS = new Set([
  '--body', '--around-chunk-id', '--lines', '--revision', '--fields', '--format',
  '--type', '--types', '--since', '--until', '--limit', '--offset', '--match',
  '--by', '--explain-target', '--depth', '--max-chars', '--out', '-o', '--output',
  '--sort', '--filter', '--tag', '--tags', '--status', '--entity', '--section',
  '--context', '--source', '-s', '--source-id', '--brain', '-b',
]);

function hasGbrainServerPrefix(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  return (
    lower.startsWith('mcp__gbrain__') ||
    lower.startsWith('mcp__gbrain-') ||
    lower.startsWith('gbrain:') ||
    lower.startsWith('gbrain.') ||
    lower.startsWith('gbrain-io.') ||
    lower.startsWith('gbrain-io:') ||
    lower.startsWith('gbrain-io/') ||
    lower.startsWith('gbrain-io__')
  );
}

export function isGbrainSecretRevealTool(toolName: string | undefined, rawInput?: unknown): boolean {
  if (toolName) {
    const leaf = normalizeToolLeafName(toolName);
    if (BRAIN_SECRET_REVEAL_TOOL_NAMES.has(leaf)) return true;
    if (hasGbrainServerPrefix(toolName) && (leaf.includes('secret') || leaf.includes('cred'))) {
      return true;
    }
  }
  const norm = normalizeRawToolInput(rawInput);
  if (norm && typeof norm === 'object' && !Array.isArray(norm)) {
    const rec = norm as Record<string, unknown>;
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string' && commandInvokesGbrainSecret(val)) return true;
      if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        if (segmentInvokesGbrainSecret(val as string[]) || commandInvokesGbrainSecret((val as string[]).join(' '))) {
          return true;
        }
      }
    }
    for (const field of ['code', 'script']) {
      const val = rec[field];
      if (typeof val === 'string' && codeInvokesGbrainSecret(val)) return true;
    }
  } else if (typeof norm === 'string' && (commandInvokesGbrainSecret(norm) || codeInvokesGbrainSecret(norm))) {
    return true;
  }
  return false;
}

export function isGbrainReadTool(toolName: string | undefined, rawInput?: unknown): boolean {
  if (isGbrainSecretRevealTool(toolName, rawInput)) return true;
  if (toolName) {
    const leaf = normalizeToolLeafName(toolName);
    if (BRAIN_READ_TOOL_NAMES.has(leaf)) return true;
    if (
      hasGbrainServerPrefix(toolName) &&
      (leaf === 'fetch' || leaf.startsWith('chronicle_') || leaf.startsWith('volunteer_') || leaf.startsWith('code_'))
    ) {
      return true;
    }
  }
  const norm = normalizeRawToolInput(rawInput);
  if (norm && typeof norm === 'object' && !Array.isArray(norm)) {
    const rec = norm as Record<string, unknown>;
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string' && commandInvokesGbrainRead(val)) return true;
      if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        if (segmentInvokesGbrainRead(val as string[]) || commandInvokesGbrainRead((val as string[]).join(' '))) {
          return true;
        }
      }
    }
    for (const field of ['code', 'script']) {
      const val = rec[field];
      if (typeof val === 'string' && codeInvokesGbrainRead(val)) return true;
    }
  } else if (typeof norm === 'string' && (commandInvokesGbrainRead(norm) || codeInvokesGbrainRead(norm))) {
    return true;
  }
  return false;
}
