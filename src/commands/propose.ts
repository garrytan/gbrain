/**
 * `gbrain propose [--days N] [--json] [--examples] [--hourly-usd N | --no-usd]`, `gbrain propose accept|decline
 * <rank|signal> [--expect <signal>[@<list id>]]` and `gbrain propose status`: onboarding job proposals (core in
 * src/core/onboard/propose.ts, answers and status in propose-accept.ts). Lists up to five jobs an agent could take on,
 * found in data already in the brain with no model call and ranked by estimated minutes saved in the next 7 days, each
 * with its arithmetic. Accept stores the estimate the owner saw and prints a read-only first unit of work; status shows
 * the estimate beside measured progress on the job's own items. Trusted local CLI; agents use the MCP ops propose_jobs
 * and propose_decide.
 */
import type { BrainEngine } from '../core/engine.ts';
import type { ProposeResult, ProposeSignal } from '../core/onboard/propose.ts';
import type { FirstUnitBrief, ProposeStatus } from '../core/onboard/propose-accept.ts';
import { describeEstimate } from '../core/onboard/propose-estimate.ts';

export const PROPOSE_HELP = 'Usage:\n'
  + '  gbrain propose [--days N] [--json] [--examples] [--hourly-usd N | --no-usd]\n'
  + '                                   Up to 5 jobs your agent could take on, ranked by estimated minutes saved\n'
  + '  gbrain propose accept <rank|signal> [--expect <signal>[@<list id>]] [--json]\n'
  + '                                   Take a job: keeps the estimate you saw and prints a first unit of work to review\n'
  + '  gbrain propose decline <rank|signal> [--expect <signal>[@<list id>]] [--json]\n'
  + '                                   Say no to a job (it is not offered again)\n'
  + '  gbrain propose status [--json]   Each accepted job: its estimate, measured progress, and actions agents logged\n\n'
  + 'Signals: waiting_on_you, owe_reply, meeting_prep, repeat_question, bulk_senders, repeat_task, repasted_context.\n'
  + '--days looks back N days (1-90, default 7). Estimates are stated assumptions shown with their arithmetic, never\n'
  + 'totalled; dollars appear only with your own rate (--hourly-usd, or gbrain config set value.hourly_usd <rate>).\n'
  + '--examples adds page titles on this terminal only. No model or provider is called.\n'
  + 'MCP: propose_jobs, propose_decide (the owner only).\n'
  + 'Guide: docs/guides/job-proposals.md';

const fillIn = (command: string) => /<[a-z]/.test(command) ? ' (replace each <...> first)' : '';

/** The human listing shared by gbrain propose and gbrain onboard --propose. */
export function renderProposeResult(r: ProposeResult, listId?: string | null): string[] {
  const out: string[] = [`Jobs your agent could take on (last ${r.days} days, ranked by estimated minutes saved in the next 7 days):`];
  for (const j of r.jobs) {
    out.push(`${j.rank}. ${j.sentence}${j.decision ? ` [${j.decision}]` : ''}`);
    out.push(`   ${describeEstimate(j.estimate)}`);
    if (j.cites.length) out.push(`   Pages: ${j.cites.map(c => c.slug).join(', ')}${j.count > j.cites.length && j.signal !== 'waiting_on_you' ? ' ...' : ''}`);
    if (j.examples?.length) out.push(`   Examples: ${j.examples.map(e => `${e.title} (${e.slug})`).join('; ')}`);
    const d = j.handled_by.kind === 'skill' ? j.handled_by.declared : undefined;
    if (d?.est_minutes_per_unit !== undefined) out.push(`   The skill's own figure: about ${d.est_minutes_per_unit} minutes each, estimated (not used to rank)`);
    out.push(j.handled_by.kind === 'skill' ? `   Do it with: skill ${j.handled_by.id} (${j.handled_by.catalog})${d?.job ? `, which says it can ${JSON.stringify(d.job)}` : ''}; or${fillIn(j.fallback_command)}: ${j.fallback_command}` : `   Do it with${fillIn(j.fallback_command)}: ${j.fallback_command}`);
    out.push(listId ? `   Take it: gbrain propose accept ${j.rank} --expect ${j.signal}@${listId}` : `   Take it: gbrain propose accept ${j.signal}`);
  }
  if (r.more.length) out.push(`Also found: ${r.more.map(m => `${m.rank}. ${m.signal} (${m.count})`).join(', ')}. Take one with gbrain propose accept <signal>.`);
  if (r.quiet.length) out.push(`Nothing found for: ${r.quiet.join(', ')}.`);
  if (r.quiet_capped.length) out.push(`The read for ${r.quiet_capped.join(', ')} stopped at its size limit, so it may have missed some.`);
  if (r.off.length) out.push(`Turned off (propose.signals.off): ${r.off.join(', ')}.`);
  out.push('Estimates are assumptions, not measurements, and jobs overlap, so there is no total. Change one with');
  out.push('gbrain config set propose.minutes_per_unit.<signal> <minutes>; see dollars with gbrain config set value.hourly_usd <rate>.');
  return out;
}

/** One-line notices for stderr: estimate settings out of range, and jobs installed skills declared for unknown signals. */
export function proposeNotices(r: ProposeResult): string[] {
  const out = r.settings_ignored.map(ig => `[gbrain notice propose_config_ignored] ${ig.key} holds ${JSON.stringify(ig.value)}, which is out of range, so the default stood. Fix: gbrain config set ${ig.key} <value> (or unset it).`);
  if (r.skill_jobs_ignored.length) out.push(`[gbrain notice propose_skill_jobs_ignored] Ignored ${r.skill_jobs_ignored.length} gbrain_jobs ${r.skill_jobs_ignored.length === 1 ? 'entry' : 'entries'} naming a signal this gbrain does not know: ${r.skill_jobs_ignored.map(i => `${i.skill} (${i.signal})`).join(', ')}. Check: gbrain skills check <skill folder>.`);
  return out;
}

export function renderBrief(b: FirstUnitBrief): string[] {
  return [
    'First unit (a preview: only your acceptance was saved; no work has started):',
    `  ${b.action}`,
    ...(b.items.length ? b.items.map(i => `  - ${i.slug} (source ${i.source_id})`) : ['  (no page is open for this job right now)']),
    ...(b.skill ? [`  Do it with: skill ${b.skill.id} (${b.skill.catalog})${b.skill.job ? `, which says it can ${JSON.stringify(b.skill.job)}` : ''}`] : []),
    `  Command${fillIn(b.command)}: ${b.command}`,
  ];
}

export function renderProposeStatus(s: ProposeStatus): string[] {
  if (!s.jobs.length) return ['No accepted jobs yet. Run gbrain propose, then gbrain propose accept <rank> --expect <signal>.'];
  const out: string[] = [];
  for (const j of s.jobs) {
    out.push(`${j.signal}, accepted ${j.accepted_at.slice(0, 10)}`);
    out.push(`  Estimate (at accept): ${j.estimate ? describeEstimate(j.estimate) : 'none stored (accepted before estimates)'}`);
    out.push(j.measured.status === 'measured' ? `  Measured: ${j.measured.done} of ${j.measured.of} ${j.measured.what}` : `  Measured: ${j.measured.status === 'unavailable' ? 'unavailable' : 'not measured'} (${j.measured.why})`);
    out.push(j.logged.status === 'logged' ? `  Logged: ${j.logged.partial ? 'at least ' : ''}${j.logged.actions} agent ${j.logged.actions === 1 ? 'action' : 'actions'} with approval rule propose:${j.signal}` : `  Logged: unavailable (${j.logged.why})`);
  }
  out.push('No total: estimates are assumptions and jobs overlap.');
  return out;
}

function flagValue(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
}

export async function runPropose(engine: BrainEngine, args: string[]): Promise<void> {
  const json = args.includes('--json');
  const { exitCliError, usageError } = await import('../cli/cli-error.ts');
  const { opError } = await import('../core/ops/contract.ts');
  if (args.includes('--help') || args.includes('-h') || args[0] === 'help') { console.log(PROPOSE_HELP); return; }
  const { PROPOSE_MAX_DAYS, PROPOSE_SIGNALS, proposeJobs, refreshProposalCache, clampDays, PROPOSE_DEFAULT_DAYS } = await import('../core/onboard/propose.ts');
  const { ProposeOfferChanged, answerProposal, proposeStatus, recordProposeList, resolveProposeTarget } = await import('../core/onboard/propose-accept.ts');
  for (const name of ['--days', '--hourly-usd', '--expect']) {
    const v = flagValue(args, name);
    if (args.includes(name) && (v === undefined || v.startsWith('--'))) exitCliError(usageError(`${name} needs a value.`, name === '--expect' ? 'For example gbrain propose accept 1 --expect owe_reply.' : `For example gbrain propose ${name} ${name === '--days' ? '14' : '150'}.`), 'propose', { json });
  }
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : null;
  if (sub === 'status') {
    const s = await proposeStatus(engine);
    console.log(json ? JSON.stringify(s, null, 2) : renderProposeStatus(s).join('\n'));
    return;
  }
  if (sub === 'accept' || sub === 'decline') {
    const t = await resolveProposeTarget(engine, args[1], flagValue(args, '--expect'));
    if (!t.ok) {
      exitCliError(t.code === 'invalid_params' ? usageError(t.message, t.suggestion) : opError(t.code, t.message, t.suggestion), 'propose', { json });
      return;
    }
    const r = await answerProposal(engine, { signal: t.signal, decision: sub === 'accept' ? 'accepted' : 'declined', by: 'cli', rank: t.rank, days: t.days, estimate: t.estimate, items: t.items, count: t.count }).catch(e => {
      if (!(e instanceof ProposeOfferChanged)) throw e;
      return exitCliError(opError('propose_list_changed', e.message, e.why === 'off' ? `Choose another job, or take ${t.signal} out of propose.signals.off and run gbrain propose --days ${t.days} again.` : `Run gbrain propose --days ${t.days} and choose again.`), 'propose', { json });
    });
    if (!r.verified) exitCliError(opError('propose_answer_unverified', `${t.signal}: the answer did not show up in the stored state, so it is not confirmed (effects unknown).`, 'Run gbrain propose --json to read what is stored, then answer again.'), 'propose', { json });
    if (json) { console.log(JSON.stringify(r, null, 2)); return; }
    console.log(`${t.signal}${t.rank ? ` (rank ${t.rank})` : ''}: ${r.decision}${r.already ? ', as before' : ''} (verified in the stored state).`);
    if (r.decision === 'accepted') {
      console.log(`Estimate kept: ${r.estimate ? describeEstimate(r.estimate) : 'none (this job was not in the list)'}.`);
      console.log(renderBrief(r.brief!).join('\n'));
      console.log('Track it: gbrain propose status');
    }
    return;
  }
  if (sub) exitCliError(usageError(`unknown propose subcommand ${sub}.`, 'Run gbrain propose, gbrain propose status, or gbrain propose accept|decline <rank|signal>.'), 'propose', { json });
  const rawDays = flagValue(args, '--days');
  const days = rawDays === undefined ? undefined : Number(rawDays);
  if (days !== undefined && !(Number.isInteger(days) && days >= 1 && days <= PROPOSE_MAX_DAYS)) exitCliError(usageError('--days needs a whole number of days from 1 to 90.', 'For example gbrain propose --days 14.'), 'propose', { json });
  const { parseHourlyUsd, readEstimateSettings } = await import('../core/onboard/propose-estimate.ts');
  const rawRate = flagValue(args, '--hourly-usd');
  const noUsd = args.includes('--no-usd');
  if (rawRate !== undefined && noUsd) exitCliError(usageError('--hourly-usd and --no-usd contradict each other.', 'Pass one, for example gbrain propose --hourly-usd 150.'), 'propose', { json });
  const rate = rawRate === undefined ? null : parseHourlyUsd(rawRate);
  if (rawRate !== undefined && rate === null) exitCliError(usageError('--hourly-usd needs a number of dollars above 0 and at most 10000.', 'For example gbrain propose --hourly-usd 150.'), 'propose', { json });
  const settings = await readEstimateSettings(engine, PROPOSE_SIGNALS, { hourlyUsd: rate, noUsd });
  const ranking: Array<{ signal: ProposeSignal; sentence: string }> = [];
  const r = await proposeJobs(engine, { days: clampDays(days), settings, examples: args.includes('--examples'), ranking });
  if (r.days === PROPOSE_DEFAULT_DAYS) await refreshProposalCache(engine, { ranking }).catch(() => null); // silent-read-ok: the session-start cache is optional
  const listId = await recordProposeList(engine, r);
  for (const line of proposeNotices(r)) console.error(line);
  if (json) { console.log(JSON.stringify({ ...r, list_id: listId }, null, 2)); return; }
  if (!r.jobs.length) { console.log(`No jobs to propose from the last ${r.days} days of this brain. Connect more (gbrain google setup, gbrain transcripts archive) and run it again.`); return; }
  console.log(renderProposeResult(r, listId).join('\n'));
}
