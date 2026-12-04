#!/usr/bin/env bun
/**
 * CI gate (Prompt 1 E5): runs the literal self-hosted quick-start commands from
 * README.md in a clean, keyless temporary HOME + GBRAIN_HOME against this
 * checkout's CLI and asserts:
 *   1. Every documented self-hosted quick-start command exits 0 with zero API keys.
 *   2. Setup writes both ~/.gbrain and Claude Code MCP/hook config files.
 *   3. Search returns at least one fresh cited search hit from the imported notes.
 *   4. Backlinks returns at least one typed graph edge (not an untyped mention).
 *
 * Commands are parsed directly from README.md so README drift fails CI instead
 * of silently testing stale hardcoded steps. Every command is strictly tokenized
 * with shell metacharacters rejected and executed directly via spawnSync with
 * shell: false (never bash -c); only the global GitHub install line is
 * substituted with a local CLI shim pointing at this checkout's src/cli.ts.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { INSTALL_PIN } from '../src/core/install-ref.ts';

export const DEFAULT_TARGET_SLUG = 'companies/acme';
export const DEFAULT_COMMAND_TIMEOUT_MS = 50_000;
export const UNTYPED_LINK_TYPES = new Set(['', 'mentions', 'mention', 'reference', 'link', 'unknown']);
export const EXPECTED_INSTALL_COMMAND = `bun install -g ${INSTALL_PIN}`;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9/_-]*$/i;
const PLACEHOLDER_TOKEN_RE = /^<[a-z][a-z0-9_-]*>(?=$|\s)/i;
const UNRESOLVED_PLACEHOLDER_RE = /<[a-z][a-z0-9_-]*>/i;
const FORBIDDEN_UNQUOTED_SHELL_RE = /[;|&>`$()\n\r]/;
const FORBIDDEN_ENV_KEY_RE =
  /(API_KEY|ACCESS_KEY|SECRET|TOKEN|DATABASE_URL|GBRAIN_BRAIN_ID|GBRAIN_SOURCE|GBRAIN_EMBEDDING_|GBRAIN_CHAT_|OLLAMA_|LITELLM_|LMSTUDIO_|LLAMA_SERVER_|OPENROUTER_|^PG(?:HOST|PORT|USER|PASSWORD|DATABASE|PASSFILE|SERVICE)$)/i;

const BOOLEAN_SEARCH_FLAGS = new Set([
  '--json',
  '--all-sources',
  '--all-brains',
  '--explain',
  '--quiet',
  '-q',
  '--verbose',
  '-v',
  '--no-expand',
  '--no-rerank',
]);

const BOOLEAN_BACKLINKS_FLAGS = new Set(['--json', '--quiet', '-q', '--verbose', '-v']);

export interface ReadmeQuickstartSpec {
  examplePersonMarkdown: string;
  installCommand: string;
  commands: string[];
  searchQuery: string;
  targetSlug: string;
}

export interface RenderedCommand {
  args: string[];
  executableLine: string;
  codeWithoutComment: string;
}

export interface SearchHitRecord {
  slug?: unknown;
  source_id?: unknown;
  chunk_text?: unknown;
  score?: unknown;
  chunk_id?: unknown;
  stale?: unknown;
  delivered?: {
    chunk_ids?: unknown;
  } | null;
}

export interface CitedSearchHit {
  slug: string;
  source_id: string;
  chunk_text: string;
  score: number;
  chunk_ids: number[];
}

export interface GraphEdgeRecord {
  from_slug?: unknown;
  to_slug?: unknown;
  link_type?: unknown;
  link_source?: unknown;
  context?: unknown;
  origin_field?: unknown;
}

export interface TypedGraphEdge {
  from_slug: string;
  to_slug: string;
  link_type: string;
  link_source: string;
  context: string;
}

export interface QuickstartRunResult {
  commandsRun: string[];
  citedHit: CitedSearchHit;
  typedEdge: TypedGraphEdge;
  elapsedMs: number;
}

export interface QuickstartRunOptions {
  repoRoot?: string;
  readmePath?: string;
  cliExecutable?: string;
  keepTmp?: boolean;
  commandTimeoutMs?: number;
  log?: (line: string) => void;
}

export function extractMarkdownSection(markdown: string, headingLine: string): string {
  const headingMatch = /^(#{1,6})\s+(.+)$/.exec(headingLine.trim());
  if (!headingMatch) {
    throw new Error(`Invalid markdown heading selector: ${headingLine}`);
  }
  const targetLevel = headingMatch[1]!.length;
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let startIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      const open = /^\s*(`{3,}|~{3,})/.exec(line);
      if (open) {
        inFence = true;
        fenceChar = open[1]![0]!;
        fenceLen = open[1]!.length;
        continue;
      }
    } else {
      const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
      if (close && close[1]![0] === fenceChar && close[1]!.length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    if (inFence) continue;

    if (startIdx === -1) {
      if (line.trim() === headingLine.trim()) {
        startIdx = i + 1;
      }
      continue;
    }

    const nextHeading = /^(#{1,6})\s+/.exec(line);
    if (nextHeading && nextHeading[1]!.length <= targetLevel) {
      return lines.slice(startIdx, i).join('\n');
    }
  }

  if (startIdx === -1) {
    throw new Error(`README section "${headingLine}" not found.`);
  }
  return lines.slice(startIdx).join('\n');
}

export function stripDetailsBlocks(section: string): string {
  let result = '';
  let cursor = 0;
  const openRe = /<details\b[^>]*>/gi;
  const closeRe = /<\/details>/gi;

  while (cursor < section.length) {
    openRe.lastIndex = cursor;
    const openMatch = openRe.exec(section);
    if (!openMatch) {
      result += section.slice(cursor);
      break;
    }
    result += section.slice(cursor, openMatch.index);
    closeRe.lastIndex = openMatch.index + openMatch[0].length;
    const closeMatch = closeRe.exec(section);
    if (!closeMatch) {
      throw new Error('Unclosed <details> block in README self-hosted quickstart.');
    }
    cursor = closeMatch.index + closeMatch[0].length;
  }

  if (/<\/details>/i.test(result)) {
    throw new Error('Unexpected closing </details> tag in README self-hosted quickstart.');
  }
  return result;
}

export function extractFencedBlocks(section: string): Array<{ lang: string; body: string }> {
  const lines = section.replace(/\r\n/g, '\n').split('\n');
  const blocks: Array<{ lang: string; body: string }> = [];

  let activeLang: string | null = null;
  let activeChar = '';
  let activeLen = 0;
  let buffer: string[] = [];

  for (const line of lines) {
    if (activeLang === null) {
      const open = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(line);
      if (open) {
        activeChar = open[1]![0]!;
        activeLen = open[1]!.length;
        activeLang = (open[2] ?? '').trim().toLowerCase();
        buffer = [];
      }
      continue;
    }

    const close = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
    if (close && close[1]![0] === activeChar && close[1]!.length >= activeLen) {
      blocks.push({ lang: activeLang, body: buffer.join('\n') });
      activeLang = null;
      activeChar = '';
      activeLen = 0;
      buffer = [];
      continue;
    }

    buffer.push(line);
  }

  if (activeLang !== null) {
    throw new Error(`Unclosed fenced code block (${activeLang || 'plain'}) in README.`);
  }
  return blocks;
}

export function splitShellComment(line: string): { code: string; comment: string } {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]!))) {
      return {
        code: line.slice(0, i).trimEnd(),
        comment: line.slice(i),
      };
    }
  }

  return { code: line.trimEnd(), comment: '' };
}

export function tokenizeGbrainCommand(
  rawCommand: string,
  opts: { allowPlaceholders?: boolean } = {},
): string[] {
  const allowPlaceholders = opts.allowPlaceholders ?? true;
  if (rawCommand.includes('\n') || rawCommand.includes('\r')) {
    throw new Error(`Multiline shell input is not allowed in README command: ${rawCommand}`);
  }

  const { code } = splitShellComment(rawCommand);
  const trimmed = code.trim();
  const tokens: string[] = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;

    if (escaped) {
      if (inDouble && ch !== '"' && ch !== '\\' && ch !== '$' && ch !== '`') {
        current += '\\';
      }
      current += ch;
      hasToken = true;
      escaped = false;
      continue;
    }

    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (inDouble) {
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
        hasToken = true;
        continue;
      }
      if (ch === '`' || ch === '$') {
        throw new Error(`Shell expansion "${ch}" inside double quotes is not allowed in README command: ${rawCommand}`);
      }
      current += ch;
      hasToken = true;
      continue;
    }

    if (ch === '\\') {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    if (ch === '<') {
      const atTokenStart = !hasToken;
      const placeholder = allowPlaceholders && atTokenStart ? PLACEHOLDER_TOKEN_RE.exec(trimmed.slice(i)) : null;
      if (placeholder) {
        tokens.push(placeholder[0]!);
        i += placeholder[0]!.length - 1;
        continue;
      }
      throw new Error(`Shell redirection or metacharacter "<" is not allowed in README command: ${rawCommand}`);
    }

    if (FORBIDDEN_UNQUOTED_SHELL_RE.test(ch)) {
      throw new Error(`Shell operator or metacharacter "${ch}" is not allowed in README command: ${rawCommand}`);
    }

    current += ch;
    hasToken = true;
  }

  if (escaped) {
    throw new Error(`Trailing escape character in README command: ${rawCommand}`);
  }
  if (inSingle || inDouble) {
    throw new Error(`Unterminated quote in README command: ${rawCommand}`);
  }
  if (hasToken) tokens.push(current);

  if (tokens.length === 0 || tokens[0] !== 'gbrain') {
    throw new Error(`Unexpected non-gbrain command in README quickstart: ${rawCommand}`);
  }
  return tokens;
}

function isSearchCommandTokens(tokens: readonly string[]): boolean {
  if (tokens[0] !== 'gbrain') return false;
  if (tokens[1] === 'query') return true;
  return tokens[1] === 'search' && tokens[2] !== 'modes';
}

function isBacklinksCommandTokens(tokens: readonly string[]): boolean {
  return tokens[0] === 'gbrain' && tokens[1] === 'backlinks';
}

function extractPositionalArg(
  tokens: readonly string[],
  booleanFlags: ReadonlySet<string>,
): string | null {
  let afterDoubleDash = false;
  for (let i = 2; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!afterDoubleDash && tok === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && tok.startsWith('-')) {
      if (!booleanFlags.has(tok) && !tok.includes('=') && i + 1 < tokens.length) {
        i++;
      }
      continue;
    }
    if (tok.trim().length > 0) return tok.trim();
  }
  return null;
}

function extractSearchQuery(tokens: readonly string[], rawCommand: string): string {
  const query = extractPositionalArg(tokens, BOOLEAN_SEARCH_FLAGS);
  if (query) return query;
  throw new Error(`Could not extract search query term from README command: ${rawCommand}`);
}

function extractTargetSlug(tokens: readonly string[], comment: string, rawLine: string): string {
  const positional = extractPositionalArg(tokens, BOOLEAN_BACKLINKS_FLAGS);

  let slug = DEFAULT_TARGET_SLUG;
  if (positional && !UNRESOLVED_PLACEHOLDER_RE.test(positional)) {
    slug = positional;
  } else {
    const hint = /\(\s*e\.g\.?\s+([a-z0-9][a-z0-9/_-]*)\s*\)/i.exec(comment);
    if (hint) slug = hint[1]!;
  }

  if (!SAFE_SLUG_RE.test(slug) || slug.includes('..') || slug.startsWith('/') || slug.endsWith('/')) {
    throw new Error(`Unsafe or invalid target slug "${slug}" parsed from README command: ${rawLine}`);
  }
  return slug;
}

export function extractReadmeQuickstart(readmeText: string): ReadmeQuickstartSpec {
  const exampleSection = extractMarkdownSection(readmeText, '## What it looks like');
  const markdownBlock = extractFencedBlocks(exampleSection).find((b) => b.lang === 'markdown' || b.lang === 'md');
  if (!markdownBlock || !markdownBlock.body.trim()) {
    throw new Error('README "## What it looks like" must include a non-empty markdown note example.');
  }
  const examplePersonMarkdown = `${markdownBlock.body.trim()}\n`;
  if (!examplePersonMarkdown.startsWith('---\n') || !examplePersonMarkdown.includes('[[')) {
    throw new Error('README example note must contain YAML frontmatter and a [[wikilink]] to produce typed graph edges.');
  }

  const quickstartSection = extractMarkdownSection(readmeText, '## Quickstart');
  const selfHostedRaw = extractMarkdownSection(quickstartSection, '### Self-hosted');
  const selfHostedPrimary = stripDetailsBlocks(selfHostedRaw);

  const shellBlocks = extractFencedBlocks(selfHostedPrimary).filter((b) => b.lang === 'bash' || b.lang === 'sh');
  if (shellBlocks.length === 0) {
    throw new Error('README "### Self-hosted" has no primary bash quickstart code blocks.');
  }

  const rawLines = shellBlocks
    .flatMap((b) => b.body.split('\n'))
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  if (rawLines.length === 0) {
    throw new Error('README "### Self-hosted" bash blocks contain no executable commands.');
  }

  const installRaw = rawLines[0]!;
  const installCode = splitShellComment(installRaw).code.trim();
  if (/^npm\s+install\b/i.test(installCode)) {
    throw new Error(`README install command uses npm instead of GitHub Bun install: ${installCode}`);
  }
  const normalizedInstall = installCode.replace(/\s+/g, ' ');
  if (normalizedInstall !== EXPECTED_INSTALL_COMMAND) {
    throw new Error(`Unexpected README install command (expected "${EXPECTED_INSTALL_COMMAND}"): ${installCode}`);
  }

  const commands = rawLines.slice(1);
  if (commands.length === 0) {
    throw new Error('README "### Self-hosted" has no quickstart commands after the install line.');
  }

  let hasSetupOrInit = false;
  let hasImport = false;
  let searchEntry: { tokens: string[]; raw: string } | null = null;
  let backlinksEntry: { tokens: string[]; comment: string; raw: string } | null = null;

  for (const raw of commands) {
    const tokens = tokenizeGbrainCommand(raw, { allowPlaceholders: true });
    const { comment } = splitShellComment(raw);

    if (tokens[1] === 'setup' || tokens[1] === 'init') hasSetupOrInit = true;
    if (tokens[1] === 'import') hasImport = true;
    if (isSearchCommandTokens(tokens)) searchEntry = { tokens, raw };
    if (isBacklinksCommandTokens(tokens)) backlinksEntry = { tokens, comment, raw };
  }

  if (!hasSetupOrInit) {
    throw new Error('README quickstart is missing a "gbrain setup" or "gbrain init" command.');
  }
  if (!hasImport) {
    throw new Error('README quickstart is missing a "gbrain import" command.');
  }
  if (!searchEntry) {
    throw new Error('README quickstart is missing a "gbrain search" or "gbrain query" command.');
  }
  if (!backlinksEntry) {
    throw new Error('README quickstart is missing a "gbrain backlinks" command.');
  }

  const searchQuery = extractSearchQuery(searchEntry.tokens, searchEntry.raw);
  const targetSlug = extractTargetSlug(backlinksEntry.tokens, backlinksEntry.comment, backlinksEntry.raw);

  if (!examplePersonMarkdown.includes(`[[${targetSlug}]]`)) {
    throw new Error(
      `README example note does not link to target slug "[[${targetSlug}]]" referenced by the backlinks quickstart command.`,
    );
  }

  return {
    examplePersonMarkdown,
    installCommand: installCode,
    commands,
    searchQuery,
    targetSlug,
  };
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function formatDisplayToken(token: string): string {
  if (/^[a-zA-Z0-9._/@:=-]+$/.test(token)) return token;
  return shellQuote(token);
}

export function renderQuickstartCommand(
  rawCommand: string,
  substitutions: { notesDir: string; targetSlug: string },
): RenderedCommand {
  const { comment } = splitShellComment(rawCommand);
  const rawTokens = tokenizeGbrainCommand(rawCommand, { allowPlaceholders: true });

  const renderedTokens = rawTokens.map((tok) => {
    const substituted = tok
      .replaceAll('<path-to-markdown-folder>', substitutions.notesDir)
      .replaceAll('<slug>', substitutions.targetSlug);
    const unresolved = UNRESOLVED_PLACEHOLDER_RE.exec(substituted);
    if (unresolved) {
      throw new Error(`Unresolved placeholder "${unresolved[0]}" in README command: ${rawCommand}`);
    }
    return substituted;
  });

  const args = renderedTokens.slice(1);
  const codeWithoutComment = renderedTokens.map(formatDisplayToken).join(' ');
  const executableLine = comment ? `${codeWithoutComment} ${comment}` : codeWithoutComment;
  return { args, executableLine, codeWithoutComment };
}

export function buildCleanEnv(opts: {
  cleanHome: string;
  binDir: string;
  tmpDir: string;
  bunDir: string;
}): Record<string, string> {
  const pathEntries = [opts.binDir, opts.bunDir, '/usr/local/bin', '/usr/bin', '/bin'];
  const dedupedPath = [...new Set(pathEntries.filter(Boolean))].join(':');
  return {
    HOME: opts.cleanHome,
    GBRAIN_HOME: opts.cleanHome,
    GBRAIN_SKIP_STARTUP_HOOKS: '1',
    PATH: dedupedPath,
    TMPDIR: opts.tmpDir,
    TERM: 'dumb',
    LC_ALL: 'C.UTF-8',
    LANG: 'C.UTF-8',
  };
}

export function assertKeylessEnv(env: Record<string, string>): void {
  if (!env.HOME || env.HOME !== env.GBRAIN_HOME) {
    throw new Error(`Clean env must set HOME === GBRAIN_HOME (got HOME=${env.HOME ?? 'unset'}, GBRAIN_HOME=${env.GBRAIN_HOME ?? 'unset'}).`);
  }
  const leaked = Object.keys(env).filter((key) => FORBIDDEN_ENV_KEY_RE.test(key));
  if (leaked.length > 0) {
    throw new Error(`Clean keyless env must not carry provider/DB variables: ${leaked.join(', ')}`);
  }
}

export function writeQuickstartNotes(notesDir: string, spec: ReadmeQuickstartSpec): Set<string> {
  const personSlug = 'people/alice';
  const meetingSlug = 'meetings/2026-04-22-pricing';
  if (spec.targetSlug === personSlug || spec.targetSlug === meetingSlug) {
    throw new Error(`Target slug "${spec.targetSlug}" collides with generated quickstart note slug.`);
  }
  const companyPath = join(notesDir, `${spec.targetSlug}.md`);

  mkdirSync(join(notesDir, 'people'), { recursive: true });
  mkdirSync(dirname(companyPath), { recursive: true });
  mkdirSync(join(notesDir, 'meetings'), { recursive: true });

  writeFileSync(join(notesDir, `${personSlug}.md`), spec.examplePersonMarkdown, 'utf8');

  writeFileSync(
    companyPath,
    [
      '---',
      'type: company',
      'title: Acme',
      '---',
      '# Acme',
      '',
      `Acme is a Series B fintech evaluating enterprise ${spec.searchQuery} for a 500-seat rollout.`,
      '',
    ].join('\n'),
    'utf8',
  );

  writeFileSync(
    join(notesDir, `${meetingSlug}.md`),
    [
      '---',
      'type: meeting',
      'title: Acme Enterprise Pricing Review',
      'date: 2026-04-22',
      `company: "[[${spec.targetSlug}]]"`,
      '---',
      '# Acme Enterprise Pricing Review',
      '',
      `Met with [[${personSlug}]] at [[${spec.targetSlug}]] on enterprise ${spec.searchQuery} terms.`,
      'Security review from Alice was due May 1, followed by a 500-seat quote.',
      '',
    ].join('\n'),
    'utf8',
  );

  return new Set([personSlug, spec.targetSlug, meetingSlug]);
}

function extractHitRecords(parsed: unknown): SearchHitRecord[] {
  if (Array.isArray(parsed)) return parsed as SearchHitRecord[];
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.results)) return obj.results as SearchHitRecord[];
    if (Array.isArray(obj.hits)) return obj.hits as SearchHitRecord[];
  }
  throw new Error('Search JSON output is neither an array nor an object with results/hits.');
}

function extractChunkIds(hit: SearchHitRecord): number[] {
  const ids: number[] = [];
  if (typeof hit.chunk_id === 'number' && Number.isInteger(hit.chunk_id) && hit.chunk_id > 0) {
    ids.push(hit.chunk_id);
  }
  const deliveredIds = hit.delivered?.chunk_ids;
  if (Array.isArray(deliveredIds)) {
    for (const id of deliveredIds) {
      if (typeof id === 'number' && Number.isInteger(id) && id > 0 && !ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

export function assertCitedSearchHit(opts: {
  literalStdout: string;
  jsonStdout: string;
  importedSlugs: ReadonlySet<string>;
  searchQuery: string;
}): CitedSearchHit {
  const { literalStdout, jsonStdout, importedSlugs, searchQuery } = opts;
  if (!literalStdout.trim()) {
    throw new Error('Literal README search command produced empty stdout.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStdout);
  } catch (err) {
    throw new Error(`Search --json output is not valid JSON: ${String(err)}`);
  }

  const hits = extractHitRecords(parsed);
  if (hits.length === 0) {
    throw new Error(`Search for "${searchQuery}" returned 0 hits.`);
  }

  const needle = searchQuery.toLowerCase();
  const cited: CitedSearchHit[] = [];
  for (const hit of hits) {
    if (!hit || typeof hit !== 'object') continue;
    const slug = typeof hit.slug === 'string' ? hit.slug.trim() : '';
    const sourceId = typeof hit.source_id === 'string' ? hit.source_id.trim() : '';
    const chunkText = typeof hit.chunk_text === 'string' ? hit.chunk_text.trim() : '';
    const score = typeof hit.score === 'number' ? hit.score : Number.NaN;
    const chunkIds = extractChunkIds(hit);
    if (!importedSlugs.has(slug)) continue;
    if (!sourceId) continue;
    if (!chunkText || !chunkText.toLowerCase().includes(needle)) continue;
    if (!Number.isFinite(score) || score <= 0) continue;
    if (chunkIds.length === 0) continue;
    if (hit.stale) continue;
    cited.push({ slug, source_id: sourceId, chunk_text: chunkText, score, chunk_ids: chunkIds });
  }

  if (cited.length === 0) {
    const summary = hits
      .map(
        (h) =>
          `slug=${String(h?.slug)} source=${String(h?.source_id)} score=${String(h?.score)} stale=${JSON.stringify(h?.stale)}`,
      )
      .join('; ');
    throw new Error(`No cited search hit matched imported notes for "${searchQuery}". Observed hits: [${summary}]`);
  }

  const surfacedInLiteral = cited.find((hit) => literalStdout.includes(hit.slug));
  if (!surfacedInLiteral) {
    throw new Error(
      `Literal README search output did not cite any matching imported slug (${cited.map((h) => h.slug).join(', ')}).`,
    );
  }

  return surfacedInLiteral;
}

function extractEdgeRecords(parsed: unknown): GraphEdgeRecord[] {
  if (Array.isArray(parsed)) return parsed as GraphEdgeRecord[];
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.backlinks)) return obj.backlinks as GraphEdgeRecord[];
    if (Array.isArray(obj.links)) return obj.links as GraphEdgeRecord[];
    if (Array.isArray(obj.edges)) return obj.edges as GraphEdgeRecord[];
  }
  throw new Error('Backlinks JSON output is neither an array nor an object with backlinks/links/edges.');
}

export function assertTypedGraphEdge(opts: {
  literalStdout: string;
  jsonStdout: string;
  importedSlugs: ReadonlySet<string>;
  targetSlug: string;
}): TypedGraphEdge {
  const { literalStdout, jsonStdout, importedSlugs, targetSlug } = opts;
  if (!literalStdout.trim()) {
    throw new Error(`Literal README backlinks command for "${targetSlug}" produced empty stdout.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStdout);
  } catch (err) {
    throw new Error(`Backlinks --json output is not valid JSON: ${String(err)}`);
  }

  const edges = extractEdgeRecords(parsed);
  if (edges.length === 0) {
    throw new Error(`Backlinks for "${targetSlug}" returned 0 edges.`);
  }

  const typedEdges: TypedGraphEdge[] = [];
  for (const edge of edges) {
    if (!edge || typeof edge !== 'object') continue;
    const fromSlug = typeof edge.from_slug === 'string' ? edge.from_slug.trim() : '';
    const toSlug = typeof edge.to_slug === 'string' ? edge.to_slug.trim() : '';
    const linkType = typeof edge.link_type === 'string' ? edge.link_type.trim() : '';
    const linkSource = typeof edge.link_source === 'string' ? edge.link_source.trim() : 'unknown';
    const context = typeof edge.context === 'string' ? edge.context.trim() : '';
    if (!importedSlugs.has(fromSlug) || toSlug !== targetSlug) continue;
    if (UNTYPED_LINK_TYPES.has(linkType.toLowerCase())) continue;
    if (!context) continue;
    typedEdges.push({
      from_slug: fromSlug,
      to_slug: toSlug,
      link_type: linkType,
      link_source: linkSource,
      context,
    });
  }

  if (typedEdges.length === 0) {
    const summary = edges
      .map((e) => `${String(e?.from_slug)} --[${String(e?.link_type)}]--> ${String(e?.to_slug)} (${String(e?.link_source)})`)
      .join('; ');
    throw new Error(
      `Expected at least one typed graph edge targeting "${targetSlug}" (not untyped mentions). Observed edges: [${summary}]`,
    );
  }

  const surfacedInLiteral = typedEdges.find(
    (edge) => literalStdout.includes(edge.from_slug) && literalStdout.includes(edge.link_type),
  );
  if (!surfacedInLiteral) {
    throw new Error(
      `Literal README graph output did not include a typed edge's source slug and link_type (${typedEdges.map((e) => `${e.from_slug}->${e.to_slug}:${e.link_type}`).join(', ')}).`,
    );
  }

  return surfacedInLiteral;
}

function assertClaudeCodeWiring(cleanHome: string, commandLabel: string): void {
  const claudeJsonPath = join(cleanHome, '.claude.json');
  if (!existsSync(claudeJsonPath)) {
    throw new Error(`Expected Claude Code MCP config at ${claudeJsonPath} after "${commandLabel}".`);
  }
  let claudeJson: { mcpServers?: { gbrain?: { command?: unknown } } };
  try {
    claudeJson = JSON.parse(readFileSync(claudeJsonPath, 'utf8'));
  } catch (err) {
    throw new Error(`Claude Code MCP config at ${claudeJsonPath} is not valid JSON: ${String(err)}`);
  }
  const gbrainCmd = claudeJson?.mcpServers?.gbrain?.command;
  if (typeof gbrainCmd !== 'string' || gbrainCmd.trim().length === 0) {
    throw new Error(`Expected mcpServers.gbrain.command in ${claudeJsonPath} after "${commandLabel}".`);
  }

  const settingsPath = join(cleanHome, '.claude', 'settings.json');
  if (!existsSync(settingsPath)) {
    throw new Error(`Expected Claude Code hooks config at ${settingsPath} after "${commandLabel}".`);
  }
  let settingsJson: { hooks?: Record<string, unknown> };
  try {
    settingsJson = JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch (err) {
    throw new Error(`Claude Code hooks config at ${settingsPath} is not valid JSON: ${String(err)}`);
  }
  if (!settingsJson?.hooks || typeof settingsJson.hooks !== 'object' || Object.keys(settingsJson.hooks).length === 0) {
    throw new Error(`Expected non-empty hooks object in ${settingsPath} after "${commandLabel}".`);
  }
}

function hasJsonOption(args: readonly string[]): boolean {
  const ddIdx = args.indexOf('--');
  const optSlice = ddIdx === -1 ? args : args.slice(0, ddIdx);
  return optSlice.includes('--json');
}

function withJsonOption(args: readonly string[]): string[] {
  const ddIdx = args.indexOf('--');
  if (ddIdx === -1) return [...args, '--json'];
  return [...args.slice(0, ddIdx), '--json', ...args.slice(ddIdx)];
}

function runGbrainCommand(
  shimPath: string,
  args: readonly string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number; label: string },
): { stdout: string; stderr: string; durationMs: number } {
  const started = Date.now();
  const proc = spawnSync(shimPath, [...args], {
    cwd: opts.cwd,
    env: opts.env,
    encoding: 'utf8',
    shell: false,
    timeout: opts.timeoutMs,
    maxBuffer: 10 * 1024 * 1024,
  });
  const durationMs = Date.now() - started;

  if (proc.error) {
    const code = (proc.error as NodeJS.ErrnoException).code;
    throw new Error(
      `Command failed (${code ?? proc.error.message}) after ${durationMs}ms: ${opts.label}\nstdout:\n${proc.stdout ?? ''}\nstderr:\n${proc.stderr ?? ''}`,
    );
  }
  if (proc.signal) {
    throw new Error(
      `Command terminated by signal ${proc.signal} after ${durationMs}ms: ${opts.label}\nstdout:\n${proc.stdout ?? ''}\nstderr:\n${proc.stderr ?? ''}`,
    );
  }
  if (proc.status !== 0) {
    throw new Error(
      `Command exited ${proc.status} after ${durationMs}ms: ${opts.label}\nstdout:\n${proc.stdout ?? ''}\nstderr:\n${proc.stderr ?? ''}`,
    );
  }

  return {
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
    durationMs,
  };
}

export async function runReadmeQuickstart(opts: QuickstartRunOptions = {}): Promise<QuickstartRunResult> {
  const started = Date.now();
  const repoRoot = resolve(opts.repoRoot ?? join(import.meta.dir, '..'));
  const readmePath = opts.readmePath ?? join(repoRoot, 'README.md');
  const timeoutMs = opts.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const log = opts.log ?? ((line: string) => console.log(line));

  const readmeText = readFileSync(readmePath, 'utf8');
  const spec = extractReadmeQuickstart(readmeText);

  const workDir = mkdtempSync(join(tmpdir(), 'gbrain-qs-'));
  try {
    const cleanHome = join(workDir, 'home');
    const tmpDir = join(workDir, 'tmp');
    const binDir = join(workDir, 'bin');
    const notesDir = join(workDir, 'notes');

    mkdirSync(cleanHome, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });

    const shimPath = join(binDir, 'gbrain');
    const resolvedCli = opts.cliExecutable ? resolve(opts.cliExecutable) : null;
    const shimBody = resolvedCli
      ? `#!/bin/sh\nexec ${shellQuote(resolvedCli)} "$@"\n`
      : `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(join(repoRoot, 'src', 'cli.ts'))} "$@"\n`;
    writeFileSync(shimPath, shimBody, 'utf8');
    chmodSync(shimPath, 0o755);

    const cleanEnv = buildCleanEnv({
      cleanHome,
      binDir,
      tmpDir,
      bunDir: dirname(process.execPath),
    });
    assertKeylessEnv(cleanEnv);

    log(`[readme-quickstart] install line verified from README: ${spec.installCommand}`);
    log(`[readme-quickstart] clean keyless HOME=${cleanHome} (local checkout CLI shim active)`);

    const importedSlugs = writeQuickstartNotes(notesDir, spec);
    const commandsRun: string[] = [];
    let citedHit: CitedSearchHit | null = null;
    let typedEdge: TypedGraphEdge | null = null;

    for (const rawCommand of spec.commands) {
      const { args, codeWithoutComment } = renderQuickstartCommand(rawCommand, {
        notesDir,
        targetSlug: spec.targetSlug,
      });
      const fullTokens = ['gbrain', ...args];
      log(`[readme-quickstart] $ ${codeWithoutComment}`);
      const res = runGbrainCommand(shimPath, args, {
        cwd: workDir,
        env: cleanEnv,
        timeoutMs,
        label: codeWithoutComment,
      });
      commandsRun.push(codeWithoutComment);

      if (args[0] === '--version') {
        if (!/^gbrain\s+\d+\.\d+\.\d+/m.test(res.stdout)) {
          throw new Error(`gbrain --version did not print a version string: ${res.stdout.trim()}`);
        }
      } else if (args[0] === 'setup' || args[0] === 'init') {
        const brainDir = join(cleanHome, '.gbrain');
        if (!existsSync(brainDir)) {
          throw new Error(`Expected clean HOME brain directory at ${brainDir} after "${codeWithoutComment}".`);
        }
        if (args[0] === 'setup' && args[1] === 'claude-code' && !args.includes('--instructions-only')) {
          assertClaudeCodeWiring(cleanHome, codeWithoutComment);
        }
      } else if (args[0] === 'sources' && args[1] === 'demo') {
        if (!res.stdout.includes('Sources:')) {
          throw new Error(`Expected cited Sources output from "${codeWithoutComment}", got:\n${res.stdout}`);
        }
      } else if (isSearchCommandTokens(fullTokens)) {
        const jsonStdout = hasJsonOption(args)
          ? res.stdout
          : runGbrainCommand(shimPath, withJsonOption(args), {
              cwd: workDir,
              env: cleanEnv,
              timeoutMs,
              label: `${codeWithoutComment} --json`,
            }).stdout;
        const cmdQuery = extractSearchQuery(fullTokens, codeWithoutComment);
        citedHit = assertCitedSearchHit({
          literalStdout: res.stdout,
          jsonStdout,
          importedSlugs,
          searchQuery: cmdQuery,
        });
      } else if (isBacklinksCommandTokens(fullTokens)) {
        const jsonStdout = hasJsonOption(args)
          ? res.stdout
          : runGbrainCommand(shimPath, withJsonOption(args), {
              cwd: workDir,
              env: cleanEnv,
              timeoutMs,
              label: `${codeWithoutComment} --json`,
            }).stdout;
        const cmdTargetSlug = extractTargetSlug(fullTokens, '', codeWithoutComment);
        typedEdge = assertTypedGraphEdge({
          literalStdout: res.stdout,
          jsonStdout,
          importedSlugs,
          targetSlug: cmdTargetSlug,
        });
      }
    }

    if (!citedHit) {
      throw new Error('README quickstart finished without verifying a cited search hit.');
    }
    if (!typedEdge) {
      throw new Error('README quickstart finished without verifying a typed graph edge.');
    }

    const elapsedMs = Date.now() - started;
    log(
      `[readme-quickstart] PASS: ${commandsRun.length} README commands succeeded in clean keyless HOME | ` +
        `cited hit: ${citedHit.slug} (score=${citedHit.score.toFixed(4)}, source=${citedHit.source_id}) | ` +
        `typed edge: ${typedEdge.from_slug} --[${typedEdge.link_type}]--> ${typedEdge.to_slug} (${typedEdge.link_source}) | ` +
        `${(elapsedMs / 1000).toFixed(1)}s`,
    );

    return { commandsRun, citedHit, typedEdge, elapsedMs };
  } finally {
    if (!opts.keepTmp) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

if (import.meta.main) {
  const keepTmp = process.argv.includes('--keep-tmp');
  try {
    await runReadmeQuickstart({ keepTmp });
  } catch (err) {
    console.error(`[readme-quickstart] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
