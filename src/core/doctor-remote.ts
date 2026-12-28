/**
 * Thin-client doctor (multi-topology v1).
 *
 * Replaces every DB-bound check from `runDoctor()` with a tighter set scoped
 * to "is the remote MCP we configured actually reachable?". Runs three
 * outbound HTTP probes via `src/core/remote-mcp-probe.ts` plus a config
 * integrity sanity check. Output shape matches the local doctor's `Check`
 * surface so JSON consumers can union the two without conditional logic.
 *
 * Called from `src/cli.ts`'s doctor branch when `isThinClient(loadConfig())`
 * returns true. Local doctor is bypassed entirely — no DB checks, no schema
 * version, no jsonb integrity. Those don't apply when there's no local DB.
 */

import type { GBrainConfig } from './config.ts';
import { discoverOAuth, mintClientCredentialsToken, smokeTestMcp } from './remote-mcp-probe.ts';
import { callRemoteTool, RemoteMcpError, unpackToolResult } from './mcp-client.ts';
import { isScopeErrorCode } from './error-catalogue.ts';
import { safeCompare, driftLevel, loadPromptState } from './thin-client-upgrade-prompt.ts';
import { VERSION } from '../version.ts';
import { writeJsonDocument } from './cli-force-exit.ts';

/** A status-only host's envelope on a failed check: the code, its fix and the words to relay. */
function statusOnlyDetail(env: Record<string, unknown> | undefined): Record<string, unknown> {
  return env ? { code: 'serve_status_only', fix: env.fix, user_message: env.user_message, retry_after_s: env.retry_after_s } : {};
}

export interface RemoteCheck {
  name: string;
  status: 'ok' | 'warn' | 'fail';
  message: string;
  detail?: Record<string, unknown>;
}

export interface RemoteDoctorReport {
  schema_version: 2;
  mode: 'thin-client';
  status: 'ok' | 'warn' | 'fail';
  mcp_url: string;
  issuer_url: string;
  oauth_client_id: string;
  oauth_scope?: string;
  checks: RemoteCheck[];
}

/**
 * Run thin-client doctor checks and either print to stdout (json or human)
 * or return the structured report. The `args` argument is the same array
 * passed to local `runDoctor`, so flags like `--json` are honored.
 */
export async function runRemoteDoctor(config: GBrainConfig, args: string[]): Promise<void> {
  const jsonOutput = args.includes('--json');
  const report = await collectRemoteDoctorReport(config);

  if (jsonOutput) {
    await writeJsonDocument(JSON.stringify(report));
  } else {
    printHumanReport(report);
  }

  if (report.status === 'fail') process.exit(1);
}

/**
 * v0.31.1: opts for collectRemoteDoctorReport.
 *
 * `skipScopeProbe` defaults to false. Set to true in test fixtures that
 * mock /mcp at JSON-RPC initialize level only — the MCP SDK Client used
 * by the scope probe hangs on shape mismatch and doesn't always honor
 * AbortSignal. Production callers always run the probe.
 *
 * Also honors GBRAIN_DOCTOR_SKIP_SCOPE_PROBE=1 for ops bypass; explicit
 * opts.skipScopeProbe wins.
 */
export interface CollectRemoteDoctorOpts {
  skipScopeProbe?: boolean;
}

/**
 * Pure data collector — separated from the print/exit logic so tests can
 * assert the report shape without intercepting stdout.
 */
export async function collectRemoteDoctorReport(
  config: GBrainConfig,
  opts: CollectRemoteDoctorOpts = {},
): Promise<RemoteDoctorReport> {
  const remote = config.remote_mcp;
  const checks: RemoteCheck[] = [];

  // 1. Config integrity. If the dispatch guard let us reach here at all,
  // remote_mcp is set, but defense-in-depth: validate the URL fields look
  // sane before issuing any HTTP. Catches typos that aren't covered by the
  // probe itself ("htttp://..." would otherwise produce a confusing
  // network-error message).
  if (!remote) {
    checks.push({
      name: 'config_integrity',
      status: 'fail',
      message: 'config has no remote_mcp section — runRemoteDoctor was called incorrectly',
    });
    return {
      schema_version: 2,
      mode: 'thin-client',
      status: 'fail',
      mcp_url: '',
      issuer_url: '',
      oauth_client_id: '',
      checks,
    };
  }

  const issuerOk = /^https?:\/\//i.test(remote.issuer_url);
  const mcpOk = /^https?:\/\//i.test(remote.mcp_url);
  if (!issuerOk || !mcpOk) {
    checks.push({
      name: 'config_integrity',
      status: 'fail',
      message: `URL fields malformed: issuer_url=${remote.issuer_url}, mcp_url=${remote.mcp_url}`,
    });
  } else {
    checks.push({
      name: 'config_integrity',
      status: 'ok',
      message: `mcp_url=${remote.mcp_url}, issuer_url=${remote.issuer_url}`,
    });
  }

  // Resolve the secret: env var wins, then config file value.
  const clientSecret = process.env.GBRAIN_REMOTE_CLIENT_SECRET ?? remote.oauth_client_secret;
  const clientSecretSource: 'env' | 'config' | 'none' = process.env.GBRAIN_REMOTE_CLIENT_SECRET
    ? 'env'
    : remote.oauth_client_secret
      ? 'config'
      : 'none';

  if (!clientSecret) {
    checks.push({
      name: 'oauth_credentials',
      status: 'fail',
      message: 'No client_secret available. Set GBRAIN_REMOTE_CLIENT_SECRET or rerun `gbrain init --mcp-only` with --oauth-client-secret.',
    });
    return {
      schema_version: 2,
      mode: 'thin-client',
      status: 'fail',
      mcp_url: remote.mcp_url,
      issuer_url: remote.issuer_url,
      oauth_client_id: remote.oauth_client_id,
      checks,
    };
  }

  checks.push({
    name: 'oauth_credentials',
    status: 'ok',
    message: `client_id=${remote.oauth_client_id}, secret_source=${clientSecretSource}`,
  });

  // 2. OAuth discovery
  const disco = await discoverOAuth(remote.issuer_url);
  if (!disco.ok) {
    checks.push({
      name: 'oauth_discovery',
      status: 'fail',
      message: disco.message,
      detail: { reason: disco.reason, ...(disco.status ? { status: disco.status } : {}), ...statusOnlyDetail(disco.status_only) },
    });
    return finalize(remote, checks);
  }
  checks.push({
    name: 'oauth_discovery',
    status: 'ok',
    message: `token_endpoint=${disco.metadata.token_endpoint}`,
  });

  // 3. Token round-trip
  const tokenRes = await mintClientCredentialsToken(disco.metadata.token_endpoint, remote.oauth_client_id, clientSecret);
  if (!tokenRes.ok) {
    checks.push({
      name: 'oauth_token',
      status: 'fail',
      message: tokenRes.message,
      detail: {
        reason: tokenRes.reason, ...(tokenRes.status ? { status: tokenRes.status } : {}),
        ...(tokenRes.retry_after_s !== undefined ? { retry_after_s: tokenRes.retry_after_s } : {}), ...statusOnlyDetail(tokenRes.status_only),
      },
    });
    return finalize(remote, checks);
  }
  checks.push({
    name: 'oauth_token',
    status: 'ok',
    message: `${tokenRes.token.token_type ?? 'bearer'} (scope=${tokenRes.token.scope ?? 'unspecified'}, expires_in=${tokenRes.token.expires_in ?? '?'})`,
    detail: { scope: tokenRes.token.scope ?? null, expires_in: tokenRes.token.expires_in ?? null },
  });

  // 4. MCP smoke
  const mcpRes = await smokeTestMcp(remote.mcp_url, tokenRes.token.access_token);
  if (!mcpRes.ok) {
    checks.push({
      name: 'mcp_smoke',
      status: 'fail',
      message: mcpRes.message,
      detail: { reason: mcpRes.reason, ...(mcpRes.status ? { status: mcpRes.status } : {}) },
    });
    return finalize(remote, checks, tokenRes.token.scope);
  }
  checks.push({
    name: 'mcp_smoke',
    status: 'ok',
    message: 'initialize round-trip succeeded',
  });

  // 5. v0.31.1 (CDX-5): scope-probe — verify the OAuth client actually has
  // the scopes its token claims. Calls a representative read op (always
  // safe), then a representative admin op (also read-only, no side effects).
  // Reports per-tier status with a pinpoint remediation hint when admin is
  // missing — the v0.29.2/v0.30.0 thin-clients without admin scope hit
  // `gbrain stats` / `gbrain history` and fail today; this check surfaces
  // the gap during `gbrain remote doctor` instead of mid-command.
  //
  // Skippable via opts.skipScopeProbe (preferred for tests) OR
  // GBRAIN_DOCTOR_SKIP_SCOPE_PROBE=1 (env-flag for ops bypass) — the MCP
  // SDK Client hangs on JSON-RPC shape mismatch in fixtures that don't
  // implement full tools/call.
  const grantedScope = tokenRes.token.scope ?? '';
  const skipProbe = opts.skipScopeProbe || process.env.GBRAIN_DOCTOR_SKIP_SCOPE_PROBE === '1';
  if (!skipProbe) {
    const scopeResult = await probeScopes(config);
    checks.push(buildScopeCheck(grantedScope, scopeResult));
  }

  // 5b. v0.42.0.0 D11: thin-client orphan_ratio check via MCP find_orphans.
  //
  // Mirrors the local runDoctor `orphan_ratio` check but routes through
  // the find_orphans MCP op (same canonical findOrphans() data fn under
  // the hood) and emits an OPERATOR-POINTING hint instead of the
  // self-fix hint — thin-client users can't run `gbrain extract links
  // --by-mention` against a brain they don't host. Hint asks them to
  // ping the brain operator at the configured public URL.
  //
  // Skippable via the same `skipScopeProbe` flag so hermetic fixtures
  // that don't implement find_orphans on /mcp don't hang. find_orphans
  // is a `read` scope op so even minimal-scope thin-clients can call it.
  if (!skipProbe) {
    checks.push(await runWhoamiCapabilitiesCheck(config, clientSecret));
  }

  if (!skipProbe) {
    checks.push(await runOrphanRatioCheck(config));
  }

  // 6. v0.31.11: thin-client version-drift check. Calls get_brain_identity
  // to compare local CLI version against remote brain version. Reports:
  //   - 'ok' when local >= remote OR drift is 'patch' (D8 policy: only
  //     minor/major drift is meaningful enough to flag in doctor)
  //   - 'warn' when minor/major drift detected; fix hint points at
  //     `gbrain upgrade` (or, if state shows a prior 'failed' attempt,
  //     points at the manual install path)
  //   - 'ok' (informational) when network unreachable / fetch throws —
  //     doctor MUST NOT fail loud on transient network issues; this check
  //     is informational, the earlier mcp_smoke would have already failed
  //     hard if the remote is genuinely down.
  if (!skipProbe) {
    checks.push(await runUpgradeDriftCheck(config));
  }

  return finalize(remote, checks, tokenRes.token.scope);
}

export interface WhoamiCapabilitiesPayload {
  transport?: unknown;
  client_id?: unknown;
  scopes?: unknown;
  profile?: unknown;
  write_source?: unknown;
  read_sources?: unknown;
  read_shared?: unknown;
  available_operations?: unknown;
  access?: {
    requester_scope?: {
      state?: unknown;
      refuses_at?: unknown;
      reason?: unknown;
      argv?: unknown;
    };
  };
}

export interface EvaluateWhoamiOptions {
  /** Require `transport === 'oauth'` (thin-client OAuth installs). */
  requireOAuth?: boolean;
  /** When set (and OAuth), require `payload.client_id === expectedClientId`. */
  expectedClientId?: string;
}

export interface EvaluatedRemoteWhoami {
  status: 'ok' | 'warn' | 'fail';
  reason?: 'invalid_response' | 'unexpected_transport' | 'client_id_mismatch' | 'requester_scope_required' | 'empty_read_sources' | 'requester_scope_grace' | 'requester_scope_unknown';
  message: string;
  transport: string | null;
  client_id: string | null;
  scopes: string[] | null;
  profile: string | null;
  write_source: string | null;
  read_sources: string[] | null;
  read_shared: boolean;
  available_operations_count: number | null;
  requester_scope_state: string | null;
  detail: Record<string, unknown>;
}

function redactRemoteSecrets(text: string, config: GBrainConfig, extraSecret?: string): string {
  let out = text;
  const secrets = [
    extraSecret,
    config.remote_mcp?.oauth_client_secret,
  ].filter((s): s is string => typeof s === 'string' && s.length > 0);
  for (const secret of secrets) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out
    .replace(/\bBearer\s+(?!key\b|token\b)[A-Za-z0-9._~+\/-]{6,}=*/g, 'Bearer [REDACTED]')
    .replace(/(authorization\s*:\s*bearer\s+)\S+/gi, '$1[REDACTED]')
    .replace(/client_secret=[^&\s"']+/gi, 'client_secret=[REDACTED]');
}

/**
 * Shared pure evaluator for remote `whoami` payloads used by both thin-client
 * `gbrain doctor` (`whoami_capabilities`) and `gbrain connect --install` /
 * `--replace` bounded launcher verification so both surfaces agree on
 * transport, client identity, `requester_scope_required`, and empty `read_sources`.
 */
export function evaluateRemoteWhoami(
  rawPayload: unknown,
  opts: EvaluateWhoamiOptions = {},
): EvaluatedRemoteWhoami {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return {
      status: 'fail',
      reason: 'invalid_response',
      message: 'whoami returned a non-object JSON payload',
      transport: null,
      client_id: null,
      scopes: null,
      profile: null,
      write_source: null,
      read_sources: null,
      read_shared: false,
      available_operations_count: null,
      requester_scope_state: null,
      detail: { reason: 'invalid_response' },
    };
  }
  const payload = rawPayload as WhoamiCapabilitiesPayload;
  const transport = typeof payload.transport === 'string' ? payload.transport : null;
  const clientId = typeof payload.client_id === 'string' && payload.client_id.length > 0 ? payload.client_id : null;
  const scopes = Array.isArray(payload.scopes) ? payload.scopes.filter((s): s is string => typeof s === 'string') : null;
  const profile = typeof payload.profile === 'string' ? payload.profile : null;
  const writeSource = typeof payload.write_source === 'string' ? payload.write_source : null;
  const readSources = Array.isArray(payload.read_sources)
    ? payload.read_sources.filter((s): s is string => typeof s === 'string')
    : null;
  const readShared = payload.read_shared === true;
  const availableOpsCount = Array.isArray(payload.available_operations) ? payload.available_operations.length : null;
  const reqScope = payload.access?.requester_scope;
  const reqScopeState = typeof reqScope?.state === 'string' ? reqScope.state : null;
  const detail: Record<string, unknown> = {
    transport,
    ...(clientId ? { client_id: clientId } : {}),
    scopes,
    profile,
    write_source: writeSource,
    read_sources: readSources,
    read_shared: readShared,
    available_operations_count: availableOpsCount,
    requester_scope_state: reqScopeState,
  };
  const base = {
    transport,
    client_id: clientId,
    scopes,
    profile,
    write_source: writeSource,
    read_sources: readSources,
    read_shared: readShared,
    available_operations_count: availableOpsCount,
    requester_scope_state: reqScopeState,
  };

  const allowedTransport = opts.requireOAuth ? transport === 'oauth' : (transport === 'oauth' || transport === 'legacy');
  if (!allowedTransport) {
    return {
      ...base,
      status: 'fail',
      reason: 'unexpected_transport',
      message: `whoami returned unexpected transport=${transport ?? 'missing'} (expected ${opts.requireOAuth ? 'oauth' : 'oauth or legacy'})`,
      detail,
    };
  }

  if (opts.expectedClientId && (opts.requireOAuth || transport === 'oauth') && clientId !== opts.expectedClientId) {
    return {
      ...base,
      status: 'fail',
      reason: 'client_id_mismatch',
      message: `whoami reported client_id=${clientId ?? 'missing'} (expected ${opts.expectedClientId})`,
      detail: { ...detail, expected_client_id: opts.expectedClientId },
    };
  }

  if (reqScopeState === 'refused') {
    const argv = Array.isArray(reqScope?.argv) ? reqScope.argv.filter((a): a is string => typeof a === 'string').join(' ') : null;
    return {
      ...base,
      status: 'fail',
      reason: 'requester_scope_required',
      message: `requester_scope_required: reads are refused until the brain host binds this connection to a member${argv ? ` (on host: ${argv})` : ''}.`,
      detail: { ...detail, requester_scope_reason: typeof reqScope?.reason === 'string' ? reqScope.reason : null },
    };
  }

  if (readSources !== null && readSources.length === 0 && !readShared) {
    return {
      ...base,
      status: 'fail',
      reason: 'empty_read_sources',
      message: `transport=${transport}: read_sources is empty with read_shared disabled (this connection cannot read any source; ask the brain host operator to grant a read source).`,
      detail: { ...detail, empty_read_sources: true },
    };
  }

  const opsLabel = availableOpsCount !== null ? `available_operations=${availableOpsCount}` : 'available_operations=unknown (older host)';
  const writeLabel = writeSource ? `write_source=${writeSource}` : 'write_source=none (read-only)';
  const readLabel = readSources ? `read_sources=[${readSources.join(',')}]` : 'read_sources=unspecified';

  if (reqScopeState === 'grace') {
    const refusesAt = typeof reqScope?.refuses_at === 'string' ? reqScope.refuses_at : null;
    return {
      ...base,
      status: 'warn',
      reason: 'requester_scope_grace',
      message: `transport=${transport}, ${readLabel}, ${writeLabel}, ${opsLabel}; requester_scope grace period active${refusesAt ? ` (refuses at ${refusesAt})` : ''} — bind this connection on the brain host.`,
      detail: { ...detail, refuses_at: refusesAt },
    };
  }

  if (reqScopeState === 'unknown') {
    return {
      ...base,
      status: 'warn',
      reason: 'requester_scope_unknown',
      message: `transport=${transport}, ${readLabel}, ${writeLabel}, ${opsLabel}; host requester_scope policy could not be read.`,
      detail,
    };
  }

  return {
    ...base,
    status: 'ok',
    message: `transport=${transport}, ${readLabel}, ${writeLabel}, ${opsLabel}`,
    detail,
  };
}

/**
 * Pure evaluator for the `whoami_capabilities` thin-client doctor check.
 * Verifies remote transport (`oauth` | `legacy`), surfaces `requester_scope_required`
 * or empty `read_sources`, and reports `available_operations` count without ever
 * failing a legitimate read-only grant (`write_source === null`).
 */
export function buildWhoamiCapabilitiesCheck(
  payload: WhoamiCapabilitiesPayload,
  opts: EvaluateWhoamiOptions = {},
): RemoteCheck {
  const evaluated = evaluateRemoteWhoami(payload, opts);
  return {
    name: 'whoami_capabilities',
    status: evaluated.status,
    message: evaluated.message,
    detail: evaluated.detail,
  };
}

/**
 * Live thin-client capability check via `whoami`. Surfaces auth/unreachable
 * failures, `requester_scope_required`, empty `read_sources`, and available
 * operation count while keeping all credentials redacted.
 */
export async function runWhoamiCapabilitiesCheck(config: GBrainConfig, extraSecret?: string): Promise<RemoteCheck> {
  let payload: WhoamiCapabilitiesPayload;
  try {
    const raw = await callRemoteTool(config, 'whoami', {}, { timeoutMs: 5000 });
    payload = unpackToolResult<WhoamiCapabilitiesPayload>(raw);
  } catch (e) {
    const rawMsg = e instanceof Error ? e.message : String(e);
    const message = redactRemoteSecrets(rawMsg, config, extraSecret);
    if (e instanceof RemoteMcpError) {
      const code = typeof e.detail?.code === 'string' ? e.detail.code : undefined;
      const status = typeof e.detail?.status === 'number' ? e.detail.status : null;
      if (code === 'requester_scope_required') {
        return {
          name: 'whoami_capabilities',
          status: 'fail',
          message: `requester_scope_required: ${message}`,
          detail: { reason: 'requester_scope_required', code },
        };
      }
      if (
        e.reason === 'auth_after_refresh'
        || status === 401
        || status === 403
        || isScopeErrorCode(e.detail?.code, e.detail?.canonical_code, e.detail?.reason)
      ) {
        return {
          name: 'whoami_capabilities',
          status: 'fail',
          message: `whoami authentication/authorization failed: ${message}`,
          detail: { reason: e.reason, ...(status !== null ? { status } : {}), ...(code ? { code } : {}) },
        };
      }
      if (e.reason === 'tool_error' && (/unknown tool|not found|hidden|not allowed/i.test(message) || code === 'method_not_found' || code === 'permission_denied')) {
        return {
          name: 'whoami_capabilities',
          status: 'warn',
          message: `whoami not available on this host/surface: ${message}`,
          detail: { reason: 'whoami_unavailable', ...(code ? { code } : {}) },
        };
      }
      return {
        name: 'whoami_capabilities',
        status: 'fail',
        message: `whoami failed (${e.reason}): ${message}`,
        detail: { reason: e.reason, ...(status !== null ? { status } : {}), ...(code ? { code } : {}) },
      };
    }
    return {
      name: 'whoami_capabilities',
      status: 'fail',
      message: `whoami failed: ${message}`,
      detail: { reason: 'error' },
    };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      name: 'whoami_capabilities',
      status: 'fail',
      message: 'whoami returned a non-object payload',
      detail: { reason: 'parse' },
    };
  }
  return buildWhoamiCapabilitiesCheck(payload, { expectedClientId: config.remote_mcp?.oauth_client_id || undefined });
}

/**
 * v0.42.0.0 D11: thin-client orphan_ratio check.
 *
 * Calls `find_orphans` MCP op (read scope) to get the same data the
 * local `gbrain doctor` `orphan_ratio` check uses. Computes the ratio,
 * applies the same thresholds (vacuous <100 entity, warn >0.5, fail
 * >0.8), but emits an OPERATOR-POINTING hint: thin-client users can't
 * run `gbrain extract links --by-mention` themselves — they need to
 * ping whoever runs the brain server.
 *
 * Errors non-fatal — informational check.
 */
export async function runOrphanRatioCheck(config: GBrainConfig): Promise<RemoteCheck> {
  type OrphanData = {
    orphans: unknown[];
    total_orphans: number;
    total_linkable: number;
    total_pages: number;
    excluded: number;
  };
  let data: OrphanData;
  try {
    const raw = await callRemoteTool(
      config,
      'find_orphans',
      { include_pseudo: false },
      { timeoutMs: 5000 },
    );
    data = unpackToolResult<OrphanData>(raw);
  } catch (e) {
    return {
      name: 'orphan_ratio',
      status: 'ok',
      message: 'orphan_ratio: could not query remote (informational; not a doctor failure)',
      detail: { network_error: e instanceof Error ? e.message : String(e) },
    };
  }
  // Entity-count gate uses total_linkable as a proxy (the underlying op
  // doesn't expose entity count directly; total_linkable is the same
  // denominator the local check uses).
  const entityCount = data.total_linkable;
  if (entityCount < 100) {
    return {
      name: 'orphan_ratio',
      status: 'ok',
      message: `Vacuous: ${entityCount} linkable pages (<100). Orphan ratio not meaningful at this scale.`,
    };
  }
  const ratio = entityCount > 0 ? data.total_orphans / entityCount : 0;
  const pct = (ratio * 100).toFixed(0);
  // Operator-pointing hint per D11 — thin-client users can't run the fix
  // locally; point them at the brain server's operator.
  const url = config.remote_mcp?.mcp_url ?? '<your brain server>';
  const hint =
    `Ask the brain operator at ${url} to run: gbrain extract links --by-mention --source db ` +
    `(auto-links entity mentions in body text).`;
  if (ratio > 0.8) {
    return {
      name: 'orphan_ratio',
      status: 'fail',
      message: `Orphan ratio ${pct}% (${data.total_orphans}/${entityCount} linkable pages have no links in either direction). ${hint}`,
    };
  }
  if (ratio > 0.5) {
    return {
      name: 'orphan_ratio',
      status: 'warn',
      message: `Orphan ratio ${pct}% (${data.total_orphans}/${entityCount} linkable pages have no links in either direction). ${hint}`,
    };
  }
  return {
    name: 'orphan_ratio',
    status: 'ok',
    message: `Orphan ratio ${pct}% (${data.total_orphans}/${entityCount} linkable pages)`,
  };
}

/**
 * v0.31.11: thin-client version-drift check. Surfaces remote-brain drift in
 * `gbrain doctor` so quiet/non-TTY users (who don't see the interactive
 * prompt) still learn about minor/major bumps. Pure data fetch + compare.
 *
 * Errors are non-fatal: any failure returns an 'ok' status with a
 * `network_error` detail. The earlier `mcp_smoke` check covers the
 * "remote is genuinely unreachable" case with a 'fail' status.
 */
export async function runUpgradeDriftCheck(config: GBrainConfig): Promise<RemoteCheck> {
  let remoteVersion: string;
  try {
    const raw = await callRemoteTool(config, 'get_brain_identity', {}, { timeoutMs: 2000 });
    const identity = unpackToolResult<{ version: string }>(raw);
    remoteVersion = identity.version;
  } catch (e) {
    return {
      name: 'thin_client_upgrade_drift',
      status: 'ok',
      message: 'could not fetch remote version (network or scope error); see other checks',
      detail: { error: e instanceof Error ? e.message : String(e), inconclusive: true },
    };
  }

  const cmp = safeCompare(VERSION, remoteVersion);
  if (cmp === null) {
    return {
      name: 'thin_client_upgrade_drift',
      status: 'ok',
      message: `version comparison inconclusive (local=${VERSION}, remote=${remoteVersion})`,
      detail: { local: VERSION, remote: remoteVersion, inconclusive: true },
    };
  }
  if (cmp >= 0) {
    return {
      name: 'thin_client_upgrade_drift',
      status: 'ok',
      message: `local v${VERSION} ≥ remote v${remoteVersion}`,
      detail: { local: VERSION, remote: remoteVersion },
    };
  }
  const level = driftLevel(VERSION, remoteVersion);
  if (level === 'patch') {
    return {
      name: 'thin_client_upgrade_drift',
      status: 'ok',
      message: `local v${VERSION}, remote v${remoteVersion} (patch drift; not flagged)`,
      detail: { local: VERSION, remote: remoteVersion, level },
    };
  }

  // Minor or major drift. Check the prompt-state file: if a prior 'failed'
  // attempt is recorded for this remote+version, point users at the manual
  // install path instead of the auto-upgrade command.
  let priorFailed = false;
  try {
    const state = loadPromptState();
    const entry = state.entries[config.remote_mcp?.mcp_url ?? ''];
    if (entry && entry.last_response === 'failed' && entry.last_prompted_remote_version === remoteVersion) {
      priorFailed = true;
    }
  } catch { /* state read is best-effort */ }

  const fixHint = priorFailed
    ? `Prior \`gbrain upgrade\` did not advance the binary. See https://github.com/garrytan/gbrain/releases for manual install.`
    : `Run \`gbrain upgrade\` to install v${remoteVersion}.`;

  return {
    name: 'thin_client_upgrade_drift',
    status: 'warn',
    message: `${level} upgrade available: local v${VERSION} → remote v${remoteVersion}. ${fixHint}`,
    detail: { local: VERSION, remote: remoteVersion, level, prior_failed: priorFailed },
  };
}

/**
 * v0.31.1: minimal probe of the read + admin scope tiers via two harmless
 * read-only MCP calls. Write tier is NOT probed (no benign write op exists
 * — every write would mutate state). Trust the granted-scope string for
 * write status.
 */
/** v0.31.1: exported for test access (test/oauth-scope-probe.test.ts). */
export interface ScopeProbeResult {
  read_ok: boolean;
  admin_ok: boolean;
  read_error?: string;
  admin_error?: string;
}

async function probeScopes(config: GBrainConfig): Promise<ScopeProbeResult> {
  const result: ScopeProbeResult = { read_ok: false, admin_ok: false };

  // Read tier: get_brain_identity is the cheapest read op (just returns
  // counters; no DB scan beyond the existing getStats).
  try {
    await callRemoteTool(config, 'get_brain_identity', {}, { timeoutMs: 1500 });
    result.read_ok = true;
  } catch (e) {
    if (e instanceof RemoteMcpError) {
      result.read_error = isScopeErrorCode(e.detail?.code, e.detail?.canonical_code, e.detail?.reason) ? 'missing_scope' : e.reason;
    } else {
      result.read_error = e instanceof Error ? e.message : String(e);
    }
  }

  // Admin tier: get_health is read-only (engine.getHealth is a SELECT) but
  // requires admin scope per operations.ts:1370.
  try {
    await callRemoteTool(config, 'get_health', {}, { timeoutMs: 1500 });
    result.admin_ok = true;
  } catch (e) {
    if (e instanceof RemoteMcpError) {
      result.admin_error = isScopeErrorCode(e.detail?.code, e.detail?.canonical_code, e.detail?.reason) ? 'missing_scope' : e.reason;
    } else {
      result.admin_error = e instanceof Error ? e.message : String(e);
    }
  }

  return result;
}

/** v0.31.1: exported for test access. */
export function buildScopeCheck(grantedScope: string, probe: ScopeProbeResult): RemoteCheck {
  // Status semantics — informational by default, escalates only on signals
  // we can KNOW indicate a scope problem (i.e. tool_error code='missing_scope').
  // Other probe failures (parse/network/timeout) might be transient or fixture
  // artifacts; report as 'ok' with `inconclusive` detail so doctor's overall
  // status doesn't flap on probe noise.
  //
  //   - read.missing_scope  → 'fail' (broken setup; nothing works)
  //   - admin.missing_scope → 'ok' when the grant never claimed admin (a
  //     read or read+write client is narrow by design; #8543 — doctor never
  //     recommends adding a scope), 'warn' only when the grant lists admin
  //     and the host still refuses it
  //   - both succeed        → 'ok'
  //   - other probe errors  → 'ok' with inconclusive=true
  const readMissing = !probe.read_ok && probe.read_error === 'missing_scope';
  const adminMissing = !probe.admin_ok && probe.admin_error === 'missing_scope';

  if (readMissing) {
    return {
      name: 'oauth_client_scopes_probe',
      status: 'fail',
      message: 'OAuth client lacks read scope. Re-register on the host with at least `--scopes read`.',
      detail: {
        granted: grantedScope || null,
        read_ok: false,
        admin_ok: probe.admin_ok,
      },
    };
  }
  if (adminMissing && !grantedScope.split(/[\s,]+/).includes('admin')) {
    return {
      name: 'oauth_client_scopes_probe',
      status: 'ok',
      message: `read works; this client was granted "${grantedScope || 'unspecified'}" without admin, so admin-only operations are refused by design. Nothing to fix.`,
      detail: {
        granted: grantedScope || null,
        read_ok: true,
        admin_ok: false,
        admin_granted: false,
      },
    };
  }
  if (adminMissing) {
    return {
      name: 'oauth_client_scopes_probe',
      status: 'warn',
      message:
        'admin scope MISSING (read works). On the host, re-register: ' +
        '`gbrain auth register-client <name> --grant-types client_credentials --scopes read,write,admin`',
      detail: {
        granted: grantedScope || null,
        read_ok: true,
        admin_ok: false,
        admin_error: probe.admin_error ?? null,
      },
    };
  }
  if (probe.read_ok && probe.admin_ok) {
    return {
      name: 'oauth_client_scopes_probe',
      status: 'ok',
      message: `read + admin scopes verified (write tier inferred from granted="${grantedScope || 'unspecified'}")`,
      detail: {
        granted: grantedScope || null,
        read_ok: true,
        admin_ok: true,
      },
    };
  }
  // Inconclusive: probe failed for non-scope reasons. Report as 'ok' so
  // unrelated probe transients don't escalate doctor's overall status,
  // but include the probe results for debugging.
  return {
    name: 'oauth_client_scopes_probe',
    status: 'ok',
    message: `scope probe inconclusive (granted="${grantedScope || 'unspecified'}"); commands will surface scope errors at call time if any`,
    detail: {
      granted: grantedScope || null,
      read_ok: probe.read_ok,
      admin_ok: probe.admin_ok,
      read_error: probe.read_error ?? null,
      admin_error: probe.admin_error ?? null,
      inconclusive: true,
    },
  };
}

function finalize(
  remote: NonNullable<GBrainConfig['remote_mcp']>,
  checks: RemoteCheck[],
  scope?: string,
): RemoteDoctorReport {
  const status: 'ok' | 'warn' | 'fail' = checks.some(c => c.status === 'fail')
    ? 'fail'
    : checks.some(c => c.status === 'warn')
      ? 'warn'
      : 'ok';
  return {
    schema_version: 2,
    mode: 'thin-client',
    status,
    mcp_url: remote.mcp_url,
    issuer_url: remote.issuer_url,
    oauth_client_id: remote.oauth_client_id,
    ...(scope ? { oauth_scope: scope } : {}),
    checks,
  };
}

function printHumanReport(report: RemoteDoctorReport): void {
  console.log('\nGBrain Health Check (thin-client)');
  console.log('=================================');
  console.log(`Mode:        ${report.mode}`);
  console.log(`Issuer URL:  ${report.issuer_url}`);
  console.log(`MCP URL:     ${report.mcp_url}`);
  console.log(`Client ID:   ${report.oauth_client_id}`);
  if (report.oauth_scope) console.log(`OAuth scope: ${report.oauth_scope}`);
  console.log('');

  for (const c of report.checks) {
    const icon = c.status === 'ok' ? '✓' : c.status === 'warn' ? '!' : '✗';
    console.log(`  [${icon}] ${c.name}: ${c.message}`);
  }
  console.log('');

  if (report.status === 'ok') {
    console.log('All checks passed. Thin-client connectivity to remote brain is healthy.');
  } else if (report.status === 'warn') {
    console.log('Connectivity has warnings — review above.');
  } else {
    console.log('Connectivity check FAILED — see error above.');
    console.log('Common fixes:');
    console.log('  - Confirm the host is reachable + `gbrain serve --http` is running.');
    console.log('  - Confirm OAuth credentials are valid (have the host operator re-mint via `gbrain auth register-client`).');
    console.log('  - Confirm `mcp_url` matches the path the host serves /mcp on (default: <issuer_url>/mcp).');
  }
}
