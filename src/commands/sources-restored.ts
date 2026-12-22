/**
 * `gbrain sources check-restored` and `gbrain sources repair-restored` (backup/restored-sources.ts): find, then put back,
 * the source settings a backup restore made by an earlier release dropped.
 *
 * The check opens the brain read-only and prints source ids, settings and counts, never page content. The repair prints
 * the same findings, and with `--include-untraced` the slugs it would close, and changes nothing without `--apply`; it
 * reconnects nothing. `--reopen` takes back one such page.
 */
import type { BrainEngine } from '../core/engine.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { cliRenderContext, toAgentError } from '../core/agent-output.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { getCliOptions } from '../core/cli-options.ts';
import { checkRestoredSources, reopenRestoredPages, repairRestoredSources, untracedPages, type RestoredSourcesRepair, type RestoredSourcesReport } from '../core/backup/restored-sources.ts';
import type { UntracedPage } from '../core/engine-sql/restored-sources.ts';

const USAGE = {
  'check-restored': 'check-restored [--json]',
  'repair-restored': 'repair-restored [<id>... | --include-untraced | --reopen <source>:<slug>...] [--apply] [--json]',
} as const;
type Sub = keyof typeof USAGE;
const usage = (sub: Sub, brain: string): string => `gbrain --brain ${brain} sources ${USAGE[sub]}`;

interface Args { ids: string[]; apply: boolean; includeUntraced: boolean; reopen: UntracedPage[] }

function parseArgs(sub: Sub, args: string[], brain: string): Args {
  const flags = sub === 'repair-restored' ? ['--json', '--apply', '--include-untraced', '--reopen'] : ['--json'];
  const unknown = args.find(arg => arg.startsWith('-') && !flags.includes(arg));
  if (unknown) throw opError('invalid_params', `Unknown flag ${unknown}.`, `Usage: ${usage(sub, brain)}`);
  const ids = args.filter(arg => !arg.startsWith('-'));
  if (sub === 'check-restored' && ids.length) throw opError('invalid_params', 'check-restored takes no source id; it always covers the whole brain.', `Usage: ${usage(sub, brain)}`);
  const includeUntraced = args.includes('--include-untraced');
  if (ids.length && includeUntraced) throw opError('invalid_params', '--include-untraced covers the whole brain, so it cannot be combined with source ids; no source or row was changed.', 'Repair the named sources without --include-untraced first.');
  const apply = args.includes('--apply');
  if (!args.includes('--reopen')) return { ids, apply, includeUntraced, reopen: [] };
  const reopen = ids.map(id => ({ source_id: id.slice(0, Math.max(id.indexOf(':'), 0)), slug: id.slice(id.indexOf(':') + 1) }));
  if (includeUntraced || !reopen.length || reopen.some(page => !page.source_id || !page.slug)) throw opError('invalid_params', '--reopen takes one or more pages as <source>:<slug> and no other option but --apply and --json; no page was opened.', `Usage: ${usage(sub, brain)}`);
  return { ids: [], apply, includeUntraced, reopen };
}

/** Printed with every finding: a restored brain's grants were not re-checked by the restore. */
const ACCESS_HOLD = 'Give nobody more access to this brain until its ownership and permissions have been checked independently.';

const settings = (config: Record<string, unknown>): string => Object.entries(config).map(([key, value]) => `${key}: ${value}`).join(', ');

/** Rows or sources the plain repair does not settle: a lost record, a source added again without the setting, derived rows whose input is gone. */
const unsettled = (report: RestoredSourcesReport): boolean => !!report.untraced_rows || !!report.unsure_concepts || uncounted(report) || report.no_record.length > 0 || report.unreadable_records.length > 0 || report.sources.some(addedAgainWithout);
/** Derived rows whose input is gone may exist, but this schema or engine has no marks to tell them by. */
const uncounted = (report: RestoredSourcesReport): boolean => report.untraced_rows === null;
/** Of those, the ones a schema upgrade makes countable. */
const oldSchema = (report: RestoredSourcesReport): boolean => uncounted(report) && report.pages_affected !== null;
const addedAgainWithout = (s: { status: string; not_in_force: string[] }): boolean => s.status === 'replaced' && s.not_in_force.length > 0;

function describe(report: RestoredSourcesReport): string[] {
  if (!report.restored) return ['This brain was never restored from a gbrain backup.'];
  const lines = [report.restores ? `This brain was restored from a gbrain backup ${report.restores} time${report.restores === 1 ? '' : 's'}.` : 'This brain was restored from a gbrain backup, and the record of that restore is missing.'];
  for (const s of report.sources) {
    const rows = s.pages === null ? '' : ` (${s.pages} pages, ${s.facts} facts)`;
    if (s.status === 'needs_repair') lines.push(`  ${s.source_id}: lost ${settings(s.missing)}${rows}`);
    else if (s.status === 'changed_since') lines.push(`  ${s.source_id}: had ${settings(s.had)}; set differently since the restore, left alone${rows}`);
    else if (addedAgainWithout(s)) lines.push(`  ${s.source_id}: had ${settings(s.had)}; added again since the restore without ${s.not_in_force.join(', ')}, left alone${rows}`);
    else if (s.status === 'replaced') lines.push(`  ${s.source_id}: had ${settings(s.had)}; removed or added again since the restore, left alone`);
    else lines.push(`  ${s.source_id}: ok, ${settings(s.had)} is in force${rows}`);
  }
  if (report.pages_affected === null) lines.push('Pages and the rows derived from them are not counted on this engine.');
  else if (report.pages_affected || report.derived_facts) lines.push(`Pages affected: ${report.pages_affected}, of which ${report.derived_pages} are in other sources and were derived from these. Derived facts: ${report.derived_facts}.`);
  if (report.untraced_rows) lines.push(`${report.untraced_rows} row(s) come from an input that no longer exists, or are concept or question pages with no input on record. If an input was deleted after the restore, gbrain cannot tell whether it was owner-only. The --include-untraced option of repair-restored lists these pages, and with --apply makes all of these rows owner-only, besides repairing every source.`);
  if (report.unsure_concepts) lines.push(`${report.unsure_concepts} concept or question page(s) have an input on record. gbrain cannot tell whether one of them also had an owner-only input that was deleted after the restore, and the repair leaves them open. Read them before you give anyone access: gbrain list --type concept, and --type question.`);
  if (uncounted(report)) lines.push(oldSchema(report) ? 'Derived rows whose input is gone are not counted until the database schema is upgraded.'
    : 'Derived rows whose input is gone are not counted on this engine, so the repair may not cover all of them.');
  if (report.no_record.length) lines.push(`Restore record missing, earlier settings unknown: ${report.no_record.join(', ')}.`);
  if (report.unreadable_records.length) lines.push(`Restore record unreadable: ${report.unreadable_records.join(', ')}.`);
  if (!report.needs_repair) lines.push(unsettled(report) ? 'No source has a setting to put back; review what is listed above.' : 'No source needs a repair.');
  if (report.needs_repair || unsettled(report)) lines.push(ACCESS_HOLD);
  return lines;
}

const PAGES_SHOWN = 50;
function describeUntraced(pages: UntracedPage[], rows: number, brain: string): string[] {
  const others = rows - pages.length;
  const other = others > 0 ? [`${others} other row(s), such as facts, are to be made owner-only too. --reopen opens one of these only with a page it comes from.`] : [];
  if (!pages.length) return other;
  return [`${pages.length} page(s) with no input to trace, to be made owner-only. Some may be ordinary pages:`, ...pages.slice(0, PAGES_SHOWN).map(p => `  ${p.source_id}:${p.slug}`),
    ...(pages.length > PAGES_SHOWN ? [`  and ${pages.length - PAGES_SHOWN} more; --json lists them all`] : []), ...other, reopenHint(brain)];
}
const reopenCommand = (brain: string, page = '<source>:<slug>'): string => `gbrain --brain ${brain} sources repair-restored --reopen ${page} --apply`;
const reopenHint = (brain: string): string => `Closing a page changes nothing in it. To open one again: ${reopenCommand(brain)}`;

const UPGRADE_SCHEMA = ['gbrain', 'init', '--migrate-only'];

export async function runRestoredSources(engine: BrainEngine, sub: Sub, rest: string[]): Promise<void> {
  const json = rest.includes('--json');
  // Every printed command names the brain this one ran on: the default can be another one in the next shell.
  const brain = resolveBrainId(getCliOptions().brain);
  try {
    const args = parseArgs(sub, rest, brain);
    const command = (sub: Sub, ...rest: string[]): string[] => ['gbrain', '--brain', brain, 'sources', sub, ...rest];
    if (args.reopen.length) {
      const rows = await reopenRestoredPages(engine, args.reopen, { apply: args.apply });
      const names = args.reopen.map(p => `${p.source_id}:${p.slug}`);
      const next = args.apply ? command('check-restored') : command('repair-restored', '--reopen', ...names, '--apply');
      console.log(json ? JSON.stringify({ applied: args.apply, reopen: args.reopen, reopened_rows: rows, next })
        : `${args.apply ? `Opened again: ${names.join(', ')} (${rows} row(s)). The repair leaves them open from now on.\nCheck again` : `Everyone who can read the source could read ${names.join(', ')} again. Nothing was changed. Apply`}: ${next.join(' ')}`);
      return;
    }
    const untraced = args.includeUntraced ? await untracedPages(engine) : [];
    const report = await checkRestoredSources(engine);
    const unknown = args.ids.find(id => !report.sources.some(s => s.source_id === id));
    if (unknown) throw opError('invalid_params', `Source ${unknown} is not one a restore detached with settings to keep; no source was changed.`, `Run ${command('check-restored').join(' ')} to see which sources it can repair.`);
    if (args.apply) {
      const result: RestoredSourcesRepair = await repairRestoredSources(engine, { only: args.ids, includeUntraced: args.includeUntraced });
      const changed = result.repaired.length > 0 || result.marked_rows > 0;
      const open = changed || report.needs_repair || unsettled(report);
      if (json) console.log(JSON.stringify({ applied: true, ...result, ...(open ? { notice: ACCESS_HOLD } : {}), ...(result.marked_rows ? { reopen: reopenCommand(brain) } : {}), next: command('check-restored') }));
      else console.log([...result.repaired.map(r => `Source "${r.source_id}": set ${settings(r.set)}. Connector settings were not changed.`), ...(result.marked_rows ? [`${result.marked_rows} row(s) made owner-only.`, reopenHint(brain)] : []),
        ...(changed ? [] : [open ? 'No source or row was changed; the check lists what is still open.' : 'No source needed a repair.']), ...(open ? [ACCESS_HOLD] : []), `Check again: ${command('check-restored').join(' ')}`].join('\n'));
      return;
    }
    const selected = report.sources.some(s => s.status === 'needs_repair' && (!args.ids.length || args.ids.includes(s.source_id)));
    const next = sub === 'repair-restored' && (selected || (args.includeUntraced && report.untraced_rows)) ? command(sub, ...args.ids, '--apply', ...(args.includeUntraced ? ['--include-untraced'] : []))
      : report.needs_repair ? command('repair-restored') : report.untraced_rows ? command('repair-restored', '--include-untraced') : oldSchema(report) && brain === HOST_BRAIN_ID ? UPGRADE_SCHEMA : null;
    // init always migrates this machine's own brain, never a mounted one.
    const elsewhere = oldSchema(report) && brain !== HOST_BRAIN_ID ? `Upgrade the schema of brain "${brain}" from its own gbrain home, not from here.` : null;
    if (json) console.log(JSON.stringify({ applied: false, ...report, ...(args.includeUntraced ? { untraced_pages: untraced, reopen: reopenCommand(brain) } : {}), ...(report.needs_repair || unsettled(report) ? { notice: ACCESS_HOLD } : {}), next, ...(elsewhere ? { upgrade: elsewhere } : {}) }));
    else console.log([...describe(report), ...(args.includeUntraced ? describeUntraced(untraced, report.untraced_rows ?? 0, brain) : []), ...(elsewhere ? [elsewhere] : []), ...(next ? [`${next === UPGRADE_SCHEMA ? 'Upgrade the schema, then check again' : next.includes('--apply') ? 'Nothing was changed. Apply' : 'Preview the repair'}: ${next.join(' ')}`] : [])].join('\n'));
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    const env = toAgentError(error, { transport: 'cli', command: `sources ${sub}`, render: cliRenderContext() });
    console.log(json ? JSON.stringify(env) : `Refused (${error.code}): ${error.message}\nFix: ${error.suggestion ?? usage(sub, brain)}`);
    setCliExitVerdict(error.code === 'invalid_params' ? 2 : 1);
  }
}
