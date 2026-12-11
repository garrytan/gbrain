/**
 * Pure Codex app-server protocol helpers: binary/schema probing, transport
 * validation, approval-policy mapping, approval request canonicalization, and
 * method-specific approval response encoding.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { spawnSync } from '../../core/spawn.ts';
import { safeHexEqual } from '../../core/timing-safe.ts';
import { canonicalizeJcs } from '../approvals.ts';
import { relayV2Sanitize, type RelayV2SanitizeOpts } from '../sanitize.ts';
import { sha256Hex } from '../store-rows.ts';
import type { RelayV2ApprovalActionKind } from '../types.ts';
import { RELAY_V2_MAX_UDS_PATH_BYTES, ensureVerifiedUdsDir } from '../worker-uds.ts';
import { buildCleanHarnessEnv } from './acp-stdio.ts';
import { locateExecutableBinary, type LocatedBinary } from './stream-helpers.ts';

export const CODEX_APP_SERVER_BIN_ENV_VAR = 'GBRAIN_RELAY_V2_CODEX_APP_SERVER_BIN' as const;
export const CODEX_APP_SERVER_SCHEMA_HASH_ENV_VAR = 'GBRAIN_RELAY_V2_CODEX_SCHEMA_HASH' as const;
export const CODEX_APP_SERVER_DRIVER_ID = 'codex-app-server' as const;

const REQUIRED_CODEX_SCHEMA_METHODS = ['thread/start', 'turn/start', 'turn/steer', 'turn/interrupt'] as const;

export type CodexApprovalPolicy = 'untrusted' | 'on-failure' | 'on-request' | 'never';

export function resolveCodexAppServerBinary(opts: {
  env?: Record<string, string | undefined>;
  overrideBin?: string;
  overrideArgs?: readonly string[];
} = {}): LocatedBinary {
  return locateExecutableBinary({
    defaultBin: 'codex',
    defaultArgs: [],
    envBinVar: CODEX_APP_SERVER_BIN_ENV_VAR,
    env: opts.env,
    overrideBin: opts.overrideBin,
    overrideArgs: opts.overrideArgs,
  });
}

export function resolvePinnedCodexSchemaHashesDetailed(opts: {
  pinnedSchemaHashes?: readonly string[];
  env?: Record<string, string | undefined>;
} = {}): { valid: string[]; invalid: string[]; configured: boolean } {
  const valid: string[] = [];
  const invalid: string[] = [];
  let configured = false;
  for (const raw of opts.pinnedSchemaHashes ?? []) {
    const trimmed = String(raw ?? '').trim().toLowerCase();
    if (!trimmed) continue;
    configured = true;
    if (/^[0-9a-f]{64}$/.test(trimmed)) valid.push(trimmed);
    else invalid.push(trimmed);
  }
  const envRaw = (opts.env ?? process.env)[CODEX_APP_SERVER_SCHEMA_HASH_ENV_VAR];
  if (typeof envRaw === 'string' && envRaw.trim().length > 0) {
    for (const part of envRaw.split(',')) {
      const trimmed = part.trim().toLowerCase();
      if (!trimmed) continue;
      configured = true;
      if (/^[0-9a-f]{64}$/.test(trimmed)) valid.push(trimmed);
      else invalid.push(trimmed);
    }
  }
  return { valid: [...new Set(valid)], invalid: [...new Set(invalid)], configured };
}

export function resolvePinnedCodexSchemaHashes(opts: {
  pinnedSchemaHashes?: readonly string[];
  env?: Record<string, string | undefined>;
} = {}): string[] {
  return resolvePinnedCodexSchemaHashesDetailed(opts).valid;
}

export function validateCodexListenTransport(
  listenUrl: string = 'stdio://',
): { kind: 'stdio'; listenArg: 'stdio://' } | { kind: 'unix'; listenArg: string; socketPath: string } {
  const trimmed = listenUrl.trim();
  if (trimmed === 'stdio://') return { kind: 'stdio', listenArg: 'stdio://' };
  if (trimmed.startsWith('unix://')) {
    const rawPath = trimmed.slice('unix://'.length);
    if (!rawPath || !isAbsolute(rawPath)) {
      throw new Error(`Codex app-server unix:// transport requires an absolute socket path: ${trimmed}`);
    }
    const socketPath = resolve(rawPath);
    if (Buffer.byteLength(socketPath, 'utf8') > RELAY_V2_MAX_UDS_PATH_BYTES) {
      throw new Error(`Codex app-server unix:// socket path exceeds ${RELAY_V2_MAX_UDS_PATH_BYTES} bytes`);
    }
    ensureVerifiedUdsDir(dirname(socketPath), 'codex app-server unix socket directory');
    return { kind: 'unix', listenArg: `unix://${socketPath}`, socketPath };
  }
  throw new Error(`Refusing unsupported Codex app-server transport '${trimmed}'; only stdio:// and local unix:// are permitted`);
}

function collectFilesSorted(rootDir: string, curDir = rootDir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(curDir, { withFileTypes: true })) {
    const full = join(curDir, entry.name);
    if (entry.isDirectory()) out.push(...collectFilesSorted(rootDir, full));
    else if (entry.isFile()) out.push(full);
  }
  return out.sort((a, b) => relative(rootDir, a).localeCompare(relative(rootDir, b)));
}

export interface CodexSchemaProbeResult {
  ok: boolean;
  schemaHash: string | null;
  error?: string;
  detail?: string;
}

export function probeCodexAppServerSchema(opts: {
  binary: LocatedBinary;
  env?: Record<string, string | undefined>;
  pinnedSchemaHashes?: readonly string[];
  timeoutMs?: number;
}): CodexSchemaProbeResult {
  if (!opts.binary.available) return { ok: false, schemaHash: null, error: 'binary_missing' };
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-codex-schema-'));
  try {
    if (process.platform !== 'win32') chmodSync(tmpDir, 0o700);
    const cleanEnv = buildCleanHarnessEnv({ harnessId: 'codex', baseEnv: opts.env });
    const res = spawnSync(
      opts.binary.command,
      [...opts.binary.args, 'app-server', 'generate-json-schema', '--out', tmpDir],
      { cwd: tmpDir, env: cleanEnv, encoding: 'utf8', timeout: Math.max(1_000, opts.timeoutMs ?? 10_000), maxBuffer: 8 * 1024 * 1024 },
    );
    if (res.error || res.status !== 0) {
      return {
        ok: false,
        schemaHash: null,
        error: 'schema_generation_failed',
        detail: res.error?.message ?? (typeof res.stderr === 'string' ? res.stderr.trim().slice(0, 200) : `exit_${res.status}`),
      };
    }

    const files = collectFilesSorted(tmpDir);
    const hash = createHash('sha256');
    const corpusParts: string[] = [];
    if (files.length > 0) {
      for (const f of files) {
        const rel = relative(tmpDir, f).replace(/\\/g, '/');
        const text = readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
        hash.update(rel + '\0' + text + '\0', 'utf8');
        corpusParts.push(text);
      }
    } else {
      const stdout = typeof res.stdout === 'string' ? res.stdout.replace(/\r\n/g, '\n').trim() : '';
      if (!stdout) return { ok: false, schemaHash: null, error: 'schema_empty' };
      hash.update(stdout, 'utf8');
      corpusParts.push(stdout);
    }

    const schemaHash = hash.digest('hex');
    const corpus = corpusParts.join('\n');
    for (const reqMethod of REQUIRED_CODEX_SCHEMA_METHODS) {
      if (!corpus.includes(reqMethod)) {
        return { ok: false, schemaHash, error: 'schema_missing_required_methods', detail: `Generated schema missing '${reqMethod}'` };
      }
    }
    const pinCheck = resolvePinnedCodexSchemaHashesDetailed({ pinnedSchemaHashes: opts.pinnedSchemaHashes, env: opts.env });
    if (pinCheck.invalid.length > 0) {
      return {
        ok: false,
        schemaHash,
        error: 'invalid_schema_hash_pin',
        detail: `Malformed Codex schema hash pin(s): expected 64-char hex SHA-256`,
      };
    }
    if (pinCheck.configured && !pinCheck.valid.some((p) => safeHexEqual(p, schemaHash))) {
      return { ok: false, schemaHash, error: 'schema_hash_mismatch', detail: `Expected pinned schema hash, got ${schemaHash}` };
    }
    return { ok: true, schemaHash };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { // silent-read-ok: best-effort cleanup
    }
  }
}

/**
 * Map Relay v2's abstract approval_policy onto Codex app-server's documented
 * approvalPolicy enum. Omits the field for 'harness_default'.
 */
export function mapRelayApprovalPolicyToCodex(policy?: string): CodexApprovalPolicy | undefined {
  if (!policy || policy === 'harness_default') return undefined;
  if (policy === 'ask_all') return 'untrusted';
  if (policy === 'ask_high_risk') return 'on-request';
  if (policy === 'untrusted' || policy === 'on-failure' || policy === 'on-request' || policy === 'never') {
    return policy;
  }
  return 'untrusted';
}

export function buildCodexApprovalResponse(
  method: string,
  decision: 'approve' | 'deny' | 'cancel',
  opts: {
    formValues?: Record<string, unknown>;
    requestedPermissions?: Record<string, unknown>;
    reason?: string;
  } = {},
): Record<string, unknown> {
  if (method === 'mcpServer/elicitation/request') {
    if (decision === 'approve') return { action: 'accept', content: opts.formValues ?? {} };
    if (decision === 'cancel') return { action: 'cancel' };
    return { action: 'decline', ...(opts.reason ? { reason: opts.reason } : {}) };
  }
  if (method === 'item/permissions/requestApproval') {
    if (decision === 'approve') return { permissions: opts.requestedPermissions ?? {}, scope: 'turn' };
    return { permissions: {} };
  }
  if (decision === 'approve') return { decision: 'accept' };
  if (decision === 'cancel') return { decision: 'cancel' };
  return { decision: 'decline', ...(opts.reason ? { reason: opts.reason } : {}) };
}

function normalizeRelPath(rawPath: string, workspaceRoot: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '.';
  if (!isAbsolute(trimmed)) return trimmed.replace(/\\/g, '/');
  return (relative(resolve(workspaceRoot), resolve(trimmed)) || '.').replace(/\\/g, '/');
}

export function extractFileChangeProposal(
  params: Record<string, unknown>,
  proposal: Record<string, unknown> | null,
  workspaceRoot: string,
): { pathsRel: string[]; op: string; diffPayload: unknown } | null {
  const merged = proposal ? { ...proposal, ...params } : params;
  const rawPaths: string[] = [];
  let op = typeof merged.op === 'string' ? merged.op : 'modify';
  const changes = Array.isArray(merged.changes)
    ? merged.changes
    : Array.isArray(proposal?.changes)
      ? proposal.changes
      : null;
  if (changes && changes.length > 0) {
    for (const c of changes) {
      if (c && typeof c === 'object') {
        const rec = c as Record<string, unknown>;
        const p =
          typeof rec.path === 'string'
            ? rec.path
            : typeof rec.path_rel === 'string'
              ? rec.path_rel
              : typeof rec.filePath === 'string'
                ? rec.filePath
                : '';
        if (p.trim()) rawPaths.push(p.trim());
        if (typeof rec.kind === 'string' && op === 'modify') op = rec.kind;
        else if (typeof rec.op === 'string' && op === 'modify') op = rec.op;
      }
    }
  }
  for (const key of ['paths', 'files'] as const) {
    const arr = merged[key] ?? proposal?.[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) rawPaths.push(item.trim());
        else if (item && typeof item === 'object') {
          const p = (item as Record<string, unknown>).path ?? (item as Record<string, unknown>).filePath;
          if (typeof p === 'string' && p.trim()) rawPaths.push(p.trim());
        }
      }
    }
  }
  for (const key of ['path_rel', 'path', 'filePath'] as const) {
    const v = merged[key] ?? proposal?.[key];
    if (typeof v === 'string' && v.trim()) rawPaths.push(v.trim());
  }
  const pathsRel = [...new Set(rawPaths.map((p) => normalizeRelPath(p, workspaceRoot)).filter((p) => p.length > 0))].sort();
  if (pathsRel.length === 0) return null;
  const normOp = ['create', 'modify', 'delete', 'chmod'].includes(op) ? op : 'modify';
  const diffPayload = changes ?? merged.diff ?? proposal?.diff ?? { paths_rel: pathsRel, op: normOp };
  return { pathsRel, op: normOp, diffPayload };
}

export function mapCodexApprovalRequest(
  method: string,
  params: Record<string, unknown>,
  workspaceRoot: string,
  sanitizeOpts: RelayV2SanitizeOpts,
  proposal: Record<string, unknown> | null = null,
): {
  actionKind: RelayV2ApprovalActionKind;
  action: Record<string, unknown>;
  displayTitle: string;
  displaySummary: string;
  formSchema?: Record<string, unknown>;
  urlTarget?: string;
  requestedPermissions?: Record<string, unknown>;
} {
  if (method === 'item/commandExecution/requestApproval') {
    const argv =
      Array.isArray(params.argv) && params.argv.length > 0 && params.argv.every((x) => typeof x === 'string' && x.length > 0)
        ? (params.argv as string[])
        : Array.isArray(params.command) && params.command.length > 0 && params.command.every((x) => typeof x === 'string' && x.length > 0)
          ? (params.command as string[])
          : typeof params.command === 'string' && params.command.trim().length > 0
            ? ['sh', '-c', params.command]
            : null;
    if (argv) {
      const cwdRel = normalizeRelPath(typeof params.cwd === 'string' ? params.cwd : '.', workspaceRoot);
      const envKeys = Array.isArray(params.env_keys) ? params.env_keys.filter((k): k is string => typeof k === 'string') : [];
      return {
        actionKind: 'command',
        action: { argv, cwd_rel: cwdRel, env_keys: envKeys },
        displayTitle: `Run command: ${argv[0]}`,
        displaySummary: `Execute ${argv.join(' ').slice(0, 200)} in ${cwdRel}`,
      };
    }
    return {
      actionKind: 'permission',
      action: { capability: 'command_execution', scope: sha256Hex(canonicalizeJcs(params)) },
      displayTitle: 'Run command execution',
      displaySummary: 'Codex command execution approval',
    };
  }

  if (method === 'item/fileChange/requestApproval') {
    const extracted = extractFileChangeProposal(params, proposal, workspaceRoot);
    if (!extracted) throw new Error('missing_file_change_proposal');
    const pathRel = extracted.pathsRel[0]!;
    const computedDiffSha = sha256Hex(
      canonicalizeJcs({ paths_rel: extracted.pathsRel, op: extracted.op, diff: extracted.diffPayload }),
    );
    if (params.diff_sha256 !== undefined) {
      if (
        typeof params.diff_sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/i.test(params.diff_sha256) ||
        !safeHexEqual(params.diff_sha256.toLowerCase(), computedDiffSha)
      ) {
        throw new Error('diff_sha256_mismatch');
      }
    }
    const diffSha = computedDiffSha;
    const action: Record<string, unknown> = {
      path_rel: pathRel,
      ...(extracted.pathsRel.length > 1 ? { paths_rel: extracted.pathsRel } : {}),
      op: extracted.op,
      diff_sha256: diffSha,
    };
    return {
      actionKind: 'file_change',
      action,
      displayTitle: `${extracted.op} file: ${pathRel}${extracted.pathsRel.length > 1 ? ` (+${extracted.pathsRel.length - 1})` : ''}`,
      displaySummary: `Codex file ${extracted.op} on ${extracted.pathsRel.join(', ').slice(0, 180)} (sha256:${diffSha.slice(0, 12)})`,
    };
  }

  if (method === 'mcpServer/elicitation/request') {
    const mode = params.mode === 'url' || typeof params.url === 'string' || typeof params.url_https === 'string' ? 'url' : 'form';
    if (mode === 'url') {
      const urlHttps = typeof params.url_https === 'string' && params.url_https.trim() ? params.url_https.trim() : typeof params.url === 'string' ? params.url.trim() : '';
      let domain = typeof params.registrable_domain === 'string' ? params.registrable_domain.trim() : '';
      if (!domain && urlHttps) {
        try { domain = new URL(urlHttps).hostname.toLowerCase(); } catch { // silent-read-ok: invalid URL fails validation
        }
      }
      return {
        actionKind: 'elicitation_url',
        action: { url_https: urlHttps, registrable_domain: domain },
        displayTitle: `MCP elicitation URL: ${domain || 'external'}`,
        displaySummary: typeof params.message === 'string' ? params.message.slice(0, 240) : `Open ${domain}`,
        urlTarget: urlHttps,
      };
    }
    const rawSchema =
      params.requestedSchema && typeof params.requestedSchema === 'object' && !Array.isArray(params.requestedSchema)
        ? (params.requestedSchema as Record<string, unknown>)
        : params.form_schema && typeof params.form_schema === 'object' && !Array.isArray(params.form_schema)
          ? (params.form_schema as Record<string, unknown>)
          : { type: 'object', properties: {} };
    const sanSchema = relayV2Sanitize(rawSchema, sanitizeOpts);
    if (!sanSchema.ok) throw new Error('elicitation_form_schema_secret_blocked');
    const cleanSchema = sanSchema.value as Record<string, unknown>;
    const schemaSha = sha256Hex(canonicalizeJcs(cleanSchema));
    return {
      actionKind: 'elicitation_form',
      action: { schema_sha256: schemaSha },
      displayTitle: 'MCP elicitation form',
      displaySummary: typeof params.message === 'string' ? params.message.slice(0, 240) : `Form schema ${schemaSha.slice(0, 12)}`,
      formSchema: cleanSchema,
    };
  }

  const rawPerms =
    params.permissions && typeof params.permissions === 'object' && !Array.isArray(params.permissions)
      ? (params.permissions as Record<string, unknown>)
      : null;
  const capability =
    typeof params.capability === 'string' && params.capability.trim()
      ? params.capability.trim()
      : typeof params.permission === 'string' && params.permission.trim()
        ? params.permission.trim()
        : rawPerms && Object.keys(rawPerms).length > 0
          ? Object.keys(rawPerms).sort().join(',')
          : method;
  const requestedPermissions = rawPerms ? { ...rawPerms } : { [capability]: true };
  const scope =
    typeof params.scope === 'string' && params.scope.trim()
      ? params.scope.trim()
      : `params_sha256:${sha256Hex(canonicalizeJcs(requestedPermissions))}`;
  return {
    actionKind: 'permission',
    action: { capability, scope },
    displayTitle: `Grant permission: ${capability}`,
    displaySummary: `Permission ${capability} on ${scope}`,
    requestedPermissions,
  };
}
