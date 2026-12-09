/**
 * `gbrain remote` subcommands (multi-topology v1, Tier B; updated in GST-6066).
 *
 * Two thin-client convenience commands that round-trip through the host's
 * HTTP MCP endpoint:
 *
 *   - `gbrain remote ping`        : lightweight read-only `whoami` round-trip
 *                                    probe (works on read-only grants and
 *                                    repo-less hosted brains).
 *   - `gbrain remote ping --sync` : submit_job(sync) → poll get_job → exit when
 *                                    terminal (requires admin scope + git-backed
 *                                    filesystem source).
 *   - `gbrain remote doctor`      : run_doctor MCP op → render the host's
 *                                    DoctorReport → exit 0/1 based on status.
 *
 * Both require a thin-client install (config.json with remote_mcp).
 * Local installs get a clear error pointing them at the local equivalents.
 *
 * Polling design (ping --sync): backoff curve is 1s × 30s, then 5s × 5min,
 * then 10s. Default cap 15min, override with `--timeout`.
 */

import { loadConfig, isThinClient } from '../core/config.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { callRemoteTool, listRemoteTools, unpackToolResult, RemoteMcpError } from '../core/mcp-client.ts';
import type { DoctorReport, Check } from './doctor.ts';
import { fixLine } from './doctor/check-fix.ts';

interface RemoteFlags {
  json: boolean;
  sync: boolean;
  timeoutMs: number;
}

function parseFlags(args: string[], opts: { allowSync?: boolean } = {}): RemoteFlags {
  const json = args.includes('--json');
  const sync = args.includes('--sync');
  let timeoutMs = 15 * 60 * 1000;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--json') continue;
    if (a === '--sync' && opts.allowSync) continue;
    if (a === '--timeout' && opts.allowSync) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        if (json) console.log(JSON.stringify({ status: 'error', reason: 'invalid_params', message: '--timeout requires a duration (e.g. 5m, 90s).' }));
        else console.error('Error: --timeout requires a duration (e.g. 5m, 90s).');
        process.exit(2);
      }
      timeoutMs = parseDuration(next) ?? timeoutMs;
      i++;
      continue;
    }
    if (a === '--source' || a === '--brain') {
      const msg = `${a} is not supported on \`gbrain remote\`: the remote server resolves its single configured brain and grant source.`;
      if (json) console.log(JSON.stringify({ status: 'error', reason: 'invalid_params', message: msg }));
      else console.error(`Error: ${msg}`);
      process.exit(2);
    }
    if (a.startsWith('-')) {
      const msg = `Unknown or unsupported flag for \`gbrain remote\`: ${a}`;
      if (json) console.log(JSON.stringify({ status: 'error', reason: 'invalid_params', message: msg }));
      else console.error(`Error: ${msg}`);
      process.exit(2);
    }
  }
  return { json, sync, timeoutMs };
}

function parseDuration(s: string): number | null {
  const m = s.match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const unit = m[2] ?? 'ms';
  switch (unit) {
    case 'ms': return n;
    case 's': return n * 1000;
    case 'm': return n * 60_000;
    case 'h': return n * 3_600_000;
  }
  return null;
}

export async function runRemote(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  const config = loadConfig();
  if (!isThinClient(config)) {
    console.error(
      '`gbrain remote` requires thin-client mode. This install has no remote_mcp config.\n' +
      'Run `gbrain init --mcp-only` to set up thin-client mode, or use the local CLI directly.',
    );
    process.exit(1);
  }
  const subArgs = args.slice(1);

  if (sub === 'ping') {
    return runRemotePing(config!, subArgs);
  }
  if (sub === 'doctor') {
    return runRemoteDoctorCli(config!, subArgs);
  }
  console.error(`Unknown subcommand: gbrain remote ${sub}\n`);
  printHelp();
  process.exit(1);
}

function printHelp(): void {
  console.log('Usage: gbrain remote <subcommand>');
  console.log('');
  console.log('Subcommands:');
  console.log('  ping            Verify connectivity and grant identity via read-only whoami.');
  console.log('  ping --sync     Queue a remote sync job on the host and wait for completion (admin + git-backed source).');
  console.log('  doctor          Run brain health checks on the remote host and render the report.');
  console.log('');
  console.log('Flags:');
  console.log('  --sync          ping only: trigger a host sync job instead of a read-only whoami probe.');
  console.log('  --json          Emit structured JSON instead of human output.');
  console.log('  --timeout DUR   ping --sync only: max wait (e.g. 5m, 30m, 90s). Default: 15m.');
}

async function runRemotePing(config: NonNullable<ReturnType<typeof loadConfig>>, args: string[]): Promise<void> {
  const { json, sync, timeoutMs } = parseFlags(args, { allowSync: true });
  if (getCliOptions().brain) {
    const msg = '--brain is not supported on a thin-client install: the remote server is a single brain.';
    if (json) console.log(JSON.stringify({ status: 'error', reason: 'invalid_params', message: msg }));
    else console.error(`Error: ${msg}`);
    process.exit(2);
  }
  if (sync) {
    return runRemoteSyncPing(config, { json, timeoutMs });
  }

  const startMs = Date.now();
  let identity: Record<string, unknown> | null = null;
  let whoamiFallbackReason: string | null = null;
  let fallbackToolsCount: number | null = null;
  try {
    const res = await callRemoteTool(config, 'whoami', {});
    const unpacked = unpackToolResult<unknown>(res);
    if (!unpacked || typeof unpacked !== 'object' || Array.isArray(unpacked)) {
      throw new Error('whoami returned an invalid response payload');
    }
    identity = unpacked as Record<string, unknown>;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (isWhoamiSurfaceUnavailable(msg)) {
      try {
        const listed = await listRemoteTools(config);
        whoamiFallbackReason = msg;
        fallbackToolsCount = listed.length;
      } catch (fallbackErr) {
        failWhoamiPing(fallbackErr, json);
      }
    } else {
      failWhoamiPing(e, json);
    }
  }

  const latencyMs = Date.now() - startMs;
  if (!identity) {
    if (json) {
      console.log(JSON.stringify({
        status: 'ok',
        mode: 'tools_list',
        mcp_url: config.remote_mcp!.mcp_url,
        latency_ms: latencyMs,
        whoami_unavailable: whoamiFallbackReason,
        available_operations_count: fallbackToolsCount,
      }));
    } else {
      console.log(
        `Remote host reachable (${latencyMs}ms) — authenticated tools/list succeeded (ops=${fallbackToolsCount ?? 0}; whoami not exposed on this grant/surface).`,
      );
    }
    process.exit(0);
  }
  const transport = typeof identity.transport === 'string' ? identity.transport : null;
  const scopes = Array.isArray(identity.scopes) ? identity.scopes.filter((s): s is string => typeof s === 'string') : [];
  const profile = typeof identity.profile === 'string' ? identity.profile : null;
  const writeSource = typeof identity.write_source === 'string' ? identity.write_source : null;
  const readSources = Array.isArray(identity.read_sources) ? identity.read_sources.filter((s): s is string => typeof s === 'string') : [];
  const availCount = Array.isArray(identity.available_operations) ? identity.available_operations.length : null;

  if (json) {
    console.log(JSON.stringify({
      status: 'ok',
      mode: 'whoami',
      mcp_url: config.remote_mcp!.mcp_url,
      latency_ms: latencyMs,
      transport,
      scopes,
      profile,
      write_source: writeSource,
      read_sources: readSources,
      available_operations_count: availCount,
    }));
  } else {
    const scopeLabel = scopes.length ? scopes.join(', ') : 'none';
    const opsLabel = availCount === null ? 'unknown' : String(availCount);
    console.log(
      `Remote host reachable (${latencyMs}ms) — transport=${transport ?? 'unknown'}, scopes=[${scopeLabel}], write_source=${writeSource ?? 'none'}, ops=${opsLabel}.`,
    );
  }
  process.exit(0);
}

/**
 * Opt-in `gbrain remote ping --sync`: submits a `sync` job over MCP, polls
 * until terminal state, exits 0 on completed / 1 otherwise. Backoff curve:
 * 1s for first 30s, then 5s for the next 5min, then 10s. Total wait capped at
 * --timeout (default 15min).
 */
async function runRemoteSyncPing(
  config: NonNullable<ReturnType<typeof loadConfig>>,
  opts: { json: boolean; timeoutMs: number },
): Promise<void> {
  const { json, timeoutMs } = opts;

  let submitted: { id: number; name?: string; status?: string };
  try {
    const res = await callRemoteTool(config, 'submit_job', {
      name: 'sync',
      data: {},
    });
    submitted = unpackToolResult<{ id: number; name?: string; status?: string }>(res);
  } catch (e) {
    failSyncPing(e, json);
  }

  if (!submitted?.id) {
    failSyncPing(new Error('submit_job returned no job id'), json);
  }

  if (!json) {
    console.error(`Submitted sync job #${submitted.id} on ${config.remote_mcp!.mcp_url}. Waiting...`);
  }

  const startMs = Date.now();
  let lastState = submitted.status ?? 'waiting';
  let attempt = 0;

  while (Date.now() - startMs < timeoutMs) {
    const elapsed = Date.now() - startMs;
    const intervalMs = elapsed < 30_000 ? 1000 : elapsed < 5 * 60_000 ? 5000 : 10_000;
    await sleep(intervalMs);
    attempt++;

    let job: { id: number; status: string; error_text?: string; failed_reason?: string };
    try {
      const res = await callRemoteTool(config, 'get_job', { id: submitted.id });
      job = unpackToolResult<{ id: number; status: string; error_text?: string; failed_reason?: string }>(res);
    } catch (e) {
      // Network blip mid-poll: log and keep going. Surface only if persistent.
      if (!json) console.error(`  poll #${attempt} failed (${e instanceof Error ? e.message : String(e)}); continuing...`);
      continue;
    }

    if (job.status !== lastState) {
      lastState = job.status;
      if (!json) console.error(`  job #${submitted.id} → ${job.status}`);
    }

    const terminal = ['completed', 'failed', 'dead', 'cancelled'];
    if (terminal.includes(job.status)) {
      const ok = job.status === 'completed';
      const failReason = job.error_text ?? job.failed_reason;
      if (json) {
        console.log(JSON.stringify({
          status: ok ? 'success' : 'error',
          mode: 'sync',
          job_id: submitted.id,
          state: job.status,
          ...(failReason ? { failed_reason: failReason } : {}),
          elapsed_ms: Date.now() - startMs,
        }));
      } else {
        console.log(ok
          ? `\nsync complete (${Math.round((Date.now() - startMs) / 1000)}s).`
          : `\nsync ended ${job.status}${failReason ? `: ${failReason}` : ''}.`);
      }
      process.exit(ok ? 0 : 1);
    }
  }

  // Timeout
  if (json) {
    console.log(JSON.stringify({
      status: 'error',
      mode: 'sync',
      reason: 'timeout',
      job_id: submitted.id,
      last_state: lastState,
      message: `ping timed out after ${Math.round(timeoutMs / 1000)}s; check job ${submitted.id} on the host.`,
    }));
  } else {
    console.error(`\nping timed out after ${Math.round(timeoutMs / 1000)}s. Job #${submitted.id} is still ${lastState}.`);
    console.error(`Run \`gbrain jobs get ${submitted.id}\` on the host to inspect.`);
  }
  process.exit(1);
}

function failWhoamiPing(e: unknown, json: boolean): never {
  const msg = e instanceof Error ? e.message : String(e);
  const reason = e instanceof RemoteMcpError ? e.reason : 'unknown';
  if (json) {
    console.log(JSON.stringify({ status: 'error', mode: 'whoami', reason, message: msg }));
  } else {
    console.error(`Remote ping failed: ${msg}`);
  }
  process.exit(1);
}

function isWhoamiSurfaceUnavailable(message: string): boolean {
  const jsonStart = message.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(message.slice(jsonStart)) as Record<string, unknown>;
      const code = typeof parsed?.code === 'string' ? parsed.code : '';
      const err = typeof parsed?.error === 'string' ? parsed.error : '';
      if (code === 'unknown_tool' || code === 'operation_not_allowed' || err === 'unknown_operation') return true;
    } catch { /* fall through to pattern match */ }
  }
  return /\bunknown_tool\b|\bunknown_operation\b|\boperation_not_allowed\b|\bunknown:\s*whoami\b|unknown tool|tool .*not found|method not found|-32601|outside this client'?s approved operation snapshot/i.test(message);
}

function failSyncPing(e: unknown, json: boolean): never {
  const msg = e instanceof Error ? e.message : String(e);
  const reason = e instanceof RemoteMcpError ? e.reason : 'unknown';
  if (json) {
    console.log(JSON.stringify({ status: 'error', mode: 'sync', reason, message: msg }));
  } else {
    console.error(`Failed to submit remote sync (--sync): ${msg}`);
    if (reason === 'auth' || reason === 'auth_after_refresh' || /admin|insufficient_scope|permission_denied/i.test(msg)) {
      console.error('Hint: `gbrain remote ping --sync` requires admin scope on a git-backed filesystem source. Omit `--sync` for a read-only connectivity ping.');
    } else if (/filesystem|local_path|repo|connector|unsupported/i.test(msg)) {
      console.error('Hint: `gbrain remote ping --sync` only runs on git-backed filesystem sources (not repo-less or connector-only brains). Omit `--sync` for a read-only connectivity ping.');
    }
  }
  process.exit(1);
}

/**
 * Calls run_doctor on the remote host, renders the structured DoctorReport
 * the same way local doctor renders --json output, and exits 0/1 based on
 * status (healthy → 0, warnings/unhealthy → 0/1 respectively).
 */
async function runRemoteDoctorCli(config: NonNullable<ReturnType<typeof loadConfig>>, args: string[]): Promise<void> {
  const { json } = parseFlags(args);

  let report: DoctorReport;
  try {
    const res = await callRemoteTool(config, 'run_doctor', {});
    report = unpackToolResult<DoctorReport>(res);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const reason = e instanceof RemoteMcpError ? e.reason : 'unknown';
    if (json) {
      console.log(JSON.stringify({ status: 'error', reason, message: msg }));
    } else {
      console.error(`Failed to run remote doctor: ${msg}`);
      if (reason === 'auth' || reason === 'auth_after_refresh') {
        console.error('Hint: run_doctor requires admin scope. Re-register the client with `--scopes read,write,admin`.');
      }
    }
    process.exit(1);
  }

  if (json) {
    console.log(JSON.stringify(report));
  } else {
    renderDoctorReport(report);
  }
  process.exit(report.status === 'unhealthy' ? 1 : 0);
}

function renderDoctorReport(report: DoctorReport): void {
  console.log('\nGBrain Health Check (remote host)');
  console.log('=================================');
  for (const c of report.checks) {
    const icon = c.status === 'ok' ? (c.severity === 'info' ? 'INFO' : 'OK') : c.status === 'warn' ? 'WARN' : 'FAIL';
    console.log(`  [${icon}] ${c.name}: ${c.message}`);
    const fix = c.status === 'ok' ? null : fixLine(c.fix);
    if (fix) console.log(`    Fix: ${fix}`);
  }
  console.log(`\nHealth score: ${report.health_score}/100. Status: ${report.status}.`);
  if (report.status === 'unhealthy') {
    const fails = report.checks.filter((c: Check) => c.status === 'fail');
    if (fails.length > 0) {
      console.log('\nFailures:');
      for (const f of fails) {
        console.log(`  - ${f.name}: ${f.message}`);
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
