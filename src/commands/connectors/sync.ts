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
import { setCliExitVerdict } from '../../core/cli-force-exit.ts';
import { createProgress } from '../../core/progress.ts';
import { backgroundRequestKey, getCliOptions, cliOptsToProgressOptions } from '../../core/cli-options.ts';
import { isFailedConnectorSync, runConnectorSync } from '../../core/connectors/sync.ts';
import type { ConnectorSyncResult } from '../../core/connectors/sync.ts';
import { connectorProviderNames, isConnectorProviderName } from '../../core/connectors/registry.ts';
import { listConnectorAccounts, loadCredential, SIGN_INS_LOCKED, signInStatus } from '../../core/connectors/credentials.ts';
import { autoSyncKey, chooseSourceOfSignIn, chosenSource, connectorRef, connectorRefArgs, isTruthy, sourceIdKey, sourceNotChosen, syncJobOf, type ChosenSource } from '../../core/connectors/config-keys.ts';
import { MAX_CONNECTOR_REQUESTS_PER_RUN } from '../../core/connectors/client.ts';
import { connectorSyncLockId, CONNECTOR_SYNC_LOCK_MIN } from '../../core/connectors/recorded-run.ts';
import { LockUnavailableError, withRefreshingLock } from '../../core/db-lock.ts';
import { parseDurationSeconds } from '../../core/sync-concurrency.ts';
import type { ConnectorProviderName } from '../../core/connectors/types.ts';
import { flagValueError, intFlagValue } from '../../cli/flag-values.ts';
import { usageError } from '../../cli/cli-error.ts';
import { takeAccountFlag } from './account-flag.ts';

interface SyncFlags {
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
  same?: string[];
  asNew?: string[];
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

function idsFlagValue(raw: string | undefined, flag: string): string[] {
  const ids = raw === undefined || raw.startsWith('-') ? [] : raw.split(',').map((id) => id.trim()).filter(Boolean);
  if (!ids.length) throw flagValueError(flag, raw, 'conversation ids separated by commas', '<ID>,<ID>');
  return ids;
}

function parseFlags(args: string[]): { provider: string; providerIndex: number; flags: SyncFlags } {
  const flags: SyncFlags = { full: false, dryRun: false, embed: false, background: false, json: false, all: false };
  let provider = '';
  let providerIndex = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--all') flags.all = true;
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
    else if (a === '--same') flags.same = [...(flags.same ?? []), ...idsFlagValue(args[++i], '--same')];
    else if (a === '--as-new') flags.asNew = [...(flags.asNew ?? []), ...idsFlagValue(args[++i], '--as-new')];
    else if (a === '--source') flags.source = args[++i];
    else if (!a.startsWith('-')) { provider = a; providerIndex = i; }
  }
  return { provider, providerIndex, flags };
}

const SYNC_USAGE = 'gbrain connectors sync <chatgpt|claude|perplexity> [--account NAME]|--all [--full] [--dry-run] [--limit N] [--window-days N] [--max-requests N] [--deadline 30m] [--source id] [--same ID,ID] [--as-new ID,ID] [--embed] [--background] [--json]';

/** Agent contract v1: usage errors are `invalid_params` (exit 2, one `--json` envelope) naming the usage and the fix. */
function syncUsageError(message: string, fix: { argv: string[]; inputs: Array<{ name: string; how: string }> }) {
  return usageError(message, `Usage: ${SYNC_USAGE}`, {
    why: 'gbrain connectors sync needs one provider (or --all) and a value after every value flag.',
    fix: { ...fix, consent: [], actor: 'agent', why: 'A corrected command line runs the sync.', requires_exclusive: false },
  });
}

export async function runConnectorSyncCmd(engine: BrainEngine, argv: string[], dispatch: Pick<CliDispatchContext, 'makeContext'> = {}): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`Usage: ${SYNC_USAGE}`);
    return;
  }
  const { rest: args, account } = takeAccountFlag(argv);
  const badSource = args.findIndex((arg, i) => arg === '--source' && (!args[i + 1] || args[i + 1].startsWith('-')));
  if (badSource !== -1) {
    const argv = ['gbrain', 'connectors', 'sync', ...args.slice(0, badSource + 1), '<SOURCE_ID>', ...args.slice(badSource + 1)];
    throw syncUsageError(flagValueError('--source', args[badSource + 1], 'a source id', 'default').message, {
      argv, inputs: [{ name: 'SOURCE_ID', how: 'The id of the source the imported conversations belong to (gbrain sources list), or drop --source to use the configured connector source.' }],
    });
  }

  const { provider, providerIndex, flags } = parseFlags(args);

  // Resolve the target provider set.
  let targets: Array<{ provider: ConnectorProviderName; account?: string; sourceId?: string; signIn?: string | null }>;
  if (flags.all) {
    if (account !== undefined) {
      throw syncUsageError('--all syncs every saved sign-in, so it takes no --account.', {
        argv: ['gbrain', 'connectors', 'sync', '<PROVIDER>', '--account', account, ...args.filter(a => a !== '--all')],
        inputs: [{ name: 'PROVIDER', how: `One of ${connectorProviderNames().join(', ')}, or drop --account to sync them all.` }],
      });
    }
    // Only providers with a saved sign-in are worth syncing.
    const credentialed = connectorProviderNames().filter((p) => listConnectorAccounts(p).length > 0);
    if (credentialed.length === 0) {
      console.error(connectorProviderNames().some(p => signInStatus(p).problem) ? `Nothing was synced: ${SIGN_INS_LOCKED}.` : 'No connector credentials found. Run `gbrain connectors auth <provider>` first.');
      setCliExitVerdict(1);
      return;
    }
    // #7515: --all is the scheduled form, so a provider whose owner turned auto_sync off is left alone.
    targets = [];
    for (const p of credentialed) {
      if (isTruthy(await engine.getConfig(autoSyncKey(p)))) {
        for (const { account: name } of listConnectorAccounts(p)) {
          const ref = connectorRef(p, name), chosen = await chosenSource(engine, ref);
          if (ref === p) targets.push({ provider: p, account: name });
          else if (chosen === null) console.error(`Skipped ${ref}: ${sourceNotChosen(ref)}`);
          else if (flags.source && flags.source !== chosen.sourceId) console.error(`Skipped ${ref}: its conversations go to the source ${chosen.sourceId}, not to ${flags.source}.`);
          else targets.push({ provider: p, account: name, ...chosen });
        }
      } else console.error(`Skipped ${p}: connectors.${p}.auto_sync is off (\`gbrain connectors sync ${p}\` syncs it explicitly).`);
    }
  } else if (isConnectorProviderName(provider)) {
    const ref = connectorRef(provider, account);
    if (ref === provider) targets = [{ provider, account, sourceId: flags.source }];
    else {
      if (flags.source && !flags.dryRun) await chooseSourceOfSignIn(engine, ref, flags.source);
      const chosen: ChosenSource | null = await chosenSource(engine, ref);
      if (!flags.dryRun && (!chosen || (flags.source && flags.source !== chosen.sourceId)) && loadCredential(provider, undefined, account)) {
        console.error(`Nothing was synced: ${flags.source ? `there is no source ${flags.source} (gbrain sources list).` : `${ref}, ${sourceNotChosen(ref)}`}`);
        if (flags.json) console.log(JSON.stringify({ results: [] }, null, 2));
        setCliExitVerdict(1);
        return;
      }
      targets = [{ provider, account, signIn: null, ...chosen, ...(flags.source ? { sourceId: flags.source } : {}) }];
    }
  } else {
    const names = connectorProviderNames();
    throw syncUsageError(provider ? `Unknown connector provider '${provider}'; expected ${names.join(', ')} or --all.` : `Name a connector provider (${names.join(', ')}) or pass --all.`, {
      argv: ['gbrain', 'connectors', 'sync', '<PROVIDER>', ...args.filter((_, i) => i !== providerIndex)],
      inputs: [{ name: 'PROVIDER', how: `One of ${names.join(', ')}, or --all for every provider with a credential (gbrain connectors providers lists them).` }],
    });
  }

  const scheduled = flags.source ?? (await engine.getConfig(sourceIdKey())) ?? 'default';
  const results: ConnectorSyncResult[] = [];
  const deadlineAt = flags.deadlineSec !== undefined ? Date.now() + flags.deadlineSec * 1000 : undefined;

  for (const { provider: p, account: name, sourceId = scheduled, signIn } of targets) {
    const ref = connectorRef(p, name);
    if (flags.background && !flags.dryRun) {
      const submitted = await submitBackground(engine, p, name, sourceId, flags);
      if (submitted) continue; // job queued (Postgres); else fell through to inline
    }
    const reporter = createProgress(cliOptsToProgressOptions(getCliOptions()));
    reporter.start(`connector.sync.${ref}`);
    try {
      const run = async (signal?: AbortSignal) => runConnectorSync(engine, {
        signal,
        context: flags.dryRun ? undefined : await dispatch.makeContext?.(engine, { source: sourceId }),
        provider: p,
        account: name,
        sourceId,
        signIn,
        full: flags.full,
        dryRun: flags.dryRun,
        limit: flags.limit,
        windowDays: flags.windowDays,
        embed: flags.embed,
        maxRequests: flags.maxRequests,
        deadlineAt,
        same: flags.same,
        asNew: flags.asNew,
        onProgress: (pr) => reporter.heartbeat(`${pr.phase}: listed ${pr.listed}, fetched ${pr.fetched}, imported ${pr.imported}`),
      });
      const r = flags.dryRun ? await run() : await withRefreshingLock(engine, connectorSyncLockId(ref), run, { ttlMinutes: CONNECTOR_SYNC_LOCK_MIN });
      results.push(r);
      reporter.finish();
      if (isFailedConnectorSync(r)) setCliExitVerdict(1);
      if (!flags.json) printResult(r, sourceId);
    } catch (e) {
      reporter.finish();
      if (e instanceof LockUnavailableError) {
        console.error(flags.all ? `Skipped ${ref}: another sync of it is running.` : `Nothing was synced: another sync of ${ref} is running. Try again once it has finished.`);
        if (!flags.all) setCliExitVerdict(1);
        continue;
      }
      console.error(`connector sync ${ref} failed: ${e instanceof Error ? e.message : String(e)}`);
      setCliExitVerdict(1);
    }
  }

  if (flags.json) console.log(JSON.stringify({ results }, null, 2));
}

async function submitBackground(
  engine: BrainEngine,
  provider: ConnectorProviderName,
  account: string | undefined,
  sourceId: string,
  flags: SyncFlags,
): Promise<boolean> {
  const ref = connectorRef(provider, account);
  if (engine.kind !== 'postgres') {
    console.error(`(${ref}) --background needs Postgres (PGLite has no worker daemon); running inline.`);
    return false;
  }
  const { MinionQueue } = await import('../../core/minions/queue.ts');
  const queue = new MinionQueue(engine);
  const data = {
    provider, ...(ref === provider ? {} : { account }), sourceId, full: flags.full, limit: flags.limit, windowDays: flags.windowDays, embed: flags.embed,
    maxRequests: flags.maxRequests, deadlineSec: flags.deadlineSec, same: flags.same, asNew: flags.asNew, explicit: !flags.all, requested: true,
  };
  const job = await queue.add(syncJobOf(ref), data, {
    idempotency_key: await backgroundRequestKey(engine, `cli:connector-sync:${ref}`, data), max_attempts: 2,
  });
  console.log(`Queued connector-sync for ${ref} (job ${job.id}). Track with \`gbrain jobs get ${job.id}\`.`);
  return true;
}

const MAYBE_SAME_NAMED = 10;

function printResult(r: ConnectorSyncResult, sourceId: string): void {
  const i = r.ingest;
  console.log(
    `${connectorRef(r.provider, r.account)}: ${r.status}` +
      `  listed=${r.listed} fetched=${r.fetched} errors=${r.fetchErrors}` +
      (i ? `  imported=${i.imported} skipped=${i.skipped} redactions=${i.redactions}` : '') +
      (r.watermarkAdvancedTo ? `  watermark→${r.watermarkAdvancedTo}` : '') +
      (r.embedKickoff !== 'none' && r.embedKickoff !== 'below_threshold' ? `  embed:${r.embedKickoff}` : ''),
  );
  const p = r.preview;
  if (p) {
    console.log(`  new: ${p.new}  already there: ${p.already_there}  continued: ${p.continued}  unsure: ${p.unsure}`);
    if (p.already_there) console.log('  The sync fetches the ones already there once to compare, and saves only messages that are missing there, on a page of their own.');
    for (const m of p.maybe_same.slice(0, MAYBE_SAME_NAMED)) console.log(`  maybe the same: ${m.id}${m.title ? ` "${m.title}"` : ''}${m.page ? ` and ${m.page.slug} (source ${m.page.source_id})` : ''}`);
    if (p.maybe_same.length > MAYBE_SAME_NAMED) console.log(`  and ${p.maybe_same.length - MAYBE_SAME_NAMED} more (--json lists them all)`);
  }
  if (!p && r.alreadyThere) console.log(`  ${r.alreadyThere} conversation(s) already on an older page from another program; nothing was saved for them`);
  if (r.continued) console.log(`  ${r.continued} conversation(s) are on an older page in part; the messages it lacks are on a page of their own`);
  if (r.olderElsewhere) console.log(`  ${r.olderElsewhere} of those older pages are in another source than ${sourceId}. A search finds them only when it reads that source: gbrain search "<words>" --source-id <source>`);
  if (r.olderGone) console.log(`  ${r.olderGone} conversation(s) were in part or whole only on older pages of a source that is archived or removed now. To save them again, with everything else: gbrain connectors sync ${connectorRefArgs(connectorRef(r.provider, r.account)).join(' ')} --source ${sourceId} --full`);
  if (i?.purged) console.log(`  ${i.purged} conversation(s) left out, because a page of theirs was purged (gbrain pages purges list names it and its source). To let one back in: gbrain pages unpurge <slug> --source <its source>, then gbrain connectors sync ${connectorRefArgs(connectorRef(r.provider, r.account)).join(' ')} --source ${sourceId} --full`);
  if (i?.deleted) console.log(`  ${i.deleted} conversation(s) left out, because their page was deleted from ${sourceId}. To bring them back, with all others: gbrain connectors sync ${connectorRefArgs(connectorRef(r.provider, r.account)).join(' ')} --source ${sourceId} --full`);
  if (r.hint) console.log(`  ${r.hint.split('\n')[0]}`);
}
