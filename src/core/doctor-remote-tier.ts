/**
 * #6696 B2 + GST-6559 (E4): thin-client `gbrain doctor --tier ops` and `--only <check>`.
 *
 * The thin client asks the serve what it lists for this token (tools/list,
 * already filtered by scope) and, when a compact surface advertises
 * `request_tools`, probes `request_tools { tools }` at most once for missing
 * doctor capabilities. A parameter is sent only where advertised:
 *
 *   1. `run_doctor` lists `tier` / `only` -> the serve runs the ops sections
 *      (admin scope) and the client prints that report;
 *   2. otherwise, when every requested check is one the bands cover (or the
 *      tier is ops) and `get_brain_health` is listed or discovered -> the
 *      read-scope bands, shown as checks (a token without admin lands here);
 *   3. otherwise (genuine absence, empty descriptor list, or unsupported
 *      check/tier) -> one structured nonzero handoff `doctor_tier_unavailable`:
 *      run doctor on the brain host. Transport, timeout, rate-limit, auth, and
 *      malformed-reply failures stay distinct with bounded recovery and a
 *      redacted trace/correlation ID and are never misclassified as an old host.
 */
import { randomUUID } from 'node:crypto';
import type { GBrainConfig } from './config.ts';
import { callRemoteTool, listRemoteTools, RemoteMcpError, unpackToolResult } from './mcp-client.ts';
import { isScopeErrorCode } from './error-catalogue.ts';
import { opError, type OperationError } from './ops/contract.ts';
import { renderCliError, shellQuote } from './agent-output.ts';
import { setCliExitVerdict, writeJsonDocument } from './cli-force-exit.ts';
import { PAGE_CHECK_NAMES } from './doctor-categories.ts';

/** The checks `get_brain_health` answers, and the band each is read from. */
export const BAND_CHECKS: ReadonlySet<string> = new Set(['persistence_capacity', 'persistence_terminal_failures']);

interface BandsResult {
  status: string;
  capacity: { band: string; days: string; max_pct_band: string; forecast: string };
  write_failures: { band: string; active_blockers: string; window_days: number | null };
  [section: string]: unknown;
}
interface ScopedCheck { name: string; status: 'ok' | 'warn' | 'fail'; message: string; details?: Record<string, unknown> }

/** Bands as doctor checks: `low` warns, `critical` fails, `unknown` warns with health unknown (never a clear band). */
export function bandChecks(bands: BandsResult, only: ReadonlySet<string> | null): ScopedCheck[] {
  const checks: ScopedCheck[] = [];
  const c = bands.capacity;
  if (!only || only.has('persistence_capacity')) {
    const status = c.band === 'critical' ? 'fail' : c.band === 'ok' ? 'ok' : 'warn';
    checks.push({ name: 'persistence_capacity', status, details: { band: c.band, days: c.days, max_pct_band: c.max_pct_band, forecast: c.forecast, ...(c.band === 'unknown' ? { health: 'unknown' } : {}) },
      message: c.band === 'unknown' ? 'Write capacity could not be read on the serve. Health is unknown.'
        : `Write capacity band ${c.band} (highest use ${c.max_pct_band}%, days to exhaustion ${c.days.replaceAll('_', ' ')}).${c.band === 'ok' ? '' : ' Run on the brain host: gbrain doctor --only persistence_capacity --json'}` });
  }
  const f = bands.write_failures;
  if (!only || only.has('persistence_terminal_failures')) {
    const blocked = f.active_blockers !== 'none' && f.active_blockers !== 'unknown';
    checks.push({ name: 'persistence_terminal_failures', status: f.band === 'unknown' || blocked ? 'warn' : 'ok',
      details: { band: f.band, active_blockers: f.active_blockers, window_days: f.window_days, ...(f.band === 'unknown' ? { health: 'unknown' } : {}) },
      message: f.band === 'unknown' ? 'Write failures could not be read on the serve. Health is unknown.'
        : `Unresolved write failures in your sources: ${f.band}; active blockers: ${f.active_blockers}.${blocked ? ' Run on the brain host: gbrain doctor --only persistence_terminal_failures --json' : ''}` });
  }
  return checks;
}

const VALID_DOCTOR_TIERS: ReadonlySet<string> = new Set(['ops', 'quick', 'standard', 'deep']);
const SAFE_TRACE_ID_RE = /^[A-Za-z0-9._:-]{4,64}$/;

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Extract a safe server correlation/request id, or mint a redacted local trace id. */
function redactedTraceId(err?: unknown): string {
  if (err instanceof RemoteMcpError && err.detail) {
    const d = err.detail as Record<string, unknown>;
    for (const key of ['correlation_id', 'trace_id', 'request_id']) {
      const val = d[key];
      if (typeof val === 'string' && SAFE_TRACE_ID_RE.test(val)) return val;
    }
  }
  return `drt-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** Strip bearer tokens, query strings, and basic auth credentials from unexpected failure text. */
function redactFailureText(raw: string): string {
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/(https?:\/\/)([^\s/@:]+:[^\s/@]+@)/gi, '$1[redacted]@')
    .replace(/([?&](?:token|key|secret|auth|code|access_token)=)[^&#\s]+/gi, '$1[redacted]')
    .slice(0, 240);
}

function isSurfaceOrScopeDenial(e: RemoteMcpError): boolean {
  const code = e.detail?.code;
  const canonical = e.detail?.canonical_code;
  const reason = e.detail?.reason;
  if (isScopeErrorCode(code, canonical, reason)) return true;
  return code === 'tool_not_in_surface' || canonical === 'tool_not_in_surface';
}

/**
 * Validate and parse `request_tools { tools }` descriptor replies.
 * Reads `tools[].inputSchema.properties` (never `listRemoteTools`'s internal `params`).
 */
export function parseRequestedToolDefs(raw: unknown): { ok: true; tools: Map<string, string[]> } | { ok: false; detail: string } {
  if (!isPlainRecord(raw)) return { ok: false, detail: 'request_tools reply is not a JSON object' };
  if (!Array.isArray(raw.tools)) return { ok: false, detail: 'request_tools reply is missing a tools array' };
  const parsed = new Map<string, string[]>();
  for (let i = 0; i < raw.tools.length; i++) {
    const entry = raw.tools[i];
    if (!isPlainRecord(entry) || typeof entry.name !== 'string' || entry.name.trim().length === 0) {
      return { ok: false, detail: `request_tools reply tools[${i}] is missing a valid tool name` };
    }
    const schema = entry.inputSchema;
    if (schema !== undefined && !isPlainRecord(schema)) {
      return { ok: false, detail: `request_tools reply tools[${i}] (${entry.name}) has a malformed inputSchema` };
    }
    const props = schema?.properties;
    if (props !== undefined && !isPlainRecord(props)) {
      return { ok: false, detail: `request_tools reply tools[${i}] (${entry.name}) has malformed inputSchema.properties` };
    }
    parsed.set(entry.name, props ? Object.keys(props) : []);
  }
  return { ok: true, tools: parsed };
}

const VALID_DOCTOR_STATUSES = new Set(['healthy', 'degraded', 'warnings', 'unhealthy']);

function isValidDoctorReport(v: unknown): v is { status: string; checks: unknown[] } {
  if (!isPlainRecord(v)) return false;
  return typeof v.status === 'string' && VALID_DOCTOR_STATUSES.has(v.status) && Array.isArray(v.checks);
}

function isValidBandsResult(v: unknown): v is BandsResult {
  if (!isPlainRecord(v)) return false;
  if (!isPlainRecord(v.capacity) || !isPlainRecord(v.write_failures)) return false;
  return (
    typeof v.capacity.band === 'string' &&
    typeof v.capacity.days === 'string' &&
    typeof v.capacity.max_pct_band === 'string' &&
    typeof v.capacity.forecast === 'string' &&
    typeof v.write_failures.band === 'string' &&
    typeof v.write_failures.active_blockers === 'string'
  );
}

/** Build the brain-host argv matching the thin-client doctor request so handoffs suggest the right flags. */
function hostDoctorArgv(req: { tier?: string; only: ReadonlySet<string> | null; alert?: boolean; priority?: string }): string[] {
  const argv = ['gbrain', 'doctor'];
  if (req.alert) argv.push('--alert');
  if (req.priority && req.priority !== 'all') argv.push('--priority', req.priority);
  if (req.tier && VALID_DOCTOR_TIERS.has(req.tier)) argv.push('--tier', req.tier);
  const isDefaultAlertOnly = Boolean(
    req.alert && req.only && req.only.size === PAGE_CHECK_NAMES.size && [...req.only].every((n) => PAGE_CHECK_NAMES.has(n)),
  );
  if (req.only && req.only.size > 0 && !isDefaultAlertOnly) argv.push('--only', [...req.only].join(','));
  if (argv.length === 2) argv.push('--tier', 'ops');
  argv.push('--json');
  return argv;
}

/** Write a rendered CLI error through writeJsonDocument in --json mode so fd 1 stays clean. */
async function emitCliError(err: OperationError, json: boolean): Promise<void> {
  const out = renderCliError(err, { json, command: 'doctor', tty: !!process.stderr.isTTY });
  if (json && out.stdout) {
    await writeJsonDocument(out.stdout, (t) => { process.stdout.write(t.endsWith('\n') ? t : `${t}\n`); });
  } else {
    if (out.stdout) process.stdout.write(out.stdout);
    if (out.stderr) process.stderr.write(out.stderr);
  }
  setCliExitVerdict(out.exitCode);
}

/** Render transport, timeout, rate-limit, auth, or malformed-reply errors distinctly (never as doctor_tier_unavailable). */
async function emitRemoteFailure(
  err: unknown,
  stage: 'tools/list' | 'request_tools' | 'run_doctor' | 'get_brain_health',
  req: { label: string; json: boolean },
): Promise<void> {
  const traceId = redactedTraceId(err);
  const remoteDoctorFix = {
    argv: ['gbrain', 'remote', 'doctor', '--json'],
    consent: [] as never[],
    actor: 'agent' as const,
    requires_exclusive: false,
    why: 'Checks remote MCP connectivity, OAuth token minting, and server health without changing brain state.',
  };

  if (err instanceof RemoteMcpError) {
    const isRateLimited =
      err.reason === 'rate_limited'
      || (err.reason === 'network' && err.detail?.status === 429)
      || (err.reason === 'tool_error' && (err.detail?.code === 'rate_limited' || err.detail?.code === 'too_many_requests'));
    if (isRateLimited) {
      const waitS = typeof err.detail?.retry_after_s === 'number' && Number.isFinite(err.detail.retry_after_s)
        ? err.detail.retry_after_s
        : undefined;
      const retryMs = waitS !== undefined ? Math.max(1, Math.round(waitS * 1000)) : undefined;
      const opErr = opError(
        'rate_limited',
        `Remote brain rate-limited ${stage} while answering gbrain doctor ${req.label} (trace ${traceId}).`,
        waitS !== undefined
          ? `Wait ${waitS}s, then re-run the same command or check connectivity with gbrain remote doctor --json.`
          : 'Wait briefly, then re-run the same command or check connectivity with gbrain remote doctor --json.',
        {
          why: err.detail?.why ?? 'The remote host enforced a rate limit; this does not mean the host lacks the doctor ops tier.',
          fix: { ...remoteDoctorFix, actor: 'provider' },
        },
      );
      opErr.detail = retryMs !== undefined ? `retry_after_ms=${retryMs} trace_id=${traceId}` : `trace_id=${traceId}`;
      await emitCliError(opErr, req.json);
      return;
    }

    if (err.reason === 'network' && err.detail?.kind === 'timeout') {
      const opErr = opError(
        'timeout',
        `Timed out waiting for remote ${stage} while running gbrain doctor ${req.label} (trace ${traceId}).`,
        'Check remote reachability with gbrain remote doctor --json, then re-run once the host responds.',
        {
          why: 'The remote request timed out before returning a tool descriptor or health result; this does not prove the host lacks doctor.',
          fix: remoteDoctorFix,
        },
      );
      opErr.detail = `stage=${stage} trace_id=${traceId}`;
      await emitCliError(opErr, req.json);
      return;
    }

    if (err.reason === 'auth' || err.reason === 'auth_after_refresh') {
      const code = err.detail?.code === 'access_member_disabled' ? 'access_member_disabled' : 'permission_denied';
      const opErr = opError(
        code,
        `Remote authentication failed during ${stage} for gbrain doctor ${req.label} (trace ${traceId}): ${redactFailureText(err.message)}`,
        'Verify remote credentials with gbrain remote doctor --json or ask the host operator to check this OAuth client.',
        {
          why: 'Authentication failed before doctor capabilities could be inspected.',
          fix: remoteDoctorFix,
        },
      );
      opErr.detail = `stage=${stage} trace_id=${traceId}`;
      await emitCliError(opErr, req.json);
      return;
    }

    if (err.reason === 'parse') {
      const opErr = opError(
        'internal_error',
        `Remote ${stage} returned a malformed reply for gbrain doctor ${req.label} (trace ${traceId}): ${redactFailureText(err.message)}`,
        'Run gbrain remote doctor --json and inspect the serve logs using the trace ID.',
        {
          why: 'The remote host returned an unparseable response; this is a protocol/server error rather than an outdated host.',
          fix: remoteDoctorFix,
        },
      );
      opErr.detail = `stage=${stage} reason=malformed_response trace_id=${traceId}`;
      await emitCliError(opErr, req.json);
      return;
    }

    const opErr = opError(
      'unavailable',
      `Remote ${stage} failed for gbrain doctor ${req.label} (trace ${traceId}): ${redactFailureText(err.message)}`,
      'Run gbrain remote doctor --json to verify connectivity, then retry once the host is reachable.',
      {
        why: `The remote call failed (${err.reason}); this does not mean the host predates the doctor ops tier.`,
        fix: remoteDoctorFix,
      },
    );
    opErr.detail = `stage=${stage} reason=${err.reason} trace_id=${traceId}`;
    await emitCliError(opErr, req.json);
    return;
  }

  const msg = err instanceof Error ? redactFailureText(err.message) : redactFailureText(String(err));
  const opErr = opError(
    'internal_error',
    `Unexpected failure during remote ${stage} for gbrain doctor ${req.label} (trace ${traceId}): ${msg}`,
    'Run gbrain remote doctor --json and share the trace ID with the host operator if this persists.',
    {
      why: 'An unexpected error interrupted remote doctor capability discovery or execution.',
      fix: remoteDoctorFix,
    },
  );
  opErr.detail = `stage=${stage} trace_id=${traceId}`;
  await emitCliError(opErr, req.json);
}

async function emitMalformedReply(
  stage: 'request_tools' | 'run_doctor' | 'get_brain_health',
  reason: string,
  req: { label: string; json: boolean },
): Promise<void> {
  const traceId = redactedTraceId();
  const opErr = opError(
    'internal_error',
    `Remote ${stage} returned a malformed payload for gbrain doctor ${req.label} (trace ${traceId}): ${reason}.`,
    'Run gbrain remote doctor --json and inspect the serve version/logs using the trace ID.',
    {
      why: 'The remote response did not match the expected MCP tool descriptor or health band schema; this is not treated as an outdated host.',
      fix: {
        argv: ['gbrain', 'remote', 'doctor', '--json'],
        consent: [],
        actor: 'agent',
        requires_exclusive: false,
        why: 'Checks remote MCP connectivity and server health.',
      },
    },
  );
  opErr.detail = `stage=${stage} reason=malformed_response trace_id=${traceId}`;
  await emitCliError(opErr, req.json);
}

/** `tier` / `only` as parsed by the doctor dispatch (src/cli/commands/doctor.ts); `label` names the request in the handoff. */
export async function runScopedRemoteDoctor(config: GBrainConfig, req: { tier?: string; only: ReadonlySet<string> | null; json: boolean; label: string; alert?: boolean; priority?: string }): Promise<void> {
  const { tier, only, json } = req;
  if (tier !== undefined && !VALID_DOCTOR_TIERS.has(tier)) {
    await emitCliError(
      opError('invalid_params', `Unknown doctor tier: ${tier}`, 'Valid tiers: ops, quick, standard, deep.'),
      json,
    );
    return;
  }
  const hostArgv = hostDoctorArgv(req);
  const hostCmd = shellQuote(hostArgv);
  const handoff = async (why: string, canUpgradeServe = true) => {
    const suggestion = canUpgradeServe
      ? `Run ${hostCmd} on the brain host, or upgrade and restart its serve.`
      : `Run ${hostCmd} on the brain host.`;
    await emitCliError(
      opError('doctor_tier_unavailable', `The remote brain cannot answer gbrain doctor ${req.label} for this client: ${why}`,
        suggestion, {
          fix: {
            argv: hostArgv,
            consent: [],
            actor: 'host_admin',
            requires_exclusive: false,
            why: canUpgradeServe
              ? 'Runs the requested doctor command on the brain host (or after upgrading and restarting its serve).'
              : 'Runs the requested doctor command on the brain host.',
          },
        }),
      json,
    );
  };
  if (req.priority !== undefined && req.priority !== 'all') return handoff(`--priority ${req.priority} runs only on the brain host (the serve does not filter by priority).`, false);
  if (tier !== undefined && tier !== 'ops') return handoff(`only the ops tier is served remotely (the ${tier} tier runs on the brain host).`, false);

  let listed: Array<{ name: string; params: string[] }>;
  try {
    listed = await listRemoteTools(config);
  } catch (e) {
    return emitRemoteFailure(e, 'tools/list', req);
  }

  const toolsByName = new Map<string, string[]>();
  for (const t of listed) toolsByName.set(t.name, t.params);

  const needs = [...(tier ? ['tier'] : []), ...(only ? ['only'] : [])];
  const bandsCover = !only || [...only].every((n) => BAND_CHECKS.has(n));
  const hasAdequateDoctor = () => {
    const p = toolsByName.get('run_doctor');
    return Boolean(p && needs.every((n) => p.includes(n)));
  };

  // Compact surfaces (e.g. starter) hide run_doctor / get_brain_health behind request_tools.
  // Probe request_tools AT MOST ONCE, and ONLY when advertised by tools/list (never on core).
  if (!hasAdequateDoctor() && toolsByName.has('request_tools')) {
    const probeNames: string[] = ['run_doctor'];
    if (bandsCover && !toolsByName.has('get_brain_health')) probeNames.push('get_brain_health');
    let rawDiscovery: unknown;
    try {
      rawDiscovery = unpackToolResult<unknown>(await callRemoteTool(config, 'request_tools', { tools: probeNames }));
    } catch (e) {
      return emitRemoteFailure(e, 'request_tools', req);
    }
    const parsed = parseRequestedToolDefs(rawDiscovery);
    if (!parsed.ok) {
      return emitMalformedReply('request_tools', parsed.detail, req);
    }
    for (const [name, params] of parsed.tools) {
      toolsByName.set(name, params);
    }
  }

  if (hasAdequateDoctor()) {
    let rawReport: unknown;
    let doctorDenied = false;
    try {
      rawReport = unpackToolResult<unknown>(
        await callRemoteTool(config, 'run_doctor', { ...(tier ? { tier } : {}), ...(only ? { only: [...only] } : {}) }),
      );
    } catch (e) {
      if (e instanceof RemoteMcpError && isSurfaceOrScopeDenial(e)) {
        doctorDenied = true;
      } else {
        return emitRemoteFailure(e, 'run_doctor', req);
      }
    }
    if (!doctorDenied) {
      if (!isValidDoctorReport(rawReport)) {
        return emitMalformedReply('run_doctor', 'run_doctor reply is missing required status or checks fields', req);
      }
      if (req.alert) return printAlert(rawReport, json);
      return print(rawReport, json);
    }
  }

  if (bandsCover && toolsByName.has('get_brain_health')) {
    let rawBands: unknown;
    try {
      rawBands = unpackToolResult<unknown>(await callRemoteTool(config, 'get_brain_health', {}));
    } catch (e) {
      if (e instanceof RemoteMcpError && isSurfaceOrScopeDenial(e)) {
        return handoff(`this token cannot run ${only ? `the ${[...only].join(', ')} check(s)` : 'the ops tier'} remotely and the read-scope bands are not permitted for this client.`);
      }
      return emitRemoteFailure(e, 'get_brain_health', req);
    }
    if (!isValidBandsResult(rawBands)) {
      return emitMalformedReply('get_brain_health', 'get_brain_health reply is missing required capacity or write_failures band fields', req);
    }
    const checks = bandChecks(rawBands, only);
    const status = checks.some((c) => c.status === 'fail') ? 'unhealthy' : checks.some((c) => c.status === 'warn') ? 'warnings' : 'healthy';
    return print({ schema_version: 2, mode: 'bands', status, source: 'get_brain_health', ...(tier ? { tier } : {}), checks, bands: rawBands }, json);
  }

  const sawDoctor = toolsByName.has('run_doctor');
  const sawBands = toolsByName.has('get_brain_health');
  return handoff(sawDoctor || sawBands
    ? `this token cannot run ${only ? `the ${[...only].join(', ')} check(s)` : 'the ops tier'} remotely and the read-scope bands do not cover ${only ? 'them' : 'every ops section'}.`
    : 'the serve predates the doctor ops tier (run_doctor lists no tier or only parameter and get_brain_health is not served).');
}

/**
 * W4 `gbrain doctor --alert` on a thin client: the serve ran the page-class checks (run_doctor `only`); exit by its
 * alert verdict with this client's consecutive-unknown count. A serve older than the alert reports none: unknown.
 */
async function printAlert(report: Record<string, unknown>, json: boolean): Promise<void> {
  const { recordAlertStreak, alertExitCode, ALERT_DOCS } = await import('../commands/doctor/alert.ts');
  const served = report.alert as import('../commands/doctor/alert.ts').DoctorAlert | undefined;
  const alert = recordAlertStreak(served ?? { level: 'unknown', items: [], unknown: [], docs: ALERT_DOCS });
  if (!served && !json) process.stderr.write('[gbrain doctor] the remote serve predates doctor --alert, so the verdict is unknown; upgrade and restart it.\n');
  if (json) await writeJsonDocument(JSON.stringify({ ...report, alert }));
  else {
    console.log(`Alert (remote): ${alert.level}`);
    for (const item of alert.items) console.log(`  [ACT] ${item.check}: ${item.fix?.command ?? item.fix?.user_message ?? item.code}`);
    for (const item of alert.unknown) console.log(`  [UNKNOWN] ${item.check}: ${item.message}`);
  }
  setCliExitVerdict(alertExitCode(alert.level));
}

async function print(report: { status: string; checks: unknown[] } & Record<string, unknown>, json: boolean): Promise<void> {
  if (json) await writeJsonDocument(JSON.stringify(report));
  else {
    console.log(`\nGBrain Health Check (remote${report.mode === 'bands' ? ', bands' : report.tier ? `, ${report.tier} tier` : ''})`);
    for (const c of report.checks as ScopedCheck[]) console.log(`  [${c.status === 'ok' ? 'OK' : c.status === 'warn' ? 'WARN' : 'FAIL'}] ${c.name}: ${c.message}`);
  }
  setCliExitVerdict(report.status === 'unhealthy' ? 1 : 0);
}
