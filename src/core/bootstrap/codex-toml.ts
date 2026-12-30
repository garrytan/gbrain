/**
 * codex-toml.ts — managed marker-block writer for Codex's config.toml
 * (#4043, the fired CX2-17 revisit; see TARGETS['codex-2026-08'] in
 * host-specs.ts for the verified format assumptions).
 *
 * Why a direct writer exists at all: `codex mcp add` cannot express an
 * inline credential (only `--bearer-token-env-var`, which reintroduces
 * the shell-profile dependency framework-spawned codex lacks), so the
 * harness lane owns exactly one `[mcp_servers.<name>]` table between two
 * full-line comment markers. Everything outside the markers survives
 * byte-for-byte. The credential is emitted as
 * `http_headers = { Authorization = "Bearer <token>" }` — codex-cli >=0.149
 * rejects an inline `bearer_token` for streamable_http AT CONFIG LOAD
 * (bricking every codex session, #4574), while the http_headers inline-table
 * shape loads on 0.147.x AND 0.149.x (reporter probe in #4574).
 *
 * Safety invariants [C10 + adversarial-verify corrections]:
 * - Foreign-server detection parses the file (Bun.TOML.parse) with our block
 *   stripped — a header-only regex false-negatives inline tables, dotted
 *   keys, and quoted headers, and a duplicate table definition is a HARD
 *   TOML parse error that bricks codex outright.
 * - Rewrites REMOVE the old block and RE-ANCHOR at EOF (refusing on trailing
 *   content would let any later legitimate codex write permanently block
 *   update/removal; at EOF our table can never absorb someone else's keys).
 * - The rendered output is parse-validated BEFORE rename, and our table's
 *   keys are asserted to be exactly what we wrote; on any failure the
 *   original file is kept.
 * - Only gbrain's own server is replaced or removed, found by its name and
 *   shape. Codex writes new tables above our end marker (#13410), so every
 *   other table between the markers is the user's: it is moved out of the
 *   block and kept. Settings added to gbrain's server are carried over.
 * - Exactly one begin/end pair, in order, full-line match — anything else is
 *   a hand-edit; refuse rather than guess.
 * - Secrets hygiene: tmp file created 0600 with a random suffix, the target
 *   is chmod'd 0600 (it carries a bearer token), and the .bak is chmod'd
 *   0600 (on re-runs it carries the PREVIOUS token).
 * - CRLF configs are scanned with `\r` stripped and re-emitted with their
 *   dominant EOL; a missing trailing newline is repaired before append so a
 *   marker can never glue onto the last line (the run-2 duplicate-append
 *   brick).
 */

import { chmodSync, copyFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { atomicWriteTextFile } from './atomic-write.ts';
import { CODEX_TOML_BLOCK_BEGIN, CODEX_TOML_BLOCK_END } from './host-specs.ts';

export type CodexHttpServerBlock =
  | {
      /** MCP server name — bare-key charset only (goes into a table header). */
      name: string;
      /** Streamable-HTTP MCP endpoint url (normalized upstream). */
      url: string;
      /** Bearer token written inline as `http_headers.Authorization` (the whole
       * point of the direct writer; codex-cli >=0.149 rejects `bearer_token`). */
      bearerToken: string;
      headersHelper?: undefined;
    }
  | {
      /** MCP server name — bare-key charset only (goes into a table header). */
      name: string;
      /** Streamable-HTTP MCP endpoint url (normalized upstream). */
      url: string;
      /** Local shell command emitted as `http_headers_helper` (prints JSON headers on stdout; no inline token). */
      headersHelper: string;
      bearerToken?: undefined;
    };

export interface WriteCodexBlockResult {
  configPath: string;
  /** True when a prior managed block was replaced (idempotent re-run). */
  replacedPrior: boolean;
  backupPath: string | null;
  notes: string[];
}

export interface RemoveCodexBlockResult {
  configPath: string;
  removed: boolean;
  backupPath: string | null;
  notes: string[];
}

/** Escape a value for a TOML basic string. */
export function tomlString(value: string): string {
  if (/[\n\r\0\t]/.test(value)) {
    throw new Error('control characters are not allowed in codex config values');
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function assertBareKeyName(name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) {
    throw new Error(
      `MCP server name "${name}" is not a bare TOML key ([A-Za-z0-9_-]+) — pick a simpler --name`,
    );
  }
}

interface BlockSpan {
  /** Line index of the begin marker, or -1 when absent. */
  begin: number;
  /** Line index of the end marker, or -1 when absent. */
  end: number;
}

/**
 * Locate the managed block in \n-normalized lines. Throws on marker
 * anomalies (duplicates, out of order, one without the other) — those are
 * hand-edits we must not guess through.
 */
function findBlock(lines: string[]): BlockSpan {
  const begins: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, i) => {
    if (line === CODEX_TOML_BLOCK_BEGIN) begins.push(i);
    if (line === CODEX_TOML_BLOCK_END) ends.push(i);
  });
  if (begins.length === 0 && ends.length === 0) return { begin: -1, end: -1 };
  if (begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) {
    throw new Error(
      `the gbrain-managed block markers in this config.toml are damaged ` +
        `(${begins.length} begin / ${ends.length} end${begins.length === 1 && ends.length === 1 ? ', out of order' : ''}) — ` +
        `the file was hand-edited inside the managed region. Fix the markers (or delete the whole block) and re-run.`,
    );
  }
  return { begin: begins[0], end: ends[0] };
}

/** `lines` without gbrain's server, which `find` names from the lines between the markers (null: none of them is gbrain's), and that server's table. */
function stripBlock(lines: string[], find: (inside: string[]) => string | null): { remainder: string[]; hadBlock: boolean; own: Record<string, unknown> | undefined } {
  const span = findBlock(lines);
  if (span.begin === -1) return { remainder: lines, hadBlock: false, own: undefined };
  const inside = lines.slice(span.begin + 1, span.end);
  const name = find(inside);
  const servers = parseInside(inside).mcp_servers;
  return {
    remainder: withoutManagedSpan(lines, span.begin, span.end, name === null ? [] : [['mcp_servers', name]]),
    hadBlock: true,
    own: name === null ? undefined : (servers as Record<string, Record<string, unknown>>)[name],
  };
}

const MIXED_BLOCK = 'Nothing was changed: move them outside the two gbrain marker lines and re-run.';

/** The parsed tables between two marker lines. */
export function parseInside(inside: string[]): Record<string, unknown> {
  try {
    return parseToml(inside.join('\n'));
  } catch {
    throw new Error(`config.toml has settings inside the gbrain-managed block that gbrain cannot read. ${MIXED_BLOCK}`);
  }
}

/** Whether a server table is the kind gbrain writes: a URL with an Authorization header, inline or from a helper. */
const isGbrainShaped = (server: unknown): boolean =>
  isTable(server) && server.command === undefined && typeof server.url === 'string' && AUTH_KEYS.some((key) => server[key] !== undefined);
const AUTH_KEYS = ['http_headers', 'http_headers_helper', 'bearer_token'];

/** `name` when the block holds gbrain's server under that name, or what Codex left of it: the settings of its tools. */
function ownServer(inside: string[], name: string): string | null {
  const servers = parseInside(inside).mcp_servers;
  const server = isTable(servers) ? servers[name] : undefined;
  return isGbrainShaped(server) || (isTable(server) && Object.keys(server).join(',') === 'tools') ? name : null;
}

/**
 * The server in the block that a write or removal of `name` replaces. gbrain's server can be gone while its markers still
 * enclose the user's (#13410), so another name counts only with the URL being written, which is a rename. A server that
 * could be gbrain's under an old name or the user's is an error: deleting it could lose the user's, keeping it an old token.
 * That also holds when all the block has under `name` is tool settings.
 */
function serverToReplace(inside: string[], name: string, url?: string): string | null {
  const servers = parseInside(inside).mcp_servers;
  if (!isTable(servers)) return null;
  const own = ownServer(inside, name);
  if (servers[name] !== undefined && (own === null || isGbrainShaped(servers[name]))) return own;
  const candidates = Object.keys(servers).filter((other) => isGbrainShaped(servers[other]));
  const renamed = candidates.filter((other) => (servers[other] as { url: string }).url === url);
  if (own === null && renamed.length === 1) return renamed[0]!;
  if (candidates.length === 0) return own;
  throw new Error(
    `the gbrain-managed block in config.toml has no complete server named ${name}, and ${candidates.join(', ')} could be yours or gbrain's under an old name. ` +
      `Nothing was changed: remove it (codex mcp remove <name>) if it is gbrain's, or move it outside the two gbrain marker lines, and re-run.`,
  );
}

/** `lines` without the managed block from marker line `begin` to marker line `end`, keeping every table inside it that is not at an `own` path. */
export function withoutManagedSpan(lines: string[], begin: number, end: number, own: string[][]): string[] {
  const before = lines.slice(0, begin);
  const kept = userTablesInside(lines.slice(begin + 1, end), own);
  const separator = kept.length > 0 && before.length > 0 && before[before.length - 1]!.trim() !== '' ? [''] : [];
  return [...before, ...separator, ...kept, ...lines.slice(end + 1)];
}

/**
 * The lines of a managed block that are not gbrain's (#13410). Codex adds a table after its last sibling and leaves comments
 * where they are, so what the user adds lands above our end marker. Tables at the `own` paths, with their subtables, are
 * gbrain's; every other one is the user's and is kept as written, with the comments above it. Throws when that split would
 * lose or change a setting.
 */
function userTablesInside(inside: string[], own: string[][]): string[] {
  const parses = (count: number): boolean => { try { parseToml(inside.slice(0, count).join('\n')); return true; } catch { return false; } };
  // Text up to a real header parses; text that ends inside a multi-line string or array does not.
  const headers = inside.flatMap((line, i) => (/^\s*\[/.test(line) && parses(i) && parses(i + 1) ? [i] : []));
  const withComments = (from: number): number => {
    while (from > 0 && /^\s*(#.*)?$/.test(inside[from - 1]!)) from--;
    return from;
  };
  const kept: string[] = [];
  headers.forEach((start, n) => {
    const next = headers[n + 1];
    const path = headerPath(inside[start]!);
    const isOwn = path !== null && own.some((segs) => segs.every((seg, i) => path[i] === seg));
    const end = next === undefined ? inside.length : withComments(next);
    if (!isOwn) kept.push(...inside.slice(withComments(start), end));
    else if (next === undefined) kept.push(...inside.slice(withComments(end)));
  });
  while (kept.length > 0 && kept[0]!.trim() === '') kept.shift();
  let same = false;
  try {
    const expected = own.reduce(withoutPath, parseToml(inside.join('\n')));
    same = canonicalJson(parseToml(kept.join('\n'))) === canonicalJson(expected);
  } catch { /* not the same */ }
  if (!same) throw new Error(`config.toml has settings inside the gbrain-managed block that gbrain cannot separate from its own. ${MIXED_BLOCK}`);
  return kept;
}

/** The key path a `[table]` or `[[table]]` header line opens, or null when it cannot be read. */
function headerPath(line: string): string[] | null {
  const path: string[] = [];
  try {
    let node: unknown = parseToml(line);
    for (;;) {
      if (Array.isArray(node)) node = node[0];
      if (!isTable(node) || Object.keys(node).length === 0) return path.length > 0 ? path : null;
      const key = Object.keys(node)[0]!;
      path.push(key);
      node = node[key]; // nosemgrep: javascript.lang.security.audit.prototype-pollution.prototype-pollution-loop.prototype-pollution-loop -- reads one parsed header line to find its key path; nothing is assigned into the object.
    }
  } catch {
    return null;
  }
}

function parseToml(text: string): Record<string, unknown> {
  // Bun.TOML is available in this runtime (no dependency added).
  const parsed = (Bun as unknown as { TOML: { parse(t: string): unknown } }).TOML.parse(text);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('config.toml did not parse to a table');
  }
  return parsed as Record<string, unknown>;
}

/**
 * True when `[mcp_servers.<name>]` is defined OUTSIDE our managed block, in
 * ANY toml spelling (header, inline table, dotted key, quoted header,
 * array-of-tables). Throws when the surrounding config does not parse —
 * appending to a broken file could only deepen the damage.
 */
export function detectForeignCodexServer(configText: string, name: string): boolean {
  const server = outsideServer(configText, name);
  return server !== undefined && !isToolsOnly(server);
}

/** `mcp_servers.<name>` as defined outside our managed block, or undefined. */
function outsideServer(configText: string, name: string): unknown {
  const { remainder } = stripBlock(configText.replace(/\r\n/g, '\n').split('\n'), (inside) => ownServer(inside, name));
  const servers = parseToml(remainder.join('\n')).mcp_servers;
  return isTable(servers) ? servers[name] : undefined;
}

/**
 * Codex's per-tool settings for a server (`[mcp_servers.<name>.tools.<tool>]`,
 * e.g. `approval_mode = "approve"` from "always allow", #6799): tool name to
 * scalar settings. Null for any other shape, which stays a foreign edit.
 */
export type CodexToolPolicy = Record<string, Record<string, string | number | boolean>>;

const isTable = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function codexToolPolicy(value: unknown): CodexToolPolicy | null {
  if (!isTable(value)) return null;
  for (const settings of Object.values(value)) {
    if (!isTable(settings) || Object.values(settings).some(v => !['string', 'number', 'boolean'].includes(typeof v))) return null;
  }
  return value as CodexToolPolicy;
}

/** A server table holding nothing but a valid tool policy: Codex's approvals, not a server definition. */
function isToolsOnly(server: unknown): boolean {
  return isTable(server) && Object.keys(server).join(',') === 'tools' && codexToolPolicy(server.tools) !== null;
}

/** Tools whose Codex settings sit outside our managed block (removing the block would orphan them). */
export function codexToolsOutsideBlock(configText: string, name: string): string[] {
  const server = outsideServer(configText, name);
  return isToolsOnly(server) ? Object.keys((server as { tools: CodexToolPolicy }).tools) : [];
}

function isHeadersHelperBlock(block: CodexHttpServerBlock): block is { name: string; url: string; headersHelper: string; bearerToken?: undefined } {
  return typeof block.headersHelper === 'string';
}

/** A parsed TOML value as one line. Throws for a value it cannot write back. */
function renderAnyValue(v: unknown): string {
  if (typeof v === 'string') return tomlString(v);
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  if (Array.isArray(v)) return `[${v.map(renderAnyValue).join(', ')}]`;
  if (isTable(v) && Object.getPrototypeOf(v) !== Date.prototype) return `{ ${Object.entries(v).map(([k, val]) => `${tomlKey(k)} = ${renderAnyValue(val)}`).join(', ')} }`;
  throw new Error('a setting on the gbrain server in config.toml has a value gbrain cannot write back. Nothing was changed.');
}

/** The settings the user or Codex added to gbrain's server table: timeouts, `enabled`, `env`, tool approvals (#6799). A rewrite carries them. */
function addedSettings(own: Record<string, unknown>, name: string): Record<string, unknown> {
  const headers = Object.keys(isTable(own.http_headers) ? own.http_headers : {}).filter((h) => h !== 'Authorization');
  if (headers.length > 0) {
    throw new Error(
      `[mcp_servers.${name}] in config.toml has HTTP headers gbrain did not write (${headers.join(', ')}) and would drop. ` +
        'Nothing was changed: remove them from that table and re-run.',
    );
  }
  return Object.fromEntries(Object.entries(own).filter(([key]) => key !== 'url' && !AUTH_KEYS.includes(key)));
}

/** The lines of `addedSettings` under `[mcp_servers.<name>]`: single values first, then one table per tool. */
function renderAdded(name: string, { tools, ...single }: Record<string, unknown>): string[] {
  const line = ([key, value]: [string, unknown]): string => `${tomlKey(key)} = ${renderAnyValue(value)}`;
  const perTool = isTable(tools) && Object.values(tools).every(isTable) ? tools as Record<string, Record<string, unknown>> : undefined;
  return [
    ...Object.entries(perTool || tools === undefined ? single : { ...single, tools }).map(line),
    ...Object.entries(perTool ?? {}).flatMap(([tool, settings]) => [`[mcp_servers.${name}.tools.${tomlKey(tool)}]`, ...Object.entries(settings).map(line)]),
  ];
}

function renderBlock(block: CodexHttpServerBlock, added: Record<string, unknown> = {}): string[] {
  let authLine: string;
  if (isHeadersHelperBlock(block)) {
    if (!block.headersHelper.trim()) {
      throw new Error('http_headers_helper command must not be empty');
    }
    authLine = `http_headers_helper = ${tomlString(block.headersHelper)}`;
  } else {
    // http_headers inline table, NOT `bearer_token`: codex-cli >=0.149 rejects
    // bearer_token for streamable_http at config load (#4574); this shape loads
    // on 0.147.x and 0.149.x.
    authLine = `http_headers = { Authorization = ${tomlString(`Bearer ${block.bearerToken}`)} }`;
  }
  return [
    CODEX_TOML_BLOCK_BEGIN,
    `[mcp_servers.${block.name}]`,
    `url = ${tomlString(block.url)}`,
    authLine,
    ...renderAdded(block.name, added),
    CODEX_TOML_BLOCK_END,
  ];
}

/** Post-render assertion shared by the writer and the snippet renderer: our
 * table's keys are EXACTLY [http_headers, url] (inline mode) or
 * [http_headers_helper, url] (helper mode), plus a `tools` table of
 * Codex's own per-tool settings (#6799). Never allows inline headers alongside
 * http_headers_helper. Returns an error string or null when valid. */
function validateOurKeys(ours: unknown, mode: 'inline' | 'helper' = 'inline'): string | null {
  const ourKeys = typeof ours === 'object' && ours !== null ? Object.keys(ours as object).sort() : [];
  if (mode === 'helper') {
    const withTools = ourKeys.join(',') === 'http_headers_helper,tools,url' && codexToolPolicy((ours as Record<string, unknown>).tools) !== null;
    if (ourKeys.join(',') !== 'http_headers_helper,url' && !withTools) {
      return `keys are [${ourKeys.join(', ')}], expected exactly [http_headers_helper, url] (plus Codex tool settings)`;
    }
    const helper = (ours as Record<string, unknown>).http_headers_helper;
    if (typeof helper !== 'string' || !helper.trim()) {
      return 'http_headers_helper must be a non-empty command string';
    }
    return null;
  }
  const withTools = ourKeys.join(',') === 'http_headers,tools,url' && codexToolPolicy((ours as Record<string, unknown>).tools) !== null;
  if (ourKeys.join(',') !== 'http_headers,url' && !withTools) {
    return `keys are [${ourKeys.join(', ')}], expected exactly [http_headers, url] (plus Codex tool settings)`;
  }
  const headers = (ours as Record<string, unknown>).http_headers;
  const headerKeys = typeof headers === 'object' && headers !== null ? Object.keys(headers as object) : [];
  if (headerKeys.join(',') !== 'Authorization') {
    return `http_headers keys are [${headerKeys.join(', ')}], expected exactly [Authorization]`;
  }
  return null;
}

/**
 * Render the `[mcp_servers.<name>]` table as a paste-ready snippet WITHOUT
 * the CODEX_TOML_BLOCK_BEGIN/END lines. The managed markers are SINGLETON —
 * findBlock refuses duplicate marker pairs and writeCodexHttpServerBlock
 * strips any prior managed block on rewrite — so a printed snippet carrying
 * markers would later be stripped or rejected by the writer. A marker-free
 * snippet stays ordinary user content: a later managed write sees it as a
 * FOREIGN table and refuses to double-define rather than silently absorbing
 * it.
 *
 * Validation mirrors the writer: the bare-key name assertion up front, then
 * the rendered text is parsed back and our table's keys are asserted to match
 * the chosen mode (inline [http_headers, url] or helper [http_headers_helper, url]).
 */
export function renderCodexHttpServerBlock(block: CodexHttpServerBlock): string {
  assertBareKeyName(block.name);
  const lines = renderBlock(block).filter(
    (line) => line !== CODEX_TOML_BLOCK_BEGIN && line !== CODEX_TOML_BLOCK_END,
  );
  const text = lines.join('\n');
  const parsed = parseToml(text);
  const servers = parsed.mcp_servers as Record<string, unknown> | undefined;
  const problem = validateOurKeys(servers?.[block.name], isHeadersHelperBlock(block) ? 'helper' : 'inline');
  if (problem !== null) {
    throw new Error(`render validation failed: [mcp_servers.${block.name}] ${problem}.`);
  }
  return text;
}

/** Atomic write preserving symlinks and the file's dominant EOL. Inline bearer
 * writes force mode 0600; helper-mode writes create fresh files 0600 without
 * tightening an existing non-secret file's permissions. */
function atomicWriteToml(configPath: string, unixText: string, crlf: boolean, forcePrivate = true): void {
  const out = crlf ? unixText.replace(/\n/g, '\r\n') : unixText;
  atomicWriteTextFile(configPath, out, forcePrivate ? { forceMode: 0o600 } : { freshMode: 0o600 });
}

/**
 * Idempotently write the managed `[mcp_servers.<name>]` block: strip any
 * prior managed block, re-anchor the fresh one at EOF, validate the render,
 * then swap atomically. The token lands inline, so the file is forced 0600.
 */
export function writeCodexHttpServerBlock(
  configPath: string,
  block: CodexHttpServerBlock,
): WriteCodexBlockResult {
  assertBareKeyName(block.name);
  const notes: string[] = [];

  let rawText = '';
  let existed = false;
  if (existsSync(configPath)) {
    existed = true;
    rawText = readFileSync(configPath, 'utf8');
  }
  const crlf = rawText.includes('\r\n');
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');

  const { remainder, hadBlock, own } = stripBlock(lines, (inside) => serverToReplace(inside, block.name, block.url));
  const added = own ? addedSettings(own, block.name) : {};

  // Foreign ownership guard — a duplicate table definition is a hard TOML
  // parse error that would brick codex entirely. A table holding only Codex's
  // tool settings is not a server definition (#6799).
  const remainderText = remainder.join('\n');
  let parsedRemainder: Record<string, unknown>;
  try {
    parsedRemainder = parseToml(remainderText);
  } catch (e) {
    throw new Error(
      `${configPath} does not parse as TOML outside the gbrain-managed block ` +
        `(${(e as Error).message}) — fix the config (codex itself cannot read it either) and re-run.`,
    );
  }
  const servers = parsedRemainder.mcp_servers;
  if (isTable(servers) && servers[block.name] !== undefined && !isToolsOnly(servers[block.name])) {
    throw new Error(
      `[mcp_servers.${block.name}] is already defined in ${configPath} outside the gbrain-managed block — ` +
        `refusing to double-define it (that is a hard TOML parse error). ` +
        `Remove the existing entry (codex mcp remove ${block.name}) or pick another name (--name).`,
    );
  }

  // Assemble: remainder (trailing newline repaired, trailing blank run
  // collapsed to one separator line) + block at EOF.
  const trimmed = [...remainder];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
  const body = trimmed.length > 0 ? [...trimmed, ''] : [];
  const nextLines = [...body, ...renderBlock(block, added), ''];
  const nextText = nextLines.join('\n');

  const helperMode = isHeadersHelperBlock(block);
  // Post-render validation: parse + assert OUR table's keys are exactly ours.
  const rendered = parseToml(nextText);
  const renderedServers = rendered.mcp_servers as Record<string, unknown> | undefined;
  const ours = renderedServers?.[block.name] as Record<string, unknown> | undefined;
  // Codex's settings for other tools can sit outside the block (#6799), so tools are compared one by one.
  const flat = (table: Record<string, unknown> | undefined): Record<string, unknown> => ({ ...table, tools: undefined, ...(isTable(table?.tools) ? Object.fromEntries(Object.entries(table.tools).map(([tool, v]) => [`tools.${tool}`, v])) : { tools: table?.tools }) });
  const after = flat(ours);
  const lost = Object.entries(flat(added)).find(([key, value]) => canonicalJson(after[key]) !== canonicalJson(value))?.[0];
  const written = Object.fromEntries(Object.entries(ours ?? {}).filter(([key]) => !(key in added)));
  const problem = validateOurKeys(written, helperMode ? 'helper' : 'inline') ?? (lost === undefined ? null : `setting ${lost} did not round-trip`);
  if (problem !== null) {
    throw new Error(
      `post-render validation failed: [mcp_servers.${block.name}] ${problem} — original file left untouched.`,
    );
  }

  const priorHadInlineToken = own !== undefined && (own.http_headers !== undefined || own.bearer_token !== undefined);
  let backupPath: string | null = null;
  if (existed) {
    backupPath = `${configPath}.bak`;
    if (helperMode && priorHadInlineToken) {
      // Inline-to-helper migration: preserve unrelated backup content verbatim
      // without copying the migrated plaintext bearer token into config.toml.bak.
      const redactedLines = [
        ...remainder,
        '# gbrain managed block redacted on migration to http_headers_helper',
        ...renderAdded(block.name, added).map((line) => `# ${line}`),
      ];
      atomicWriteToml(backupPath, redactedLines.join('\n'), crlf, true);
      notes.push(`Redacted the migrated inline bearer token from ${backupPath}.`);
    } else {
      copyFileSync(configPath, backupPath);
      chmodSync(backupPath, 0o600); // on re-runs or mode upgrades the .bak may carry a previous token
    }
    if (!helperMode) {
      const mode = statSync(configPath).mode & 0o777;
      if ((mode & 0o077) !== 0) {
        notes.push(
          `${configPath} was group/other-readable (mode ${mode.toString(8)}); tightened to 0600 — it now carries a bearer token.`,
        );
      }
    }
  }
  atomicWriteToml(configPath, nextText, crlf, !helperMode);

  return { configPath, replacedPrior: hadBlock, backupPath, notes };
}

/**
 * Remove the managed block (marker-keyed; content outside survives
 * byte-for-byte, and the user's tables inside it are kept). Absent file / absent block are calm no-ops. Damaged
 * markers refuse via findBlock — removal never guesses.
 */
export function removeCodexHttpServerBlock(
  configPath: string,
  name: string,
): RemoveCodexBlockResult {
  assertBareKeyName(name);
  const notes: string[] = [];
  if (!existsSync(configPath)) {
    return { configPath, removed: false, backupPath: null, notes: ['no config.toml — nothing to remove'] };
  }
  const rawText = readFileSync(configPath, 'utf8');
  const crlf = rawText.includes('\r\n');
  const lines = rawText.replace(/\r\n/g, '\n').split('\n');

  const { remainder, hadBlock, own } = stripBlock(lines, (inside) => serverToReplace(inside, name));
  if (!hadBlock) {
    return { configPath, removed: false, backupPath: null, notes: ['no gbrain-managed block — nothing to remove'] };
  }
  if (!own) notes.push(`the gbrain-managed block held no gbrain server named ${name}; its marker lines were removed and everything else in it was kept.`);

  // Validate what we are about to write back — never leave codex unreadable.
  const trimmed = [...remainder];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1].trim() === '') trimmed.pop();
  const nextText = trimmed.length > 0 ? `${trimmed.join('\n')}\n` : '';
  if (nextText !== '') parseToml(nextText);

  const backupPath = `${configPath}.bak`;
  copyFileSync(configPath, backupPath);
  chmodSync(backupPath, 0o600);
  atomicWriteToml(configPath, nextText, crlf);
  return { configPath, removed: true, backupPath, notes };
}

// ── Hash-owned single tables (`gbrain setup codex`) ─────────────────────────
//
// Setup owns individual tables (`[mcp_servers.<name>]`, each
// `[hooks.state."<key>"]`) by the fingerprint of their parsed value, not by
// markers: codex itself may rewrite config.toml and drop comments. A table is
// appended at EOF and removed by its header line through the next header;
// both edits are verified by parsing: everything else in the file must parse
// to exactly what it parsed to before, or the file is left as it was.

export type CodexTomlValue = string | string[] | Record<string, string>;

const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

export function codexTomlHeader(path: string[]): string {
  return `[${path.map(tomlKey).join('.')}]`;
}

function renderTomlValue(v: CodexTomlValue): string {
  if (typeof v === 'string') return tomlString(v);
  if (Array.isArray(v)) return `[${v.map(tomlString).join(', ')}]`;
  return `{ ${Object.entries(v).map(([k, val]) => `${tomlKey(k)} = ${tomlString(val)}`).join(', ')} }`;
}

/** The parsed value at `path`, or undefined. Throws when the file does not parse. */
export function readCodexTomlTable(configPath: string, path: string[]): unknown {
  if (!existsSync(configPath)) return undefined;
  let node: unknown = parseToml(readFileSync(configPath, 'utf8'));
  for (const seg of path) node = node && typeof node === 'object' && !Array.isArray(node) ? (node as Record<string, unknown>)[seg] : undefined;
  return node;
}

const canonicalJson = (v: unknown): string => JSON.stringify(v, (_k, val) =>
  val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.keys(val).sort().map((k) => [k, (val as Record<string, unknown>)[k]])) : val);

/** Delete `path` from a parsed document, then drop the ancestors that deletion emptied. */
function withoutPath(doc: Record<string, unknown>, path: string[]): Record<string, unknown> {
  const copy = JSON.parse(JSON.stringify(doc)) as Record<string, unknown>;
  const chain: Array<Record<string, unknown>> = [copy];
  for (const seg of path.slice(0, -1)) {
    const next = chain[chain.length - 1]![seg];
    if (!next || typeof next !== 'object' || Array.isArray(next)) return copy;
    chain.push(next as Record<string, unknown>);
  }
  delete chain[chain.length - 1]![path[path.length - 1]!];
  for (let i = chain.length - 1; i > 0; i--) {
    if (Object.keys(chain[i]!).length > 0) break;
    delete chain[i - 1]![path[i - 1]!];
  }
  return copy;
}

const tableAt = (doc: unknown, path: string[]): unknown => path.reduce<unknown>((node, seg) => node && typeof node === 'object' && !Array.isArray(node) ? (node as Record<string, unknown>)[seg] : undefined, doc);

function isTableHeaderLine(line: string, path: string[]): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[') || trimmed.startsWith('[[')) return false;
  let parsed: Record<string, unknown>;
  try { parsed = parseToml(trimmed); } catch { return false; }
  let node: unknown = parsed;
  for (const seg of path) {
    if (!isTable(node)) return false;
    const entries = Object.entries(node);
    if (entries.length !== 1 || entries[0]![0] !== seg) return false;
    node = entries[0]![1];
  }
  return isTable(node) && Object.keys(node).length === 0;
}

function assignmentKeyOf(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) return null;
  let parsed: Record<string, unknown>;
  try { parsed = parseToml(trimmed); } catch { return null; }
  const keys = Object.keys(parsed);
  return keys.length === 1 ? keys[0]! : null;
}

function canAppendTableHeader(text: string, before: Record<string, unknown>, path: string[]): boolean {
  const probeKey = '__gbrain_append_probe__';
  const body = text.replace(/\n*$/, '');
  const candidate = `${body ? `${body}\n\n` : ''}${codexTomlHeader(path)}\n${probeKey} = true\n`;
  let after: Record<string, unknown>;
  try { after = parseToml(candidate); } catch { return false; }
  if (canonicalJson(withoutPath(after, path)) !== canonicalJson(withoutPath(before, path))) return false;
  const table = tableAt(after, path);
  return isTable(table) && table[probeKey] === true;
}

function removeTableSpan(lines: string[], path: string[]): string | null {
  const start = lines.findIndex((l) => isTableHeaderLine(l, path));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  if (end < 0) end = lines.length;
  while (end > start + 1 && /^\s*(#.*)?$/.test(lines[end - 1]!)) end--;
  let from = start;
  if (from > 0 && lines[from - 1]!.startsWith('# gbrain setup')) from--;
  if (from > 0 && lines[from - 1]!.trim() === '') from--;
  const kept = [...lines.slice(0, from), ...lines.slice(end)];
  while (from === 0 && kept.length > 0 && kept[0]!.trim() === '') kept.shift();
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  return kept.length > 0 ? `${kept.join('\n')}\n` : '';
}

export interface CodexTomlTableInspection {
  /** Full parsed value at `path` (including any subtables), or undefined. */
  value: unknown;
  /** True when `path` has its own locatable `[path]` header block whose removal leaves valid TOML. */
  hasOwnHeader: boolean;
  /** Parsed subtables remaining at `path` outside its own `[path]` header block, or undefined. */
  subtables: Record<string, unknown> | undefined;
}

/**
 * Inspect `path` in `configPath`, distinguishing keys inside `[path]`'s own header
 * block from keys defined by separate subtable sections (such as `[mcp_servers.gbrain.env]`
 * or `[mcp_servers.gbrain.tools.<tool>]`). Throws when the file does not parse.
 */
export function inspectCodexTomlTable(configPath: string, path: string[]): CodexTomlTableInspection {
  if (!existsSync(configPath)) return { value: undefined, hasOwnHeader: false, subtables: undefined };
  const text = readFileSync(configPath, 'utf8').replace(/\r\n/g, '\n');
  const before = parseToml(text);
  const value = tableAt(before, path);
  if (value === undefined) return { value: undefined, hasOwnHeader: false, subtables: undefined };
  const stripped = removeTableSpan(text.split('\n'), path);
  if (stripped === null) {
    const appendable = isTable(value) && canAppendTableHeader(text, before, path);
    return { value, hasOwnHeader: false, subtables: appendable ? value : undefined };
  }
  let after: Record<string, unknown>;
  try { after = parseToml(stripped); } catch { return { value, hasOwnHeader: false, subtables: undefined }; }
  if (canonicalJson(withoutPath(after, path)) !== canonicalJson(withoutPath(before, path))) {
    return { value, hasOwnHeader: false, subtables: undefined };
  }
  const rem = tableAt(after, path);
  return { value, hasOwnHeader: true, subtables: isTable(rem) ? rem : undefined };
}

function appendTableText(
  text: string,
  configPath: string,
  path: string[],
  value: Record<string, CodexTomlValue>,
  comment?: string,
  preserveSubtables?: readonly string[],
): string {
  const before = parseToml(text);
  const existing = tableAt(before, path);
  const allowed = new Set(preserveSubtables ?? []);
  if (existing !== undefined) {
    const canExtend = allowed.size > 0
      && isTable(existing)
      && Object.keys(existing).every((k) => allowed.has(k) && !(k in value));
    if (!canExtend) throw new Error(`${configPath} already defines ${codexTomlHeader(path)}; setup never defines a table twice.`);
  }
  const block = [...(comment ? [`# ${comment}`] : []), codexTomlHeader(path), ...Object.entries(value).map(([k, v]) => `${tomlKey(k)} = ${renderTomlValue(v)}`)];
  const body = text.replace(/\n*$/, '');
  const next = `${body ? `${body}\n\n` : ''}${block.join('\n')}\n`;
  const after = parseToml(next);
  if (canonicalJson(withoutPath(after, path)) !== canonicalJson(withoutPath(before, path))) throw new Error(`appending ${codexTomlHeader(path)} to ${configPath} would change other settings; the file is left as it was.`);
  const expected = isTable(existing) ? { ...existing, ...value } : value;
  if (canonicalJson(tableAt(after, path)) !== canonicalJson(expected)) throw new Error(`${codexTomlHeader(path)} in ${configPath} did not parse back to what setup wrote; the file is left as it was.`);
  return next;
}

function removeTableText(text: string, path: string[], preserveSubtables?: readonly string[]): string | 'absent' | 'unlocatable' {
  const lines = text.split('\n');
  const before = parseToml(text);
  const prior = tableAt(before, path);
  if (prior === undefined) return 'absent';
  const next = removeTableSpan(lines, path);
  if (next === null) return 'unlocatable';
  let after: Record<string, unknown>;
  try { after = parseToml(next); } catch { return 'unlocatable'; }
  if (!preserveSubtables?.length) {
    if (canonicalJson(after) !== canonicalJson(withoutPath(before, path))) return 'unlocatable';
    return next;
  }
  if (canonicalJson(withoutPath(after, path)) !== canonicalJson(withoutPath(before, path))) return 'unlocatable';
  const rem = tableAt(after, path);
  if (rem === undefined) return next;
  const allowed = new Set(preserveSubtables);
  if (!isTable(rem) || !isTable(prior)) return 'unlocatable';
  for (const k of Object.keys(rem)) {
    if (!allowed.has(k) || canonicalJson(rem[k]) !== canonicalJson(prior[k])) return 'unlocatable';
  }
  return next;
}

function syncTableKeysText(
  text: string,
  path: string[],
  managedKeys: ReadonlySet<string>,
  values: Record<string, string>,
  dropIfEmpty = false,
): string | 'unlocatable' {
  const lines = text.split('\n');
  const before = parseToml(text);
  const existing = tableAt(before, path);
  if (!isTable(existing)) return 'unlocatable';
  if (Object.keys(values).length === 0 && !Object.keys(existing).some((k) => managedKeys.has(k))) return text;
  const start = lines.findIndex((l) => isTableHeaderLine(l, path));
  if (start < 0) return 'unlocatable';
  let end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  if (end < 0) end = lines.length;
  let bodyEnd = end;
  while (bodyEnd > start + 1 && /^\s*(#.*)?$/.test(lines[bodyEnd - 1]!)) bodyEnd--;

  const seen = new Set<string>();
  const bodyLines: string[] = [];
  for (let i = start + 1; i < bodyEnd; i++) {
    const line = lines[i]!;
    const lhs = assignmentKeyOf(line);
    if (lhs !== null && managedKeys.has(lhs)) {
      if (lhs in values && !seen.has(lhs)) {
        bodyLines.push(`${tomlKey(lhs)} = ${tomlString(values[lhs]!)}`);
        seen.add(lhs);
      }
      continue;
    }
    bodyLines.push(line);
  }
  for (const [k, v] of Object.entries(values)) {
    if (!seen.has(k)) bodyLines.push(`${tomlKey(k)} = ${tomlString(v)}`);
  }

  if (dropIfEmpty && Object.keys(values).length === 0 && bodyLines.every((l) => l.trim() === '')) {
    const dropped = removeTableSpan(lines, path);
    if (dropped === null) return 'unlocatable';
    let after: Record<string, unknown>;
    try { after = parseToml(dropped); } catch { return 'unlocatable'; }
    if (canonicalJson(withoutPath(after, path)) !== canonicalJson(withoutPath(before, path))) return 'unlocatable';
    if (tableAt(after, path) !== undefined) return 'unlocatable';
    return dropped;
  }

  const next = [...lines.slice(0, start + 1), ...bodyLines, ...lines.slice(bodyEnd)].join('\n');
  let after: Record<string, unknown>;
  try { after = parseToml(next); } catch { return 'unlocatable'; }
  const expected: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existing)) if (!managedKeys.has(k)) expected[k] = v;
  for (const [k, v] of Object.entries(values)) expected[k] = v;
  if (canonicalJson(withoutPath(after, path)) !== canonicalJson(withoutPath(before, path))) return 'unlocatable';
  if (canonicalJson(tableAt(after, path)) !== canonicalJson(expected)) return 'unlocatable';
  return next;
}

function readTomlText(configPath: string): { text: string; write: (next: string) => void } {
  const raw = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const crlf = raw.includes('\r\n');
  return { text: raw.replace(/\r\n/g, '\n'), write: (next) => atomicWriteTextFile(configPath, crlf ? next.replace(/\n/g, '\r\n') : next, { freshMode: 0o600 }) };
}

/** Set string keys in a table the file already has. `unlocatable` when the edit would change anything else; the file is then left as it was. */
export function setCodexTomlTableKeys(configPath: string, path: string[], values: Record<string, string>): 'written' | 'unlocatable' {
  const file = readTomlText(configPath);
  const next = syncTableKeysText(file.text, path, new Set(Object.keys(values)), values);
  if (next === 'unlocatable') return 'unlocatable';
  file.write(next);
  return 'written';
}

export interface SubtableSyncSpec {
  /** Subtable key under `path` (e.g. `'env'`) whose managed keys are synced in place instead of emitting an inline table. */
  key: string;
  /** Keys owned by setup inside that subtable; all other keys and comments stay verbatim. */
  managedKeys: ReadonlySet<string>;
  /** Desired string values for the managed keys (absent keys are removed if present). */
  values: Record<string, string>;
  /** Drop the subtable header itself when removing managed keys leaves no keys or comments inside it. */
  dropIfEmpty?: boolean;
}

/**
 * Append `[path]` with `value` at EOF (after an optional comment line). Refuses
 * when the table already exists anywhere in the file (a duplicate table is a
 * hard parse error that bricks codex) or when the result would not parse to
 * the old document plus exactly this table. When `preserveSubtables` is given,
 * pre-existing subtables under those keys are kept verbatim (and `syncSubtable`
 * updates managed keys inside a pre-existing subtable in the same atomic write).
 */
export function appendCodexTomlTable(
  configPath: string,
  path: string[],
  value: Record<string, CodexTomlValue>,
  comment?: string,
  opts: { preserveSubtables?: readonly string[]; syncSubtable?: SubtableSyncSpec } = {},
): void {
  const file = readTomlText(configPath);
  let text = file.text;
  if (opts.syncSubtable) {
    const synced = syncTableKeysText(text, [...path, opts.syncSubtable.key], opts.syncSubtable.managedKeys, opts.syncSubtable.values);
    if (synced === 'unlocatable') throw new Error(`${codexTomlHeader([...path, opts.syncSubtable.key])} in ${configPath} could not be located cleanly; the file is left as it was.`);
    text = synced;
  }
  file.write(appendTableText(text, configPath, path, value, comment, opts.preserveSubtables));
}

/**
 * Remove `[path]`: its header line through the line before the next header
 * (plus a directly preceding `# gbrain setup` comment and one separating blank
 * line). `unlocatable` when no such header line exists or the edit would change
 * anything but this table (it was split, re-rendered or extended); the file is
 * then left as it was. When `preserveSubtables` is given, separate subtable
 * sections under those keys survive untouched. The caller checks the table's fingerprint first.
 */
export function removeCodexTomlTable(
  configPath: string,
  path: string[],
  opts: { dryRun?: boolean; preserveSubtables?: readonly string[]; syncSubtable?: SubtableSyncSpec } = {},
): 'removed' | 'absent' | 'unlocatable' {
  if (!existsSync(configPath)) return 'absent';
  const file = readTomlText(configPath);
  const removed = removeTableText(file.text, path, opts.preserveSubtables);
  if (removed === 'absent' || removed === 'unlocatable') return removed;
  let next = removed;
  if (opts.syncSubtable && tableAt(parseToml(next), [...path, opts.syncSubtable.key]) !== undefined) {
    const synced = syncTableKeysText(
      next,
      [...path, opts.syncSubtable.key],
      opts.syncSubtable.managedKeys,
      opts.syncSubtable.values,
      opts.syncSubtable.dropIfEmpty ?? false,
    );
    if (synced === 'unlocatable') return 'unlocatable';
    next = synced;
  }
  if (!opts.dryRun) file.write(next);
  return 'removed';
}

/**
 * Replace `[path]` with `value` in one atomic write: the removal and the append above, applied to the text in memory,
 * so an interrupted setup leaves either the old table or the new one, never neither. `unlocatable` leaves the file as it was.
 */
export function replaceCodexTomlTable(
  configPath: string,
  path: string[],
  value: Record<string, CodexTomlValue>,
  comment?: string,
  opts: { preserveSubtables?: readonly string[]; syncSubtable?: SubtableSyncSpec } = {},
): 'replaced' | 'unlocatable' {
  const file = readTomlText(configPath);
  const removed = removeTableText(file.text, path, opts.preserveSubtables);
  if (removed === 'unlocatable') return 'unlocatable';
  let text = removed === 'absent' ? file.text : removed;
  if (opts.syncSubtable) {
    const synced = syncTableKeysText(text, [...path, opts.syncSubtable.key], opts.syncSubtable.managedKeys, opts.syncSubtable.values);
    if (synced === 'unlocatable') return 'unlocatable';
    text = synced;
  }
  file.write(appendTableText(text, configPath, path, value, comment, opts.preserveSubtables));
  return 'replaced';
}

/**
 * Prepend the top-level `key = <integer>` line (after an optional comment line) at the very top of the file, where it
 * can never land inside a table or a multi-line string. Refuses when the key is already set, or when the result would
 * not parse to the old document plus exactly this key.
 */
export function prependCodexTomlTopLevelInt(configPath: string, key: string, value: number, comment?: string): void {
  const raw = existsSync(configPath) ? readFileSync(configPath, 'utf8') : '';
  const crlf = raw.includes('\r\n');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const text = raw.slice(bom.length).replace(/\r\n/g, '\n');
  const before = parseToml(text);
  if (key in before) throw new Error(`${configPath} already sets ${key}; setup never sets a key twice.`);
  const head = [...(comment ? [`# ${comment}`] : []), `${tomlKey(key)} = ${Math.trunc(value)}`].join('\n');
  const next = text.trim() ? `${head}\n\n${text}` : `${head}\n`;
  if (canonicalJson(parseToml(next)) !== canonicalJson({ ...before, [key]: Math.trunc(value) })) throw new Error(`setting ${key} in ${configPath} would change other settings; the file is left as it was.`);
  atomicWriteTextFile(configPath, bom + (crlf ? next.replace(/\n/g, '\r\n') : next), { freshMode: 0o600 });
}

/**
 * Remove the one top-level `key = <value>` line above the first table header (plus a directly preceding
 * `# gbrain setup` comment and one following blank line). `unlocatable` when there is no single such line or the edit
 * would change anything but that key; the file is then left as it was.
 */
export function removeCodexTomlTopLevelInt(configPath: string, key: string, value: number, opts: { dryRun?: boolean } = {}): 'removed' | 'absent' | 'unlocatable' {
  if (!existsSync(configPath)) return 'absent';
  const raw = readFileSync(configPath, 'utf8');
  const crlf = raw.includes('\r\n');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const lines = raw.slice(bom.length).replace(/\r\n/g, '\n').split('\n');
  const before = parseToml(lines.join('\n'));
  if (!(key in before)) return 'absent';
  const firstHeader = lines.findIndex((l) => /^\s*\[/.test(l));
  const isLine = (l: string) => { const eq = l.indexOf('='); return eq > 0 && l.slice(0, eq).trim() === key && l.slice(eq + 1).trim() === String(Math.trunc(value)); };
  const hits = lines.map((l, i) => (isLine(l) && (firstHeader < 0 || i < firstHeader) ? i : -1)).filter((i) => i >= 0);
  if (hits.length !== 1) return 'unlocatable';
  let from = hits[0]!, to = hits[0]! + 1;
  if (from > 0 && lines[from - 1]!.startsWith('# gbrain setup')) from--;
  if (to < lines.length - 1 && lines[to]!.trim() === '') to++;
  const kept = [...lines.slice(0, from), ...lines.slice(to)];
  while (kept.length > 0 && kept[kept.length - 1]!.trim() === '') kept.pop();
  const next = kept.length > 0 ? `${kept.join('\n')}\n` : '';
  let after: Record<string, unknown>;
  try { after = parseToml(next); } catch { return 'unlocatable'; }
  if (canonicalJson(after) !== canonicalJson(withoutPath(before, [key]))) return 'unlocatable';
  if (!opts.dryRun) atomicWriteTextFile(configPath, bom + (crlf ? next.replace(/\n/g, '\r\n') : next), { freshMode: 0o600 });
  return 'removed';
}

const FEATURES = ['features'];

/**
 * Set `key = false` in `[features]`: under the header when the file has one, else as a new table at EOF. `unlocatable`
 * when `features` is written as an inline table or dotted keys, or the edit would change anything but that key; the
 * file is then left as it was. The caller checks that the key is unset.
 */
export function setCodexFeatureOff(configPath: string, key: string, comment: string, opts: { dryRun?: boolean } = {}): 'written' | 'unlocatable' {
  const file = readTomlText(configPath);
  const before = parseToml(file.text);
  const lines = file.text.split('\n');
  const header = lines.findIndex((l) => isTableHeaderLine(l, FEATURES));
  const added = [`# ${comment}`, `${tomlKey(key)} = false`];
  const body = file.text.replace(/\n*$/, '');
  const next = header >= 0
    ? [...lines.slice(0, header + 1), ...added, ...lines.slice(header + 1)].join('\n')
    : `${body ? `${body}\n\n` : ''}${[added[0], codexTomlHeader(FEATURES), added[1]].join('\n')}\n`;
  const features = tableAt(before, FEATURES);
  if (features !== undefined && !isTable(features)) return 'unlocatable';
  try { if (canonicalJson(parseToml(next)) !== canonicalJson({ ...before, features: { ...(features ?? {}), [key]: false } })) return 'unlocatable'; } catch { return 'unlocatable'; }
  if (!opts.dryRun) file.write(next);
  return 'written';
}

/** Undo setCodexFeatureOff: the `key = false` line, setup's comment on it, and the `[features]` header when setup added it and nothing else is under it. */
export function removeCodexFeatureOff(configPath: string, key: string, opts: { dryRun?: boolean } = {}): 'removed' | 'absent' | 'unlocatable' {
  if (!existsSync(configPath)) return 'absent';
  const file = readTomlText(configPath);
  const before = parseToml(file.text);
  if (tableAt(before, [...FEATURES, key]) === undefined) return 'absent';
  const lines = file.text.split('\n');
  const header = lines.findIndex((l) => isTableHeaderLine(l, FEATURES));
  if (header < 0) return 'unlocatable';
  let end = lines.findIndex((l, i) => i > header && /^\s*\[/.test(l));
  if (end < 0) end = lines.length;
  const at = lines.findIndex((l, i) => i > header && i < end && assignmentKeyOf(l) === key);
  if (at < 0) return 'unlocatable';
  const ours = (i: number) => i >= 0 && lines[i]!.startsWith('# gbrain setup');
  const drop = new Set([at]);
  if (ours(at - 1)) drop.add(at - 1);
  if (ours(header - 1)) {
    drop.add(header - 1);
    if (lines.slice(header + 1, end).every((l, i) => drop.has(header + 1 + i) || /^\s*(#.*)?$/.test(l))) {
      drop.add(header);
      if (header > 1 && lines[header - 2]!.trim() === '') drop.add(header - 2);
    }
  }
  const next = lines.filter((_l, i) => !drop.has(i)).join('\n');
  const want = withoutPath(before, [...FEATURES, key]);
  try {
    const after = parseToml(next);
    if (canonicalJson({ ...after, features: after.features ?? {} }) !== canonicalJson({ ...want, features: want.features ?? {} })) return 'unlocatable';
  } catch { return 'unlocatable'; }
  if (!opts.dryRun) file.write(next);
  return 'removed';
}
