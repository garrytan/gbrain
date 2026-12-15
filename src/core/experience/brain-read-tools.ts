/**
 * Mechanical GBrain read-tool and secret-reveal tool detection for experience redaction.
 *
 * Kept separate from schema.ts so lightweight transcript/plugin bundles that only need
 * timestamp helpers or types do not pull OPERATION_MANIFEST into the slim OpenClaw plugin.
 */
import { OPERATION_MANIFEST } from '../operation-manifest.generated.ts';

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
    'raw-data', 'takes', 'beliefs', 'transcripts', 'skills', 'chronicle', 'experience',
    'synthesize', 'learned', 'at-risk', 'household', 'profile', 'calibration', 'wanted',
    'ontology', 'quarantine', 'code', 'questions', 'ledger', 'actions',
  ]);
  for (const opName of BRAIN_READ_TOOL_NAMES) {
    subs.add(opName);
    subs.add(opName.replaceAll('_', '-'));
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
        cur += seg[++i]!;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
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

function stripShellWrappers(tokens: string[]): { idx: number; nestedShellScript?: string } {
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i]!;
    const base = t.replace(/\\/g, '/').split('/').pop()?.toLowerCase() ?? t.toLowerCase();
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; }
    if (base === 'npx' || base === 'command' || base === 'nohup' || base === 'time' || base === 'exec') { i++; continue; }
    if (base === 'bun' || base === 'node') {
      i++;
      if (tokens[i] === 'run') i++;
      continue;
    }
    if (SHELL_WRAPPER_WITH_VALUE.has(base)) {
      i++;
      if (base === 'timeout' && i < tokens.length && !tokens[i]!.startsWith('-')) { i++; continue; }
      while (i < tokens.length && tokens[i]!.startsWith('-')) {
        const fl = tokens[i]!;
        i++;
        if ((fl === '-u' || fl === '-n' || fl === '-I' || fl === '-L' || fl === '-P' || fl === '-d' || fl === '-s' || fl === '-k') && i < tokens.length) i++;
      }
      if (base === 'timeout' && i < tokens.length && !tokens[i]!.startsWith('-')) i++;
      continue;
    }
    if (SHELL_NAMES.has(base)) {
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.startsWith('-')) {
        const fl = tokens[j]!;
        j++;
        if ((fl === '-c' || fl === '-lc' || fl === '-ec' || fl === '-ce') && j < tokens.length) {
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

function isGbrainSecretSubcommand(sub: string, rest: string[]): boolean {
  if (BRAIN_CLI_SECRET_SUBCOMMANDS.has(sub)) return true;
  if (sub === 'call') {
    const op = rest.find((t) => !t.startsWith('-'))?.toLowerCase();
    if (!op) return false;
    return BRAIN_SECRET_REVEAL_TOOL_NAMES.has(op) || op.includes('secret') || op.includes('cred');
  }
  return false;
}

function isGbrainReadSubcommand(sub: string, rest: string[]): boolean {
  if (isGbrainSecretSubcommand(sub, rest)) return true;
  if (sub === 'call') {
    const op = rest.find((t) => !t.startsWith('-'))?.toLowerCase();
    if (!op) return false;
    return (
      op === 'fetch' ||
      BRAIN_READ_TOOL_NAMES.has(op) ||
      op.startsWith('chronicle_') ||
      op.startsWith('volunteer_') ||
      op.startsWith('code_')
    );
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
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]!;
    if (ch === "'") {
      while (++i < cmd.length && cmd[i] !== "'") { /* single-quoted literal */ }
      continue;
    }
    if ((ch === '$' || ch === '<' || ch === '>') && cmd[i + 1] === '(') {
      let depth = 1;
      const start = i + 2;
      let j = start;
      for (; j < cmd.length && depth > 0; j++) {
        if (cmd[j] === '\\') { j++; continue; }
        if (cmd[j] === '(') depth++;
        else if (cmd[j] === ')') depth--;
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
      if (ch === '\\' && quote === '"' && i + 1 < cmd.length) { cur += ch + cmd[++i]!; continue; }
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || ch === '|') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      if (ch === '|' && cmd[i + 1] === '|') i++;
      continue;
    }
    if (ch === '&' && cmd[i + 1] === '&') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      i++;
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
  'chunks', 'get-chunks', 'get_chunks', 'versions', 'get-versions', 'get_versions',
]);

/** Extract the target page slug from a gbrain CLI read command (including bash -c / subshells) so plain-text reads remain purgeable by slug. */
export function extractGbrainCliReadSlug(cmd: string, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  for (const seg of splitShellSegments(cmd)) {
    const tokens = tokenizeShellSegment(seg);
    const { nestedShellScript } = stripShellWrappers(tokens);
    if (nestedShellScript) {
      const nested = extractGbrainCliReadSlug(nestedShellScript, depth + 1);
      if (nested) return nested;
      continue;
    }
    const parsed = parseGbrainCliTokens(tokens);
    if (!parsed || !isGbrainReadSubcommand(parsed.sub, parsed.rest)) continue;
    if (parsed.sub === 'call') {
      for (const arg of parsed.rest) {
        if (arg.startsWith('{')) {
          try {
            const obj = JSON.parse(arg) as Record<string, unknown>;
            if (typeof obj.slug === 'string' && obj.slug.trim()) return obj.slug.trim().split('#')[0];
          } catch { /* ignore non-JSON arg */ }
        }
      }
      continue;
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
          if (!tok.includes('=') && CLI_GLOBAL_VALUE_FLAGS.has(tok.toLowerCase())) i++;
          continue;
        }
        return tok.split('#')[0];
      }
    }
  }
  for (const sub of extractCommandSubstitutions(cmd)) {
    const nested = extractGbrainCliReadSlug(sub, depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

export function normalizeToolLeafName(toolName: string): string {
  const trimmed = toolName.trim();
  const byDoubleUnderscore = trimmed.split('__');
  const tail = byDoubleUnderscore[byDoubleUnderscore.length - 1] ?? trimmed;
  const byColon = tail.split(':');
  const byDot = (byColon[byColon.length - 1] ?? tail).split('.');
  return (byDot[byDot.length - 1] ?? tail).toLowerCase();
}

function hasGbrainServerPrefix(toolName: string): boolean {
  const lower = toolName.trim().toLowerCase();
  return lower.startsWith('mcp__gbrain__') || lower.startsWith('mcp__gbrain-') || lower.startsWith('gbrain:') || lower.startsWith('gbrain.');
}

export function isGbrainSecretRevealTool(toolName: string | undefined, rawInput?: unknown): boolean {
  if (toolName) {
    const leaf = normalizeToolLeafName(toolName);
    if (BRAIN_SECRET_REVEAL_TOOL_NAMES.has(leaf)) return true;
    if (hasGbrainServerPrefix(toolName) && (leaf.includes('secret') || leaf.includes('cred'))) {
      return true;
    }
  }
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string' && commandInvokesGbrainSecret(val)) return true;
      if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        if (segmentInvokesGbrainSecret(val as string[]) || commandInvokesGbrainSecret((val as string[]).join(' '))) {
          return true;
        }
      }
    }
  } else if (typeof rawInput === 'string' && commandInvokesGbrainSecret(rawInput)) {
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
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    const rec = rawInput as Record<string, unknown>;
    for (const field of ['command', 'cmd', 'args']) {
      const val = rec[field];
      if (typeof val === 'string' && commandInvokesGbrainRead(val)) return true;
      if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
        if (segmentInvokesGbrainRead(val as string[]) || commandInvokesGbrainRead((val as string[]).join(' '))) {
          return true;
        }
      }
    }
  } else if (typeof rawInput === 'string' && commandInvokesGbrainRead(rawInput)) {
    return true;
  }
  return false;
}
