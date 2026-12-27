/**
 * Pure static manifest partition, RAM-only MCP server-label classification,
 * and Bash CLI write-subcommand detection for the #12828 shadow write-promise
 * diagnostic.
 *
 * ZERO imports of src/core/operations.ts, src/mcp/dispatch.ts, or any DB/engine
 * module (pinned by test/facts/write-promise-eval.test.ts).
 */


/**
 * Memory/knowledge persistence and withdrawal/supersede operations from
 * OPERATION_MANIFEST (mutating: true). Together with NON_MEMORY_MUTATING_OPS,
 * this forms a complete, disjoint partition of every mutating: true op in
 * src/core/operation-manifest.generated.ts (enforced by CI test).
 */
export const MEMORY_WRITE_OPS: ReadonlySet<string> = new Set([
  'remember',
  'forget',
  'forget_fact',
  'purge_fact',
  'put_page',
  'put_pages',
  'edit_page',
  'append_page',
  'delete_page',
  'restore_page',
  'purge_deleted_pages',
  'unpurge_page',
  'capture',
  'correct',
  'save_scoped_correction',
  'memory_write',
  'memory_propose',
  'extract_facts',
  'extract_entities',
  'confirm_memory',
  'promote_guest_note',
  'add_tag',
  'remove_tag',
  'add_link',
  'remove_link',
  'add_timeline_entry',
  'revert_version',
  'entity_identity_link',
  'entity_identity_unlink',
  'takes_add',
  'takes_update',
  'takes_resolve',
  'takes_supersede',
  'takes_remove',
  'takes_rebuild',
  'household_add',
  'household_mark',
  'household_replace',
  'loops_close',
  'loops_mute',
  'loops_unmute',
  'questions_pin',
  'questions_refresh',
  'questions_unpin',
  'commit_page_upload',
  'put_raw_data',
  'learned_keep',
  'learned_undo',
]);

/** Subset of MEMORY_WRITE_OPS that withdraw, supersede, or correct stored memory. */
export const WITHDRAWAL_OR_SUPERSEDE_OPS: ReadonlySet<string> = new Set([
  'forget',
  'forget_fact',
  'purge_fact',
  'delete_page',
  'correct',
  'save_scoped_correction',
  'takes_supersede',
  'takes_remove',
  'takes_resolve',
  'revert_version',
  'learned_undo',
  'household_replace',
  'loops_close',
]);

/**
 * Non-memory mutating operations from OPERATION_MANIFEST (mutating: true):
 * housekeeping, watches, notices, jobs, skills, storage, sync, admin, and
 * upload staging. Invoking only one of these during a signalled exchange is
 * classified as unrelated_write: housekeeping_write_only.
 */
export const NON_MEMORY_MUTATING_OPS: ReadonlySet<string> = new Set([
  'log_ingest',
  'mute_notice',
  'watch_job',
  'watch_write_request',
  'watch_cron',
  'unwatch',
  'rate_answer',
  'log_action',
  'policy_reserve',
  'action_propose',
  'onboarding_off',
  'propose_decide',
  'memory_conversation_mode',
  'set_memory_writeback',
  'accept_wakeshift_terms',
  'request_purchase',
  'request_tools',
  'cancel_write_request',
  'extraction_review',
  'ontology_propose',
  'think',
  'begin_page_upload',
  'upload_page_part',
  'abort_page_upload',
  'put_skill',
  'delete_skill',
  'set_skill_policy',
  'prune_skill_revisions',
  'retain_skill_revision',
  'import_skill_proposal',
  'join_brain',
  'sync_brain_skills',
  'leave_brain',
  'sync_brain',
  'file_upload',
  'file_register',
  'storage_register',
  'storage_update',
  'submit_job',
  'cancel_job',
  'retry_job',
  'pause_job',
  'resume_job',
  'replay_job',
  'send_job_message',
  'submit_agent',
  'sources_add',
  'sources_remove',
  'connector_sync',
  'chronicle_backfill',
  'code_traversal_cache_clear',
  'migrate_embeddings',
  'schema_apply_mutations',
  'run_onboard',
  'run_skillopt',
]);

/** Bash CLI write subcommands mapped to their canonical GBrain operation name. */
export const BASH_WRITE_SUBCMD_TO_OP: Readonly<Record<string, string>> = Object.freeze({
  remember: 'remember',
  put: 'put_page',
  edit: 'edit_page',
  append: 'append_page',
  capture: 'capture',
  forget: 'forget',
  correct: 'correct',
});

/** Tool names that spawn subagents whose inner tool calls are absent from the parent transcript. */
export const SUBAGENT_SPAWN_TOOL_NAMES: ReadonlySet<string> = new Set([
  'Agent',
  'Task',
  'dispatch_agent',
  'spawn_agent',
  'subagent',
]);

export type McpServerKind = 'local_gbrain' | 'remote_gbrain' | 'other_mcp';

/** Transient RAM-only map from local harness MCP server label -> server kind. Never serialized. */
export type McpServerKindMap = ReadonlyMap<string, McpServerKind>;

export interface ParsedMcpToolName {
  server: string;
  tool: string;
}

const MCP_TOOL_RE = /^mcp__([^_](?:[^_]|_(?!_))*)__([a-zA-Z0-9_-]+)$/;

/** Parse Claude Code's `mcp__<server>__<tool>` naming convention. */
export function parseMcpToolName(name: string): ParsedMcpToolName | null {
  const m = MCP_TOOL_RE.exec(name);
  if (!m) return null;
  return { server: m[1]!, tool: m[2]! };
}

function classifyMcpServerEntry(label: string, entry: unknown): McpServerKind {
  if (!entry || typeof entry !== 'object') {
    return isDefaultGbrainLabel(label) ? 'local_gbrain' : 'other_mcp';
  }
  const e = entry as Record<string, unknown>;
  const url = typeof e.url === 'string' ? e.url : typeof e.serverUrl === 'string' ? e.serverUrl : '';
  if (url) {
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(url);
    } catch {
      return 'other_mcp';
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return 'other_mcp';
    }
    const host = parsedUrl.hostname.toLowerCase();
    const pathname = parsedUrl.pathname.toLowerCase();
    // Check loopback BEFORE remote URL matching so local HTTP GBrain servers stay local_gbrain.
    if (host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]') {
      return isDefaultGbrainLabel(label) || pathname.includes('gbrain') ? 'local_gbrain' : 'other_mcp';
    }
    if (
      host === 'gbrain.io' ||
      host.endsWith('.gbrain.io') ||
      (/\/mcp(?:\b|\/|$)/.test(pathname) && (host.includes('gbrain') || isDefaultGbrainLabel(label))) ||
      isDefaultGbrainLabel(label)
    ) {
      return 'remote_gbrain';
    }
    return 'other_mcp';
  }
  const command = typeof e.command === 'string' ? e.command : '';
  const args = Array.isArray(e.args) ? e.args.filter((a): a is string => typeof a === 'string') : [];
  const joined = [command, ...args].join(' ').toLowerCase();
  if (
    /(?:^|[\/\\\s])gbrain(?:\.exe)?(?:\s|$)/.test(joined) ||
    /(?:^|[\/\\\s])gbrain[\/\\](?:src|dist)[\/\\]cli\.(?:ts|js)(?:\s|$)/.test(joined)
  ) {
    if (joined.includes('gbrain.io') || joined.includes('--remote')) return 'remote_gbrain';
    return 'local_gbrain';
  }
  if (command || args.length > 0) return 'other_mcp';
  return isDefaultGbrainLabel(label) ? 'local_gbrain' : 'other_mcp';
}

function isDefaultGbrainLabel(label: string): boolean {
  const lower = label.toLowerCase();
  return lower === 'gbrain' || lower === 'gbrain-local' || lower === 'gbrain_local';
}

function normalizeMcpUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().replace(/\/+$/, '');
}

function ingestServersRecord(servers: unknown, out: Map<string, McpServerKind>, remoteHost = ''): void {
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return;
  for (const [label, entry] of Object.entries(servers as Record<string, unknown>)) {
    let kind = classifyMcpServerEntry(label, entry);
    if (remoteHost && entry && typeof entry === 'object') {
      const rec = entry as Record<string, unknown>;
      const url = normalizeMcpUrl(rec.url ?? rec.serverUrl);
      if (url && url === remoteHost) kind = 'remote_gbrain';
    }
    out.set(label, kind);
  }
}

function findAncestorProjectServersOrdered(
  projMap: Record<string, { mcpServers?: unknown } | undefined>,
  projectDir: string,
): unknown[] {
  const normDir = projectDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normDir) return [];
  const matches: Array<{ normLen: number; servers: unknown }> = [];
  for (const [key, entry] of Object.entries(projMap)) {
    const normKey = key.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!normKey) continue;
    if (normDir === normKey || normDir.startsWith(`${normKey}/`)) {
      if (entry?.mcpServers && typeof entry.mcpServers === 'object' && !Array.isArray(entry.mcpServers)) {
        matches.push({ normLen: normKey.length, servers: entry.mcpServers });
      }
    }
  }
  // Shortest-to-longest normalized path so more-specific project entries override less-specific ancestors
  matches.sort((a, b) => a.normLen - b.normLen);
  return matches.map((m) => m.servers);
}

/**
 * Pure RAM-only classification of Claude Code MCP server labels from already-loaded
 * config records (~/.claude.json + <projectDir>/.mcp.json). Raw server labels are
 * never serialized or emitted.
 */
export function resolveGbrainMcpServersFromRecords(opts: {
  userConfig?: Record<string, unknown> | null;
  projectConfig?: Record<string, unknown> | null;
  projectDir?: string;
  remoteMcpUrl?: string;
} = {}): McpServerKindMap {
  const out = new Map<string, McpServerKind>();
  const remoteHost = normalizeMcpUrl(opts.remoteMcpUrl);
  const userCfg = opts.userConfig;
  if (userCfg) {
    if (userCfg.mcpServers) ingestServersRecord(userCfg.mcpServers, out, remoteHost);
    const projects = userCfg.projects;
    if (projects && typeof projects === 'object' && !Array.isArray(projects)) {
      const projMap = projects as Record<string, { mcpServers?: unknown } | undefined>;
      if (opts.projectDir) {
        for (const rec of findAncestorProjectServersOrdered(projMap, opts.projectDir)) {
          ingestServersRecord(rec, out, remoteHost);
        }
      } else {
        for (const entry of Object.values(projMap)) {
          if (entry?.mcpServers) ingestServersRecord(entry.mcpServers, out, remoteHost);
        }
      }
    }
  }
  if (opts.projectConfig?.mcpServers) {
    ingestServersRecord(opts.projectConfig.mcpServers, out, remoteHost);
  }
  return out;
}

/**
 * Classify an MCP server label against the transient RAM map.
 * When a server label is absent from local config, only canonical gbrain labels
 * (gbrain / gbrain-local / gbrain-io) resolve as GBrain; other server names
 * classify as other_mcp so foreign tools with matching names are ignored.
 */
export function classifyMcpServerLabel(label: string, map?: McpServerKindMap): McpServerKind {
  const known = map?.get(label);
  if (known) return known;
  const lower = label.toLowerCase();
  if (lower === 'gbrain-io' || lower === 'gbrain_io' || lower === 'gbrain-hosted' || lower === 'gbrain-remote') {
    return 'remote_gbrain';
  }
  if (isDefaultGbrainLabel(label)) return 'local_gbrain';
  return 'other_mcp';
}

export interface BashGbrainWriteInfo {
  subcommand: string;
  op: string;
  hasJsonFlag: boolean;
  hasDryRun: boolean;
  /** Transient RAM-only target tokens extracted from command flags/args. Never emitted. */
  rawArgText: string;
}

const BASH_TOOL_NAMES = new Set(['Bash', 'bash', 'execute_command', 'shell']);

/** Tokenize a simple shell segment respecting single/double quotes (bounded O(n)). */
function splitShellTokens(segment: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      const next = segment[i + 1];
      if (next !== undefined && (next === '"' || next === "'" || next === '\\' || /\s/.test(next))) {
        escape = true;
        continue;
      }
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

/** Split a shell command string on unquoted &&, ||, ;, or | boundaries. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let escape = false;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      i++;
      continue;
    }
    if (ch === '|') {
      if (cur.trim()) segments.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

/**
 * Detect a Bash tool call invoking `gbrain <write-subcmd>` (remember, put, edit,
 * append, capture, forget, correct). Ignores echo/print statements and read-only
 * gbrain subcommands.
 */
export function detectBashGbrainWrite(toolName: string, input: unknown): BashGbrainWriteInfo | null {
  if (!BASH_TOOL_NAMES.has(toolName)) return null;
  if (!input || typeof input !== 'object') return null;
  const cmd = (input as Record<string, unknown>).command;
  if (typeof cmd !== 'string' || !cmd.includes('gbrain')) return null;

  for (const segment of splitShellSegments(cmd.slice(0, 16_384))) {
    const tokens = splitShellTokens(segment);
    let idx = 0;
    // Skip leading VAR=val env assignments
    while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)) idx++;
    if (idx >= tokens.length) continue;

    // Recognize gbrain, /path/to/gbrain, C:\...\gbrain.exe, bun src/cli.ts, or bun run gbrain
    const head = tokens[idx]!;
    const base = (head.split(/[\/\\]/).pop() ?? head).toLowerCase();
    let subIdx = -1;
    if (base === 'gbrain' || base === 'gbrain.exe') {
      subIdx = idx + 1;
    } else if ((base === 'bun' || base === 'node') && tokens[idx + 1] === 'run' && tokens[idx + 2]?.toLowerCase().endsWith('gbrain')) {
      subIdx = idx + 3;
    } else if (
      (base === 'bun' || base === 'node') &&
      tokens[idx + 1] &&
      /(?:^|[\/\\])gbrain[\/\\](?:src|dist)[\/\\]cli\.(?:ts|js)$/i.test(tokens[idx + 1]!)
    ) {
      subIdx = idx + 2;
    } else {
      continue;
    }

    // Skip leading global flags before the subcommand (--brain X, --source X, --json)
    let hasJsonFlag = false;
    let hasDryRun = false;
    while (subIdx < tokens.length && tokens[subIdx]!.startsWith('-')) {
      const f = tokens[subIdx]!;
      if (f === '--json' || f === '--json=true') hasJsonFlag = true;
      if (f === '--dry-run' || f === '--dry-run=true') hasDryRun = true;
      if (f === '--brain' || f === '--source' || f === '--source-id' || f === '--timeout') subIdx += 2;
      else subIdx += 1;
    }
    if (subIdx >= tokens.length) continue;

    const sub = tokens[subIdx]!;
    const op = BASH_WRITE_SUBCMD_TO_OP[sub];
    if (!op) continue;

    const rest = tokens.slice(subIdx + 1);
    for (const tok of rest) {
      if (tok === '--json' || tok === '--json=true') hasJsonFlag = true;
      if (tok === '--dry-run' || tok === '--dry-run=true') hasDryRun = true;
    }
    return {
      subcommand: sub,
      op,
      hasJsonFlag,
      hasDryRun,
      rawArgText: rest.filter((t) => !t.startsWith('--') || t.includes('=')).join(' '),
    };
  }
  return null;
}

/**
 * Lightweight pre-filter used by claude-code-jsonl.ts when collectWriteResultMeta
 * is enabled: returns true ONLY for tool_use blocks that could be a GBrain
 * memory/housekeeping write or a Bash gbrain write command, so non-write tool
 * results (Read, Grep, Edit, recall, query) are NEVER retained or parsed.
 */
export function isCandidateWriteToolCall(toolName: string, input: unknown): boolean {
  if (MEMORY_WRITE_OPS.has(toolName) || NON_MEMORY_MUTATING_OPS.has(toolName)) return true;
  const mcp = parseMcpToolName(toolName);
  if (mcp && (MEMORY_WRITE_OPS.has(mcp.tool) || NON_MEMORY_MUTATING_OPS.has(mcp.tool))) return true;
  return detectBashGbrainWrite(toolName, input) !== null;
}
