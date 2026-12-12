/**
 * commands/connectors/sync.ts — `gbrain connectors sync <provider>|--all [flags]`.
 *
 * Inline by default (PGLite-safe: it's the same runConnectorSync the handler
 * wraps). `--background` submits the `connector-sync` minion job on Postgres;
 * on PGLite (no worker daemon) it falls back to inline with a note.
 *
 * #7515: `--all` (the scheduled form) syncs only providers whose
 * `connectors.<p>.auto_sync` is on; an explicit provider overrides it.
 * `--max-requests` and `--deadline` bound the whole invocation under the hard
 * MAX_CONNECTOR_REQUESTS_PER_RUN ceiling every run has.
 */

import type { BrainEngine } from '../../core/engine.ts';
import type { CliDispatchContext } from '../../cli/command-table.ts';
import { setCliExitVerdict, writeJsonDocument } from '../../core/cli-force-exit.ts';
import { brainRoutingArgs } from '../../core/brain-resolver.ts';
import { shellQuote } from '../../core/agent-output.ts';
import { createProgress } from '../../core/progress.ts';
import { getCliOptions, cliOptsToProgressOptions } from '../../core/cli-options.ts';
import { runConnectorSync } from '../../core/connectors/sync.ts';
import type { ConnectorSyncResult } from '../../core/connectors/sync.ts';
import { connectorProviderNames, isConnectorProviderName } from '../../core/connectors/registry.ts';
import { loadCredential } from '../../core/connectors/credentials.ts';
import { autoSyncKey, connectorSourceKey, isTruthy, sourceIdKey } from '../../core/connectors/config-keys.ts';
import { connectorTargetArgv } from '../../core/connectors/failed-ledger.ts';
import { clearConfigKeyAtomically } from '../../core/engine-sql/config.ts';
import { buildConnectorSyncJobPayload } from '../../core/connectors/job-payload.ts';
import { MAX_CONNECTOR_REQUESTS_PER_RUN } from '../../core/connectors/client.ts';
import { parseDurationSeconds } from '../../core/sync-concurrency.ts';
import type { ConnectorProviderName } from '../../core/connectors/types.ts';
import { flagValueError, intFlagValue } from '../../cli/flag-values.ts';
import { usageError } from '../../cli/cli-error.ts';

interface SyncFlags {
  cancelRepair?: boolean;
  full: boolean;
  dryRun: boolean;
  limit?: number;
  windowDays?: number;
  source?: string;
  embed: boolean;
  background: boolean;
  json: boolean;
  all: boolean;
  maxRequests?: number;
  deadlineSec?: number;
}

function deadlineFlagValue(raw: string | undefined): number {
  const accepts = 'a duration such as 90s, 30m or 2h';
  try {
    const seconds = raw === undefined || raw.startsWith('-') ? undefined : parseDurationSeconds(raw, '--deadline');
    if (seconds !== undefined) return seconds;
  } catch {
    // falls through to the usage error below
  }
  throw flagValueError('--deadline', raw, accepts, '30m');
}

function parseFlags(args: string[]): { provider: string; providerIndex: number; flags: SyncFlags } {
  const flags: SyncFlags = { full: false, dryRun: false, embed: false, background: false, json: false, all: false };
  let provider = '';
  let providerIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--all') flags.all = true;
    else if (a === '--cancel-repair') flags.cancelRepair = true;
    else if (a === '--full') flags.full = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--embed') flags.embed = true;
    else if (a === '--background') flags.background = true;
    else if (a === '--json') flags.json = true;
    // #5930 (D4): decimals, zero limits and unsafe integers are usage errors (exit 2), not Number() coercions.
    else if (a === '--limit') flags.limit = intFlagValue(args[++i], '--limit', { min: 1, example: 50 });
    else if (a === '--window-days') flags.windowDays = intFlagValue(args[++i], '--window-days', { min: 0, example: 30 });
    else if (a === '--max-requests') flags.maxRequests = intFlagValue(args[++i], '--max-requests', { min: 1, max: MAX_CONNECTOR_REQUESTS_PER_RUN, example: 500 });
    else if (a === '--deadline') flags.deadlineSec = deadlineFlagValue(args[++i]);
    else if (a === '--source') flags.source = args[++i];
    else if (a.startsWith('-')) throw syncUsageError(`Unknown flag '${a}'.`, { argv: ['gbrain', 'connectors', 'sync', '--help'], inputs: [] });
    else if (provider) throw syncUsageError('Name only one connector provider.', { argv: ['gbrain', 'connectors', 'sync', '--help'], inputs: [] });
    else { provider = a; providerIndex = i; }
  }
  return { provider, providerIndex, flags };
}

const SYNC_USAGE = 'gbrain connectors sync <chatgpt|claude>|--all [--full] [--dry-run] [--limit N] [--window-days N] [--max-requests N] [--deadline 30m] [--source id] [--embed] [--background] [--cancel-repair] [--json]';

/** Agent contract v1: usage errors are `invalid_params` (exit 2, one `--json` envelope) naming the usage and the fix. */
function syncUsageError(message: string, fix: { argv: string[]; inputs: Array<{ name: string; how: string }> }) {
  return usageError(message, `Usage: ${SYNC_USAGE}`, {
    why: 'gbrain connectors sync needs one provider (or --all) and a value after every value flag.',
    fix: { ...fix, consent: [], actor: 'agent', why: 'A corrected command line runs the sync.', requires_exclusive: false },
  });
}

function syncExit(r: ConnectorSyncResult): 0 | 1 | 11 {
  if (r.status === 'success' || r.status === 'nothing_new' || r.status === 'dry_run') return 0;
  if (r.status !== 'partial' || r.noProgress || r.stopReason === 'consecutive_fetch_failures' ||
      r.fetchErrors || r.ingest?.errored || r.unresolved || r.listComplete === false) return 1;
  return r.stopReason === 'max_requests' || r.stopReason === 'deadline' || r.capped ? 11 : 1;
}

export async function runConnectorSyncCmd(engine: BrainEngine, args: string[], dispatch: Partial<Pick<CliDispatchContext, 'makeContext' | 'dbMarkerBrainId'>> = {}): Promise<void> {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`Usage: ${SYNC_USAGE}`);
    return;
  }
  const badSource = args.findIndex((arg, i) => arg === '--source' && (!args[i + 1] || args[i + 1].startsWith('-')));
  if (badSource !== -1) {
    const argv = ['gbrain', 'connectors', 'sync', ...args.slice(0, badSource + 1), '<SOURCE_ID>', ...args.slice(badSource + 1)];
    throw syncUsageError(flagValueError('--source', args[badSource + 1], 'a source id', 'default').message, {
      argv, inputs: [{ name: 'SOURCE_ID', how: 'The id of the source the imported conversations belong to (gbrain sources list), or drop --source to use the configured connector source.' }],
    });
  }

  const { provider, providerIndex, flags } = parseFlags(args);
  if (flags.cancelRepair && (flags.dryRun || flags.full || flags.background)) {
    throw syncUsageError('Cancel a repair separately from a sync or preview.', { argv: ['gbrain', 'connectors', 'sync', '--help'], inputs: [] });
  }
  const sourceId = flags.source ?? ((await engine.getConfig(sourceIdKey())) || 'default');
  const explicitBrain = getCliOptions().brain ?? undefined;
  const selectedBrain = explicitBrain ?? dispatch.dbMarkerBrainId?.() ?? brainRoutingArgs()[1];
  const brainId = explicitBrain ?? (selectedBrain === 'host' ? undefined : selectedBrain);

  // Resolve the target provider set.
  let providers: ConnectorProviderName[];
  if (flags.all && flags.cancelRepair) {
    providers = connectorProviderNames();
  } else if (flags.all) {
    // Only providers that have a credential (env or file) are worth syncing.
    const credentialed = connectorProviderNames().filter((p) => loadCredential(p) !== null);
    if (credentialed.length === 0) {
      console.error('No connector credentials found. Run `gbrain connectors auth <provider>` first.');
      setCliExitVerdict(1);
      return;
    }
    // #7515: --all is the scheduled form, so a provider whose owner turned auto_sync off is left alone.
    providers = [];
    for (const p of credentialed) {
      if (isTruthy(await engine.getConfig(autoSyncKey(p)))) providers.push(p);
      else console.error(`Skipped ${p}: connectors.${p}.auto_sync is off (\`${shellQuote(['gbrain', 'connectors', 'sync', p, ...connectorTargetArgv(sourceId, brainId)])}\` syncs it explicitly).`);
    }
  } else if (isConnectorProviderName(provider)) {
    providers = [provider];
  } else {
    const names = connectorProviderNames();
    throw syncUsageError(provider ? `Unknown connector provider '${provider}'; expected ${names.join(', ')} or --all.` : `Name a connector provider (${names.join(', ')}) or pass --all.`, {
      argv: ['gbrain', 'connectors', 'sync', '<PROVIDER>', ...args.filter((_, i) => i !== providerIndex)],
      inputs: [{ name: 'PROVIDER', how: `One of ${names.join(', ')}, or --all for every provider with a credential (gbrain connectors providers lists them).` }],
    });
  }

  const results: Array<ConnectorSyncResult | Record<string, unknown>> = [];
  let verdict: 0 | 1 | 11 = 0;
  const deadlineAt = flags.deadlineSec !== undefined ? Date.now() + flags.deadlineSec * 1000 : undefined;

  for (const p of providers) {
    if (flags.cancelRepair) {
      const key = connectorSourceKey(p, sourceId, 'repair');
      const cancelled = await clearConfigKeyAtomically(engine, key);
      results.push({ provider: p, source_id: sourceId, status: cancelled ? 'cancelled' : 'no_active_repair', cancelled, repair_active: false });
      if (!flags.json) console.log(`${p} (${sourceId}): ${cancelled ? 'Cancelled repair.' : 'No active repair.'}`);
      continue;
    }
    if (flags.background && !flags.dryRun) {
      const submitted = await submitBackground(engine, p, sourceId, brainId, flags);
      if (submitted) {
        results.push(submitted);
        continue;
      }
    }
    const reporter = createProgress(cliOptsToProgressOptions(getCliOptions()));
    reporter.start(`connector.sync.${p}`);
    try {
      const r = await runConnectorSync(engine, {
        context: flags.dryRun ? undefined : await dispatch.makeContext?.(engine, { source: sourceId }),
        provider: p,
        sourceId,
        brainId,
        explicit: !flags.all,
        full: flags.full,
        dryRun: flags.dryRun,
        limit: flags.limit,
        windowDays: flags.windowDays,
        embed: flags.embed,
        maxRequests: flags.maxRequests,
        deadlineAt,
        deadlineSec: flags.deadlineSec,
        onProgress: (pr) => reporter.heartbeat(`${pr.phase}: listed ${pr.listed}, fetched ${pr.fetched}, imported ${pr.imported}`),
      });
      results.push(r);
      const exit = syncExit(r);
      if (exit === 1 || verdict === 0) verdict = exit;
      reporter.finish();
      if (!flags.json) printResult(r);
    } catch (e) {
      reporter.finish();
      console.error(`connector sync ${p} failed: ${e instanceof Error ? e.message : String(e)}`);
      verdict = 1;
    }
  }

  if (flags.json) await writeJsonDocument(JSON.stringify({ results }, null, 2));
  setCliExitVerdict(verdict);
}

async function submitBackground(
  engine: BrainEngine,
  provider: ConnectorProviderName,
  sourceId: string,
  brainId: string | undefined,
  flags: SyncFlags,
) {
  if (engine.kind !== 'postgres') {
    console.error(`(${provider}) --background needs Postgres (PGLite has no worker daemon); running inline.`);
    return false;
  }
  const { MinionQueue } = await import('../../core/minions/queue.ts');
  const { defaultTimeoutMsFor } = await import('../../core/minions/handler-timeouts.ts');
  const queue = new MinionQueue(engine);
  const payload = buildConnectorSyncJobPayload({ ...flags, provider, sourceId, brainId, explicit: !flags.all });
  const job = await queue.add(
    'connector-sync',
    payload,
    { coalesce_params: true, coalesce_nonterminal: true, max_attempts: 2, timeout_ms: defaultTimeoutMsFor('connector-sync') ?? undefined },
  );
  if (!flags.json) console.log(`${job.coalesced ? 'Reused existing' : 'Queued'} connector-sync for ${provider} (${sourceId}, job ${job.id}). Track with \`gbrain jobs get ${job.id}\`.`);
  return { ...payload, source_id: sourceId, status: job.coalesced ? 'reused' : 'queued', coalesced: Boolean(job.coalesced), job_id: job.id };
}

function printResult(r: ConnectorSyncResult): void {
  const i = r.ingest;
  console.log(
    `${r.provider}: ${r.status}` +
      `  listed=${r.listed} fetched=${r.fetched} errors=${r.fetchErrors}` +
      (i ? `  imported=${i.imported} skipped=${i.skipped} redactions=${i.redactions}` : '') +
      (r.watermarkAdvancedTo ? `  watermark→${r.watermarkAdvancedTo}` : '') +
      (r.embedKickoff !== 'none' && r.embedKickoff !== 'below_threshold' ? `  embed:${r.embedKickoff}` : ''),
  );
  if (r.hint) console.log(`  ${r.hint.split('\n')[0]}`);
}
