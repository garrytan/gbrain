/**
 * CLI→MCP gap-closure wave [OV6] — per-subcommand thin-client routing for the
 * commands whose reads/writes gained MCP ops: takes (list/search/scorecard/
 * calibration + the write verbs), search (modes/stats/tune, read-only forms),
 * jobs stats, cache stats, quarantine list, wakeshift watch (watch_job /
 * watch_write_request / watch_cron) and wakeshift accept-terms
 * (accept_wakeshift_terms). The salience/anomalies/
 * graph-query precedent, engine-free: each routable subcommand maps onto its
 * op over callRemoteTool; everything else returns false so the caller falls
 * through to refuseThinClient's pinpoint hint.
 *
 * Config-MUTATING forms stay host-side by design: `search modes --reset` and
 * `search tune --apply` (CDX-21), plus `search modes --source <mode>` (the
 * reset dry-run — previews what a reset would change on the host), `cache
 * clear|prune`, `quarantine scan|clear`, `takes extract|revisit`.
 */

import type { GBrainConfig } from '../core/config.ts';
import { callRemoteTool, extractNotices, unpackToolResult } from '../core/mcp-client.ts';
import { takeHostNotices } from '../cli/op-notices.ts';

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

function num(v: string | undefined): number | undefined {
  if (v === undefined) return undefined;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : undefined;
}

async function call(cfg: GBrainConfig, tool: string, args: Record<string, unknown>): Promise<unknown> {
  return unpackToolResult(await callRemoteTool(cfg, tool, args));
}

function printJson(result: unknown): void {
  console.log(JSON.stringify(result, null, 2));
}

/**
 * Recognized-but-malformed routable subcommand: print the SAME usage string
 * the host CLI prints (copied verbatim from src/commands/takes.ts) and exit 1.
 * Returning false here instead would fall through to the host-bound refusal
 * hint, which misleads (the subcommand IS routable — the args are just wrong).
 */
function usageExit(...lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(1);
}

/**
 * Route a thin-client invocation to its MCP op. Returns true when handled
 * (output printed); false ONLY when the subcommand is genuinely host-bound
 * and the caller should refuse with the hint. Routable subcommands with
 * invalid required args report a nonzero CLI verdict instead of returning
 * false. Take writes share the durable mutation parser, timeout and typed
 * receipt renderer; other remote op errors propagate to the dispatcher.
 */
export async function routeThinClientCommand(
  cfg: GBrainConfig,
  command: string,
  args: string[],
): Promise<boolean> {
  const sub = args[0];
  const rest = args.slice(1);

  // #8543: bare `serve` (or gbrain's own registration flags) is the stdio bridge to the remote brain; every other serve
  // form refuses here with a fix that keeps its flags, so the caller's generic refusal never renders `Fix: gbrain serve`.
  if (command === 'serve' && !args.includes('--help') && !args.includes('-h')) {
    const { parseBridgeServeArgs, serveThinClientRefusal } = await import('../mcp/remote-bridge-args.ts');
    const { exitCliError, usageError } = await import('../cli/cli-error.ts');
    const { getCliOptions } = await import('../core/cli-options.ts');
    if (getCliOptions().brain) exitCliError(usageError('--brain is not supported on a thin-client install: the remote server is a single brain.', 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).'), 'serve');
    const parsed = (() => { try { return parseBridgeServeArgs(args); } catch (error) { return exitCliError(error, 'serve'); } })();
    if (!parsed.bridge) return exitCliError(serveThinClientRefusal(parsed.refused, cfg.remote_mcp?.mcp_url ?? ''), 'serve');
    const { startRemoteStdioBridge } = await import('../mcp/remote-bridge.ts');
    const timeoutMs = getCliOptions().timeoutMs;
    await startRemoteStdioBridge(cfg, { surface: parsed.surface, advertise: parsed.advertise, sourceGuard: parsed.sourceGuard, ...(timeoutMs ? { timeoutMs } : {}) });
    return true;
  }

  if (command === 'sources' && sub === 'shared-skills') {
    if (rest.includes('--help') || rest.includes('-h')) {
      console.log((await import('./sources-shared-skills.ts')).SOURCES_SHARED_SKILLS_HELP);
      return true;
    }
    const [id, action] = rest.filter(arg => !arg.startsWith('-'));
    if (!id || !/^[a-z0-9-]{1,32}$/.test(id)) return false;
    const { sharedSkillsRemoteRefusal } = await import('../core/shared-skills/source-opt-out.ts');
    const { exitCliError } = await import('../cli/cli-error.ts');
    exitCliError(sharedSkillsRemoteRefusal(id, action === 'on' || action === 'off' ? action : 'status'), 'sources');
  }

  if (command === 'beliefs' && sub === 'changes' && !rest.includes('--help') && !rest.includes('-h')) {
    if (rest.includes('--source') || rest.some(a => a.startsWith('--source='))) return false; // the remote token names the source
    const { beliefsChangesArgs } = await import('./beliefs.ts');
    const { renderBeliefChanges } = await import('../core/belief/changes.ts');
    const { opError, OperationError } = await import('../core/ops/contract.ts');
    const { writeCliError } = await import('../cli/cli-error.ts');
    const { jsonRequested, setCliExitVerdict } = await import('../core/cli-force-exit.ts');
    try {
      const { entities, since } = beliefsChangesArgs(args);
      const result = await call(cfg, 'delta', { since, beliefs: true, ...(entities.length ? { entities: entities.join(',') } : {}) }) as { beliefs?: import('../core/belief/changes.ts').BeliefChanges };
      if (!result?.beliefs) throw opError('unavailable', 'The remote brain\'s delta does not return belief changes: the brain host runs a gbrain older than the belief ledger weekly diff.', 'Upgrade gbrain on the brain host (gbrain upgrade there).');
      if (jsonRequested(args)) printJson(result.beliefs);
      else console.log(renderBeliefChanges(result.beliefs));
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      setCliExitVerdict(writeCliError(error, 'beliefs', { json: jsonRequested(args) }));
    }
    return true;
  }

  if (command === 'transcripts' && sub === 'audit-unwritten') {
    const { runTranscriptsAuditUnwritten } = await import('./transcripts-audit-unwritten.ts');
    await runTranscriptsAuditUnwritten(rest, { isThinClient: true });
    return true;
  }

  if (command === 'config') {
    const { tryRunConfigThinClient } = await import('./config.ts');
    return tryRunConfigThinClient(args);
  }

  if (command === 'takes') {
    switch (sub) {
      case 'list': {
        const slug = rest[0] && !rest[0].startsWith('-') ? rest[0] : undefined;
        printJson(await call(cfg, 'takes_list', {
          ...(slug ? { page_slug: slug } : {}),
          ...(flagValue(rest, '--who') ? { holder: flagValue(rest, '--who') } : {}),
          ...(flagValue(rest, '--kind') ? { kind: flagValue(rest, '--kind') } : {}),
        }));
        return true;
      }
      case 'search': {
        const json = rest.includes('--json');
        let query: string | undefined;
        let limitRaw: string | undefined;
        let endOfOptions = false;
        for (let i = 0; i < rest.length; i++) {
          const a = rest[i]!;
          if (!endOfOptions && a === '--') { endOfOptions = true; continue; }
          if (!endOfOptions) {
            if (a === '--who' || a.startsWith('--who=') || a === '--holder' || a.startsWith('--holder=')) {
              const { exitCliError, usageError } = await import('../cli/cli-error.ts');
              exitCliError(
                usageError(
                  '`gbrain takes search` does not support --who/--holder on a thin client (the remote `takes_search` op has no holder filter).',
                  'Remove --who/--holder from `gbrain takes search`, or use `gbrain takes list --who <holder>` to filter by holder.',
                ),
                'takes',
                { json },
              );
            }
            if (a === '--semantic' || a.startsWith('--semantic=')) {
              const { exitCliError, usageError } = await import('../cli/cli-error.ts');
              exitCliError(
                usageError(
                  '`gbrain takes search --semantic` is not supported on a thin client (the remote `takes_search` op runs keyword trigram search only).',
                  'Drop --semantic for remote keyword search (`gbrain takes search "<query>"`), or run `gbrain takes search --semantic` on the brain host.',
                ),
                'takes',
                { json },
              );
            }
            if (a === '--json') continue;
            if (a === '--limit') {
              const next = rest[++i];
              if (next === undefined || next.startsWith('--')) {
                const { exitCliError, usageError } = await import('../cli/cli-error.ts');
                exitCliError(usageError('`gbrain takes search --limit` requires a positive integer.', 'Pass e.g. `--limit 20`.'), 'takes', { json });
              }
              limitRaw = next;
              continue;
            }
            if (a.startsWith('--limit=')) { limitRaw = a.slice('--limit='.length); continue; }
            if (a.startsWith('--')) {
              const { exitCliError, usageError } = await import('../cli/cli-error.ts');
              exitCliError(
                usageError(
                  `\`gbrain takes search\` does not support ${a.split('=')[0]} on a thin client.`,
                  'Use `gbrain takes search "<query>" [--limit N] [--json]`.',
                ),
                'takes',
                { json },
              );
            }
          }
          if (query === undefined) query = a;
        }
        if (!query) {
          usageExit('Usage: gbrain takes search "<query>" [--limit N] [--json]');
        }
        if (limitRaw !== undefined && (!/^\d+$/.test(limitRaw) || Number(limitRaw) <= 0)) {
          const { exitCliError, usageError } = await import('../cli/cli-error.ts');
          exitCliError(usageError(`Invalid --limit value ${JSON.stringify(limitRaw)}: expected a positive integer.`, 'Pass e.g. `--limit 20`.'), 'takes', { json });
        }
        const limit = num(limitRaw);
        const result = await call(cfg, 'takes_search', { query, ...(limit !== undefined ? { limit } : {}) });
        if (json || !Array.isArray(result)) {
          printJson(result);
        } else {
          const { formatTakesSearchHits } = await import('./takes-format.ts');
          console.log(formatTakesSearchHits(result, query));
        }
        return true;
      }
      case 'scorecard': {
        if (rest.includes('--group-by') || rest.includes('--min-n')) return false; // W7: private journal groups, host-bound
        const holder = rest[0] && !rest[0].startsWith('--') ? rest[0] : flagValue(rest, '--holder');
        printJson(await call(cfg, 'takes_scorecard', { ...(holder ? { holder } : {}) }));
        return true;
      }
      case 'calibration': {
        printJson(await call(cfg, 'takes_calibration', { ...(flagValue(rest, '--holder') ? { holder: flagValue(rest, '--holder') } : {}) }));
        return true;
      }
      case 'add':
      case 'update':
      case 'resolve':
      case 'supersede': {
        const { runTakesMutation } = await import('./takes-mutation.ts');
        await runTakesMutation(async () => { throw new Error('Remote takes cannot open a local engine.'); }, args, cfg);
        return true;
      }
      default:
        return false; // extract / revisit / unknown — host-bound, refuse with hint
    }
  }

  if (command === 'search') {
    if (sub === 'modes' && !rest.includes('--reset') && !rest.includes('--source') && !rest.includes('--mode')) {
      printJson(await call(cfg, 'search_modes', {}));
      return true;
    }
    if (sub === 'stats') {
      printJson(await call(cfg, 'search_stats', { ...(num(flagValue(rest, '--days')) !== undefined ? { days: num(flagValue(rest, '--days')) } : {}) }));
      return true;
    }
    if (sub === 'tune' && !rest.includes('--apply')) {
      printJson(await call(cfg, 'search_tune', {}));
      return true;
    }
    return false; // modes --reset / modes --mode|--source (the reset dry-run) / tune --apply / diagnose — host-side config or live probe
  }

  if (command === 'wakeshift' && (sub === 'watch' || sub === 'accept-terms')) {
    const { runWakeshiftWatchRemote } = await import('./wakeshift-watch.ts');
    await runWakeshiftWatchRemote(cfg, sub === 'watch' ? rest : ['accept-terms', ...rest]);
    return true;
  }

  if (command === 'jobs') {
    if (sub === 'stats') {
      printJson(await call(cfg, 'get_job_stats', { ...(flagValue(rest, '--queue') ? { queue: flagValue(rest, '--queue') } : {}) }));
      return true;
    }
    if (sub === 'submit' || sub === 'cancel' || sub === 'retry') {
      return routeThinClientJobsControl(cfg, sub, rest);
    }
  }

  if (command === 'cache' && sub === 'stats') {
    printJson(await call(cfg, 'cache_stats', {}));
    return true;
  }

  if (command === 'quarantine' && sub === 'list') {
    printJson(await call(cfg, 'quarantine_list', { ...(rest.includes('--include-flagged') ? { include_flagged: true } : {}) }));
    return true;
  }

  return false;
}

const JOBS_SUBMIT_LOCAL_ONLY_FLAGS = new Set([
  '--idempotency-key',
  '--max-stalled',
  '--max-waiting',
  '--backoff-type',
  '--backoff-delay',
  '--backoff-jitter',
  '--queue-only',
  '--queue',
  '--priority',
  '--max-attempts',
  '--redact-secrets',
]);

const JOBS_BULK_LOCAL_ONLY_FLAGS = new Set([
  '--select',
  '--group',
  '--dry-run',
  '--expect',
  '--yes',
]);

const JOBS_SUBMIT_VALUE_FLAGS = new Set(['--params', '--delay', '--timeout-ms', '--lock-duration-ms']);
const JOBS_SUBMIT_BOOL_FLAGS = new Set(['--dry-run', '--follow', '--json']);

async function parseIntArg(
  raw: string | undefined,
  flag: string,
  min: number,
  json: boolean,
): Promise<{ ok: true; value: number | undefined } | { ok: false }> {
  if (raw === undefined) return { ok: true, value: undefined };
  if (!/^-?\d+$/.test(raw)) {
    await emitJobsUsageError(`${flag} must be an integer (got ${JSON.stringify(raw)}).`, json);
    return { ok: false };
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    await emitJobsUsageError(`${flag} must be an integer >= ${min} (got ${raw}).`, json);
    return { ok: false };
  }
  return { ok: true, value: n };
}

async function emitJobsUsageError(message: string, json: boolean): Promise<void> {
  const { writeCliError, usageError } = await import('../cli/cli-error.ts');
  const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
  const code = writeCliError(usageError(message, 'Check the arguments and re-run.'), 'jobs', { json });
  setCliExitVerdict(code);
}

async function emitJobsHostOnlyRefusal(
  sub: 'submit' | 'cancel' | 'retry',
  message: string,
  why: string,
  json: boolean,
  targetArg?: string,
): Promise<true> {
  const { writeCliError } = await import('../cli/cli-error.ts');
  const { opError } = await import('../core/ops/contract.ts');
  const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
  const safeTarget = targetArg && /^[A-Za-z0-9_.:-]+$/.test(targetArg) ? targetArg : undefined;
  const argv = safeTarget ? ['gbrain', 'jobs', sub, safeTarget] : ['gbrain', 'jobs', sub];
  const inputs = safeTarget
    ? undefined
    : [{ name: sub === 'submit' ? 'job_name' : 'job_id', how: sub === 'submit' ? 'Name of the job to submit on the brain host.' : 'Job ID or selector to pass on the brain host.' }];
  const code = writeCliError(opError('requires_local_engine', message,
    `Ask the brain host operator to run \`${argv.join(' ')}\` on the brain host.`, {
      why,
      fix: {
        argv,
        consent: [],
        actor: 'host_admin',
        requires_exclusive: false,
        why,
        ...(inputs ? { inputs } : {}),
      },
    }), 'jobs', { json });
  setCliExitVerdict(code);
  return true;
}

async function routeThinClientJobsControl(
  cfg: GBrainConfig,
  sub: 'submit' | 'cancel' | 'retry',
  rest: string[],
): Promise<boolean> {
  const json = rest.includes('--json');

  if (sub === 'submit') {
    const positionals: string[] = [];
    const flagValues = new Map<string, string>();
    let dryRun = false;
    let follow = false;

    const candidateJobName = rest.find(a => !a.startsWith('-'))?.trim();
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg.startsWith('-')) {
        if (JOBS_SUBMIT_LOCAL_ONLY_FLAGS.has(arg) || arg.startsWith('--backoff-')) {
          return emitJobsHostOnlyRefusal(
            'submit',
            `\`gbrain jobs submit ${arg}\` is host-only and not supported on a thin client.`,
            'Remote submit_job supports only name, --params, --delay, --timeout-ms, --lock-duration-ms, --dry-run, and --follow; queue/priority/backoff/idempotency controls are host-only.',
            json,
            candidateJobName,
          );
        }
        if (JOBS_SUBMIT_BOOL_FLAGS.has(arg)) {
          if (arg === '--dry-run') dryRun = true;
          else if (arg === '--follow') follow = true;
          continue;
        }
        if (JOBS_SUBMIT_VALUE_FLAGS.has(arg)) {
          const next = rest[i + 1];
          if (next === undefined || next.startsWith('--')) {
            await emitJobsUsageError(`${arg} requires a value.`, json);
            return true;
          }
          flagValues.set(arg, next);
          i++;
          continue;
        }
        await emitJobsUsageError(`Unknown or unsupported flag for remote \`gbrain jobs submit\`: ${arg}. Allowed: --params, --delay, --timeout-ms, --lock-duration-ms, --dry-run, --follow, --json.`, json);
        return true;
      }
      positionals.push(arg);
    }

    if (positionals.length > 1) {
      await emitJobsUsageError(`Unexpected extra argument for \`gbrain jobs submit\`: ${positionals[1]}. Usage: gbrain jobs submit <name>`, json);
      return true;
    }
    const jobName = positionals[0]?.trim() ?? '';
    if (!jobName) {
      await emitJobsUsageError('job name required. Usage: gbrain jobs submit <name>', json);
      return true;
    }

    let data: Record<string, unknown> | undefined;
    const paramsRaw = flagValues.get('--params');
    if (paramsRaw !== undefined) {
      try {
        const parsed = JSON.parse(paramsRaw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          await emitJobsUsageError('--params must be a JSON object.', json);
          return true;
        }
        data = parsed as Record<string, unknown>;
      } catch {
        await emitJobsUsageError('--params must be valid JSON.', json);
        return true;
      }
    }

    const delayRes = await parseIntArg(flagValues.get('--delay'), '--delay', 0, json);
    if (!delayRes.ok) return true;
    const timeoutRes = await parseIntArg(flagValues.get('--timeout-ms'), '--timeout-ms', 1, json);
    if (!timeoutRes.ok) return true;
    const lockRes = await parseIntArg(flagValues.get('--lock-duration-ms'), '--lock-duration-ms', 1, json);
    if (!lockRes.ok) return true;

    const payload: Record<string, unknown> = { name: jobName };
    if (data !== undefined) payload.data = data;
    if (delayRes.value !== undefined) payload.delay = delayRes.value;
    if (timeoutRes.value !== undefined) payload.timeout_ms = timeoutRes.value;
    if (lockRes.value !== undefined) payload.lock_duration_ms = lockRes.value;
    if (dryRun) payload.dry_run = true;

    const rawSubmitted = await callRemoteTool(cfg, 'submit_job', payload);
    const submitted = unpackToolResult<Record<string, unknown>>(rawSubmitted);
    const notices = extractNotices(rawSubmitted);
    takeHostNotices(); // printed here, in this command's own form
    for (const notice of notices) {
      const code = typeof notice.code === 'string' ? notice.code : 'notice';
      const detail = typeof notice.why === 'string' ? notice.why : typeof notice.message === 'string' ? notice.message : '';
      const fix = typeof notice.fix === 'string' ? ` Fix: ${notice.fix}` : '';
      console.error(`[gbrain notice ${code}] ${detail}${fix}`.trim());
    }
    const submittedOut = notices.length ? { ...submitted, notices } : submitted;
    if (dryRun) {
      if (json) printJson(submittedOut);
      else console.log(`[DRY RUN] Would submit remote job: ${jobName}`);
      return true;
    }

    if (follow && typeof submitted.id === 'number') {
      let current: Record<string, unknown> = submitted;
      const MAX_WAIT_POLLS = 60;
      try {
        for (let i = 0; i < MAX_WAIT_POLLS; i++) {
          const waited = (await call(cfg, 'wait_job', { id: submitted.id, timeout_s: 30 })) as Record<string, unknown>;
          current = waited;
          if (waited.terminal !== false) break;
        }
      } catch (e) {
        const errMsg = e instanceof Error ? e.message : String(e);
        if (json) {
          printJson({
            id: submitted.id,
            name: submitted.name ?? jobName,
            status: submitted.status ?? 'waiting',
            follow_failed: true,
            error: errMsg,
            check_command: `gbrain jobs wait ${submitted.id}`,
          });
        } else {
          console.error(`Submitted job #${submitted.id} (${String(submitted.name ?? jobName)}), but waiting failed: ${errMsg}. Check status with: gbrain jobs wait ${submitted.id}`);
        }
        const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
        setCliExitVerdict(1);
        return true;
      }
      if (json) printJson(current);
      else if (current.terminal === false) {
        console.log(`Job #${submitted.id} (${String(current.name ?? jobName)}): still ${String(current.status ?? 'running')} (timed out waiting)`);
      } else {
        console.log(`Job #${submitted.id} (${String(current.name ?? jobName)}): ${String(current.status ?? 'unknown')}`);
      }
      if (current.terminal === false) {
        const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
        setCliExitVerdict(124);
      } else if (['failed', 'dead', 'cancelled'].includes(String(current.status ?? ''))) {
        const { setCliExitVerdict } = await import('../core/cli-force-exit.ts');
        setCliExitVerdict(1);
      }
      return true;
    }

    if (json) printJson(submittedOut);
    else console.log(`Submitted job #${String(submitted.id)} (${String(submitted.name ?? jobName)}, status: ${String(submitted.status ?? 'waiting')})`);
    return true;
  }

  // sub === 'cancel' | 'retry'
  const candidateId = rest.find(a => /^[1-9]\d*$/.test(a.trim()))?.trim();
  const positionals: string[] = [];
  for (const arg of rest) {
    if (arg.startsWith('-')) {
      if (JOBS_BULK_LOCAL_ONLY_FLAGS.has(arg)) {
        return emitJobsHostOnlyRefusal(
          sub,
          `\`gbrain jobs ${sub} ${arg}\` is host-only and not supported on a thin client.`,
          `Remote jobs ${sub} accepts a single positive integer job ID; bulk selectors, spend groups, and local dry-run previews run on the brain host.`,
          json,
          candidateId,
        );
      }
      if (arg === '--json') continue;
      await emitJobsUsageError(`Unknown or unsupported flag for remote \`gbrain jobs ${sub}\`: ${arg}. Usage: gbrain jobs ${sub} <id> [--json]`, json);
      return true;
    }
    positionals.push(arg);
  }
  if (positionals.length > 1) {
    await emitJobsUsageError(`Unexpected extra argument for \`gbrain jobs ${sub}\`: ${positionals[1]}. Usage: gbrain jobs ${sub} <id>`, json);
    return true;
  }
  const rawId = positionals[0]?.trim() ?? '';
  if (!/^[1-9]\d*$/.test(rawId) || !Number.isSafeInteger(Number(rawId))) {
    await emitJobsUsageError(`job ID required (positive integer). Usage: gbrain jobs ${sub} <id>`, json);
    return true;
  }
  const id = Number(rawId);
  const op = sub === 'cancel' ? 'cancel_job' : 'retry_job';
  const result = await call(cfg, op, { id });
  if (json) printJson(result);
  else console.log(sub === 'cancel' ? `Job #${id} cancelled.` : `Job #${id} re-queued for retry.`);
  return true;
}

export async function readActiveLauncherReceipt(
  receiptPath: string,
): Promise<{ active: boolean; mcpUrl?: string; harness?: string; root?: string }> {
  const { existsSync, readFileSync } = await import('node:fs');
  if (!existsSync(receiptPath)) return { active: false };
  try {
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    if (parsed && parsed.status === 'removed') return { active: false };
    return {
      active: true,
      mcpUrl: typeof parsed?.mcp_url === 'string' ? parsed.mcp_url : undefined,
      harness: typeof parsed?.harness === 'string' ? parsed.harness : undefined,
      root: typeof parsed?.root === 'string' ? parsed.root : undefined,
    };
  } catch {
    return { active: true };
  }
}

export async function refuseThinClientInit(
  mcpUrl: string,
  opts: { configFile: string; isLauncherRoot: boolean; isMigrateOnly: boolean; jsonOutput: boolean; launcherHarness?: string; launcherRoot?: string },
): Promise<never> {
  const { exitCliError } = await import('../cli/cli-error.ts');
  const { opError } = await import('../core/ops/contract.ts');
  const msg = opts.isLauncherRoot
    ? `Thin-client harness root detected at ${opts.configFile} (remote_mcp.mcp_url=${mcpUrl}). \`gbrain init\` cannot initialize a local engine inside a harness launcher root.`
    : opts.isMigrateOnly
      ? `\`gbrain init --migrate-only\` requires a local engine (thin-client of ${mcpUrl}); schema migrations run on the brain host.`
      : `Thin-client config already present at ${opts.configFile} (remote_mcp.mcp_url=${mcpUrl}). Re-init would conflict with the remote MCP setup.`;
  const suggestion = opts.isLauncherRoot
    ? 'Re-run `gbrain connect` with `--harness` and `--install` (or choose a fresh `--root`) to update this harness connection; never run `gbrain init` inside a harness launcher root.'
    : opts.isMigrateOnly
      ? 'Ask the brain host operator to run `gbrain init --migrate-only` on the brain host.'
      : 'Use `gbrain init --mcp-only --force` to refresh this thin-client config, or use a separate `GBRAIN_HOME` for a local brain.';
  const fix = opts.isMigrateOnly
    ? {
        argv: ['gbrain', 'init', '--migrate-only'],
        consent: [],
        actor: 'host_admin' as const,
        requires_exclusive: false,
        why: 'Schema migrations run on the brain host.',
      }
    : opts.isLauncherRoot
      ? {
          argv: opts.launcherHarness
            ? ['gbrain', 'connect', '--harness', opts.launcherHarness, ...(opts.launcherRoot ? ['--root', opts.launcherRoot] : []), '--status']
            : ['gbrain', 'remote', 'ping'],
          consent: [],
          actor: 'user' as const,
          requires_exclusive: false,
          why: 'Inspect this harness connection from the client without modifying the brain host.',
        }
      : {
          argv: ['gbrain', 'init', '--mcp-only', '--force'],
          consent: [],
          actor: 'user' as const,
          requires_exclusive: false,
          why: 'Refresh the client-side thin-client configuration without overwriting the brain host.',
        };
  return exitCliError(opError('requires_local_engine', msg, suggestion, {
    why: 'This install is configured as a remote MCP thin client and has no local brain engine.',
    fix,
  }), 'init', {
    json: opts.jsonOutput,
    legacy: { status: 'error', reason: 'thin_client_config_present', mcp_url: mcpUrl, message: msg },
  });
}

export async function refuseThinClientAgentRegister(message: string, json: boolean): Promise<never> {
  const { exitCliError } = await import('../cli/cli-error.ts');
  const { opError } = await import('../core/ops/contract.ts');
  return exitCliError(opError('requires_local_engine', message,
    'Ask the brain host operator to run `gbrain agent register` on the brain host, then wire this machine with `gbrain connect` or `gbrain init --mcp-only`.', {
      why: 'Minting an OAuth client writes to the brain host database; a thin client has no local engine.',
      fix: { argv: ['gbrain', 'agent', 'register'], consent: [], actor: 'host_admin', requires_exclusive: false, why: 'OAuth clients must be registered on the brain host.' },
    }), 'agent', { json, legacy: { ok: false, reason: 'thin_client', message } });
}

export async function refuseThinClientMcp(subArgv: string[], json: boolean): Promise<never> {
  const { exitCliError } = await import('../cli/cli-error.ts');
  const { opError } = await import('../core/ops/contract.ts');
  const message = 'Provision on the brain host, or use --admin-token-file to authenticate to its running server.';
  return exitCliError(opError('requires_local_engine', message,
    'Ask the brain host operator to run `gbrain mcp` on the brain host, or pass `--admin-token-file` to authenticate to its running server.', {
      why: 'MCP provisioning requires direct access to the brain host database unless authenticating with --admin-token-file.',
      fix: { argv: ['gbrain', 'mcp', ...subArgv], consent: [], actor: 'host_admin', requires_exclusive: false, why: 'OAuth grants and host exposure are managed on the brain host.' },
    }), 'mcp', { json, legacy: { status: 'error', reason: 'host_administration_required', message } });
}
