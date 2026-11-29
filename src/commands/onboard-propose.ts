/**
 * `gbrain onboard --propose`: the CLI shell over src/core/onboard/onboard-propose.ts (GST-4184). Validates flags, asks
 * the one question the run may ask (import this machine's recent agent sessions?) and renders the stages, the
 * coverage and the ranked jobs. A thin client has no local mail or sessions to bring in, so it asks the brain host
 * for its proposals (MCP propose_jobs) and reports both ingest stages skipped.
 */
import { isAbsolute } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import type { CliDispatchContext } from '../cli/command-table.ts';
import type { OnboardProposeResult, StageReport, HistoryMode } from '../core/onboard/onboard-propose.ts';
import type { ProposeResult } from '../core/onboard/propose.ts';

const VALUE_FLAGS = ['--days', '--budget-ms', '--history-decision', '--history-dir', '--hourly-usd'] as const;

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export async function runOnboardPropose(engine: BrainEngine, args: string[], dispatch: Pick<CliDispatchContext, 'makeContext'> = {}): Promise<void> {
  const json = args.includes('--json');
  const { exitCliError, usageError } = await import('../cli/cli-error.ts');
  const usage = (message: string, suggestion: string): never => exitCliError(usageError(message, suggestion), 'onboard', { json });
  for (const name of VALUE_FLAGS) {
    const v = flagValue(args, name);
    if (args.includes(name) && (v === undefined || v.startsWith('--'))) usage(`${name} needs a value.`, 'Run gbrain onboard --help for an example.');
  }
  for (const other of ['--check', '--auto', '--history', '--explain', '--max-usd', '--target-score']) {
    if (args.includes(other)) usage(`${other} plans brain remediation and does not combine with --propose.`, `Run gbrain onboard --propose and gbrain onboard ${other} separately.`);
  }
  const noIngest = args.includes('--no-ingest');
  const importNow = args.includes('--import-history');
  const decisionId = flagValue(args, '--history-decision');
  if (noIngest && (importNow || decisionId)) usage('--no-ingest skips the session import, so it contradicts --import-history and --history-decision.', 'Pass one of them.');
  if (importNow && decisionId) usage('--import-history and --history-decision both answer the import question.', 'Pass --history-decision <id> to import the sessions a preview showed, or --import-history to preview and import now.');
  const historyDir = flagValue(args, '--history-dir');
  if (historyDir !== undefined && !isAbsolute(historyDir)) usage('--history-dir needs an absolute path.', 'For example gbrain onboard --propose --history-dir /home/alice-example/sessions.');
  if (decisionId !== undefined && !/^[0-9a-f-]{8,40}$/.test(decisionId)) usage('--history-decision needs the decision id an earlier run printed.', 'Run gbrain onboard --propose to get a new one.');
  const { PROPOSE_SIGNALS } = await import('../core/onboard/propose.ts');
  const { HISTORY_MAX_DAYS } = await import('../core/onboard/history-import.ts');
  const rawDays = flagValue(args, '--days');
  const days = rawDays === undefined ? 7 : Number(rawDays);
  if (!(Number.isInteger(days) && days >= 1 && days <= HISTORY_MAX_DAYS)) usage(`--days needs a whole number of days from 1 to ${HISTORY_MAX_DAYS}.`, 'For example gbrain onboard --propose --days 14.');
  const { ONBOARD_PROPOSE_BUDGET_MS } = await import('../core/onboard/onboard-propose.ts');
  const rawBudget = flagValue(args, '--budget-ms');
  const budgetMs = rawBudget === undefined ? ONBOARD_PROPOSE_BUDGET_MS : Number(rawBudget);
  if (!(Number.isInteger(budgetMs) && budgetMs >= 10_000 && budgetMs <= 600_000)) usage('--budget-ms needs a whole number of milliseconds from 10000 to 600000.', 'For example gbrain onboard --propose --budget-ms 180000.');
  const rawRate = flagValue(args, '--hourly-usd');
  const noUsd = args.includes('--no-usd');
  if (rawRate !== undefined && noUsd) usage('--hourly-usd and --no-usd contradict each other.', 'Pass one, for example gbrain onboard --propose --hourly-usd 150.');
  const { parseHourlyUsd, readEstimateSettings } = await import('../core/onboard/propose-estimate.ts');
  const rate = rawRate === undefined ? null : parseHourlyUsd(rawRate);
  if (rawRate !== undefined && rate === null) usage('--hourly-usd needs a number of dollars above 0 and at most 10000.', 'For example gbrain onboard --propose --hourly-usd 150.');

  const { loadConfig, isThinClient } = await import('../core/config.ts');
  const cfg = loadConfig();
  if (isThinClient(cfg)) {
    const { callRemoteTool, unpackToolResult } = await import('../core/mcp-client.ts');
    const proposals = unpackToolResult<ProposeResult>(await callRemoteTool(cfg!, 'propose_jobs', { days }, { timeoutMs: 30_000 }));
    const skipped = (name: StageReport['name']): StageReport => ({ name, status: 'skipped', reason: 'thin_client' });
    const r: OnboardProposeResult = { schema: 'gbrain.onboard_propose', schema_version: 1, days: proposals.days, stages: [skipped('google'), skipped('sessions'), { name: 'proposals', status: 'done', detail: { jobs: proposals.jobs.length, more: proposals.more.length, from: 'brain_host' } }], coverage: [], degraded: [], proposals, list_id: null, exit: 0 };
    return print(r, json);
  }

  const history: HistoryMode = decisionId ? { mode: 'decision', decisionId } : importNow ? { mode: 'now' } : { mode: 'offer' };
  const interactive = !json && !args.includes('--yes') && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const { promptYesNo } = await import('../core/interaction.ts');
  const { runOnboardPropose: run } = await import('../core/onboard/onboard-propose.ts');
  const makeContext = dispatch.makeContext;
  const r = await run(engine, {
    days, budgetMs, google: !args.includes('--no-google'), ingest: !noIngest, history, examples: args.includes('--examples'), dir: historyDir, env: process.env,
    brainId: (await import('../core/brain-resolver.ts')).resolveBrainId((await import('../core/cli-options.ts')).getCliOptions().brain ?? null),
    settings: await readEstimateSettings(engine, PROPOSE_SIGNALS, { hourlyUsd: rate, noUsd }),
    ...(interactive ? { confirm: p => promptYesNo(`Import ${p.sessions} agent session(s) from ${p.from} to ${p.to} on this machine into this brain? No model call is made. [y/N] `) } : {}),
    ...(makeContext ? { makeContext: (source: string) => makeContext(engine, { source }) } : {}),
  });
  for (const ig of r.proposals.settings_ignored) console.error(`[gbrain notice propose_config_ignored] ${ig.key} holds ${JSON.stringify(ig.value)}, which is out of range, so the default stood. Fix: gbrain config set ${ig.key} <value> (or unset it).`);
  await print(r, json);
  if (r.exit === 1) {
    const { opError } = await import('../core/ops/contract.ts');
    const failed = r.stages.find(s => s.status === 'failed');
    exitCliError(opError('onboard_propose_ingest_failed', `Every ingest stage this run tried failed, and the brain holds no job to propose yet${failed?.message ? `: ${failed.message}` : '.'}`, failed?.next ? `Run ${failed.next.argv.join(' ')}, then gbrain onboard --propose again.` : 'Run gbrain onboard --propose again.'), 'onboard', { json: false });
  }
  if (r.exit) (await import('../core/cli-force-exit.ts')).setCliExitVerdict(r.exit);
}

async function print(r: OnboardProposeResult, json: boolean): Promise<void> {
  if (json) { console.log(JSON.stringify(r, null, 2)); return; }
  for (const line of renderOnboardPropose(r)) console.log(line);
  const { renderProposeResult } = await import('./propose.ts');
  if (!r.proposals.jobs.length) { console.log(`No jobs to propose from the last ${r.proposals.days} days yet. Connect more (gbrain google setup) or import sessions, then run gbrain onboard --propose again.`); return; }
  console.log(renderProposeResult(r.proposals, r.list_id).join('\n'));
}

const STAGE_LABEL: Record<StageReport['name'], string> = { google: 'Mail and calendar', sessions: 'Agent sessions', proposals: 'Job proposals' };
const REASON_TEXT: Record<string, string> = {
  no_google: 'skipped (--no-google)', no_ingest: 'skipped (--no-ingest)', not_connected: 'not connected', sync_running: 'a sync is already running',
  thin_client: 'read on the brain host', nothing_found: 'nothing found in the window', already_answered: 'already imported by this decision',
  decision_expired: 'the decision expired, so here is a new preview', decision_unavailable: 'that decision can no longer be used, so here is a new preview', import_running: 'another run is importing this decision',
  member_bound: 'not offered on a brain that serves several people', team_brain: 'not offered on a mounted brain', shared_brain: 'not offered on a shared brain', audience_unproven: 'not offered until the brain\'s audience is known',
  archive_off: 'the conversation archive is off', budget: 'stopped at the time budget', some_failed: 'some sources failed', held_items: 'some items are held', auth: 'sign-in problem', quota: 'Google quota', aborted: 'stopped at the time budget',
};

export function renderOnboardPropose(r: OnboardProposeResult): string[] {
  const lines: string[] = [];
  for (const s of r.stages) {
    if (s.name === 'proposals') continue;
    const reason = s.reason ? ` (${REASON_TEXT[s.reason] ?? s.reason})` : '';
    if (s.name === 'sessions' && s.status === 'offered') {
      const d = s.detail as { sessions: number; from: string; to: string };
      lines.push(`${STAGE_LABEL[s.name]}: found ${d.sessions} session(s) from ${d.from} to ${d.to}${reason}. Nothing was imported.`);
    } else if (s.name === 'sessions' && s.detail && 'sessions_imported' in s.detail) {
      lines.push(`${STAGE_LABEL[s.name]}: ${s.status}, ${s.detail.sessions_imported} session(s) imported${reason}.`);
    } else lines.push(`${STAGE_LABEL[s.name]}: ${s.status}${reason}${s.message ? `: ${s.message}` : ''}.`);
    if (s.next) lines.push(`  next: ${s.next.argv.join(' ')}  (${s.next.why})`);
  }
  for (const c of r.coverage) {
    const mail = c.gmail.state === 'complete' ? `complete${c.gmail.oldest ? ` back to ${c.gmail.oldest.slice(0, 10)}` : ''}` : c.gmail.oldest ? `${c.gmail.state}, back to ${c.gmail.oldest.slice(0, 10)} so far` : c.gmail.state.replace('_', ' ');
    lines.push(`  ${c.source_id}: mail ${mail}; calendar ${c.calendar.state.replace('_', ' ')}; ${c.threads_active} thread(s) active in the last ${r.days} days`);
  }
  if (r.stages.some(s => s.status === 'pending')) lines.push('Some writes were accepted and are still landing; run gbrain onboard --propose again in a minute for the full list.');
  lines.push('');
  return lines;
}
