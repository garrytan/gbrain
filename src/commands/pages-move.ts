/**
 * `gbrain pages move <slug...> --from <source> --to <source> [--open] [--apply --expect <hash>] [--json]` (#295631): moves
 * pages to another source with everything that belongs to them (core/persistence/page-move.ts). Without `--apply` it shows
 * what would move and changes nothing. Trusted local command only.
 */
import type { BrainEngine } from '../core/engine.ts';
import { cliRenderContext, shellQuote, toAgentError } from '../core/agent-output.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { cliOptsToProgressOptions, getCliOptions } from '../core/cli-options.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { createProgress } from '../core/progress.ts';
import { applyPageMove, planPageMove, type MoveOutcome, type MovePlan, type MovePlanPage } from '../core/persistence/page-move.ts';

const USAGE = 'gbrain pages move <slug...> --from <source> --to <source> [--open] [--apply --expect <hash>] [--json]';

type PageFacts = Pick<MovePlanPage, 'slug' | 'old_file' | 'new_path' | 'made_from' | 'private'> & { marks_private: MovePlanPage['marks_private'] | 'mark_missing'; counts: Partial<MovePlanPage['counts']> };
/** What a preview shows and binds. Each engine makes its own. */
export type ShownPlan = Pick<MovePlan, 'from' | 'to' | 'open' | 'blocked' | 'already_moved' | 'unfinished' | 'old_files' | 'hash'> & { pages: PageFacts[]; new_readers?: string | null; notes?: string[] };
/** How an engine looks at the pages, and moves them. */
export interface Mover<P extends ShownPlan> { plan: (args: MoveArgs) => Promise<P>; apply: (plan: P, tick: (slug: string) => void) => Promise<MoveOutcome[]> }

export interface MoveArgs { slugs: string[]; from: string; to: string; open: boolean; apply: boolean; expect: string | null; json: boolean }

export function parseMoveArgs(args: readonly string[]): MoveArgs {
  const usage = (message: string) => opError('invalid_params', message, `Usage: ${USAGE}`);
  const values: Record<string, string | null> = { '--from': null, '--to': null, '--expect': null };
  const slugs: string[] = [];
  let open = false, apply = false, json = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!, name = arg.split('=', 1)[0]!;
    if (name in values) {
      const value = arg === name ? args[++i] : arg.slice(name.length + 1);
      if (!value || value.startsWith('-')) throw usage(`${name} takes a value.`);
      if (values[name] !== null) throw usage(`${name} was given more than once.`);
      values[name] = value;
    } else if (arg === '--open') open = true;
    else if (arg === '--apply') apply = true;
    else if (arg === '--json') json = true;
    else if (arg.startsWith('-')) throw usage(`Unknown flag ${arg}.`);
    else slugs.push(arg);
  }
  if (!slugs.length) throw usage('Name the pages to move.');
  if (!values['--from'] || !values['--to']) throw usage('Name both sources with --from and --to.');
  if (apply !== (values['--expect'] !== null)) throw usage('--apply needs --expect with the hash of the preview, and --expect needs --apply.');
  return { slugs, from: values['--from'], to: values['--to'], open, apply, expect: values['--expect']!, json };
}

const command = (a: MoveArgs) => ['gbrain', 'pages', 'move', ...a.slugs, '--from', a.from, '--to', a.to, ...(a.open ? ['--open'] : [])];
const historyNote = (from: string) => `The commits of ${from} so far still hold these texts, and so does every copy of that repository.`;
const movable = (plan: ShownPlan): boolean => plan.pages.length + plan.unfinished.length + plan.old_files.length > 0;
const gained = (plan: ShownPlan) => `${plan.new_readers![0]!.toUpperCase()}${plan.new_readers!.slice(1)} ${plan.to}, but not ${plan.from}.`;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function describePlan(plan: ShownPlan, args: MoveArgs): string {
  const lines: string[] = [plan.pages.length ? `Would move ${plural(plan.pages.length, 'page')} from ${plan.from} to ${plan.to}:` : `Nothing to move from ${plan.from} to ${plan.to}.`];
  for (const page of plan.pages) {
    const notes = [page.old_file ? (page.new_path === page.old_file.path ? `file ${page.new_path}` : `file ${page.old_file.path} -> ${page.new_path}`) : page.new_path ? `gets the file ${page.new_path}` : 'no file, only in the database',
      ...(page.counts.facts ? [plural(page.counts.facts, 'fact')] : []), ...(page.private ? ['private'] : []), ...(page.made_from ? [`made from ${page.made_from}`] : [])];
    lines.push(`  ${page.slug} (${notes.join(', ')})`);
    if (page.marks_private === 'leaves_private_source') lines.push(`    gets visibility: private first, because ${plan.from} is a private source; --open leaves it without the mark`);
    if (page.marks_private === 'more_readers') lines.push('    gets visibility: private first');
    if (page.marks_private === 'mark_missing') lines.push('    gets visibility: private first, because it is private and its file no longer says so');
    if (page.marks_private === 'origin_stays') lines.push('    gets visibility: private first, because it is private only through the page it was made from');
    if (page.counts.facts_elsewhere) lines.push(`    ${plural(page.counts.facts_elsewhere, 'fact')} about it that ${page.counts.facts_elsewhere === 1 ? 'isn\'t' : 'aren\'t'} on the page ${page.counts.facts_elsewhere === 1 ? 'stays' : 'stay'} in ${plan.from}`);
    if (page.counts.loops_kept) lines.push(`    ${plural(page.counts.loops_kept, 'open loop')} already in ${plan.to} stay as they are`);
  }
  if (plan.new_readers && plan.pages.some(page => page.marks_private === 'more_readers')) lines.push(`${gained(plan)} So a page without a private mark gets visibility: private first; --open leaves it without the mark.`);
  if (plan.new_readers && args.open && plan.pages.some(page => !page.private)) lines.push(`${gained(plan)} With --open they can read ${plan.pages.length === 1 ? 'this page' : 'these pages, except the private ones,'} afterwards.`);
  if (plan.notes) lines.push(...plan.notes);
  if (plan.blocked.length) lines.push(`Can't move ${plural(plan.blocked.length, 'page')}:`, ...plan.blocked.map(b => `  ${b.slug}: ${b.why} ${b.fix}`));
  if (plan.unfinished.length) lines.push(`Would finish the move an earlier run started: ${plan.unfinished.map(move => move.slug).join(', ')}. Run this once more afterwards for what was made from ${plan.unfinished.length === 1 ? 'it' : 'them'}.`);
  if (plan.already_moved.length) lines.push(`Already in ${plan.to}: ${plan.already_moved.join(', ')}`);
  if (plan.old_files.length) lines.push(`Would remove from ${plan.from} the old copies of pages already in ${plan.to}: ${plan.old_files.map(file => file.path).join(', ')}`);
  if (movable(plan)) lines.push(historyNote(plan.from), `To ${plan.pages.length ? 'move them' : plan.unfinished.length ? 'finish it' : 'remove it'}: ${shellQuote([...command(args), '--apply', '--expect', plan.hash])}`);
  return lines.join('\n');
}

const OUTCOME: Record<MoveOutcome['status'], (o: MoveOutcome, plan: ShownPlan) => string> = {
  moved: () => 'moved',
  moved_old_file_kept: (o, plan) => `moved, but the old file stays in ${plan.from}: ${o.why}`,
  moved_old_file_pending: (o, plan) => `moved; the old file in ${plan.from} is removed by GBrain's writer shortly`,
  pending: o => `waits for GBrain's writer: gbrain write-request ${o.request_id}`,
  failed: o => `not moved: ${o.why}`,
};

export const runPagesMove = (engine: BrainEngine, args: string[]): Promise<void> =>
  movePages({ plan: parsed => planPageMove(engine, parsed), apply: (plan, tick) => applyPageMove(engine, plan, tick) }, args);

export async function movePages<P extends ShownPlan>(mover: Mover<P>, args: string[]): Promise<void> {
  const json = args.includes('--json');
  try {
    const parsed = parseMoveArgs(args);
    const plan = await mover.plan(parsed);
    if (!parsed.apply) {
      console.log(json ? JSON.stringify({ status: 'preview', ...plan, apply: movable(plan) ? [...command(parsed), '--apply', '--expect', plan.hash] : null, history_kept: plan.from }) : describePlan(plan, parsed));
      if (!plan.pages.length && plan.blocked.length) setCliExitVerdict(1);
      return;
    }
    if (parsed.expect !== plan.hash) throw opError('preview_changed', 'The pages changed since that preview.', `Look at a new one: ${shellQuote(command(parsed))}. Nothing was moved.`);
    const progress = createProgress(cliOptsToProgressOptions(getCliOptions()));
    progress.start('pages.move', plan.pages.length + plan.unfinished.length + plan.old_files.length);
    const outcomes = await mover.apply(plan, slug => progress.tick(1, slug)).finally(() => progress.finish());
    const moved = [...plan.unfinished, ...plan.pages].filter(page => outcomes.some(o => o.slug === page.slug && o.status.startsWith('moved')));
    // A page that was open goes back open; one that was private carries its own mark by now. A run that only removed old files has nothing to undo.
    const undo = moved.length ? ['gbrain', 'pages', 'move', ...moved.map(page => page.slug), '--from', plan.to, '--to', plan.from, ...(moved.some(page => !page.private) ? ['--open'] : [])] : null;
    if (json) console.log(JSON.stringify({ status: outcomes.every(o => o.status === 'moved') ? 'moved' : 'partial', from: plan.from, to: plan.to, pages: outcomes, blocked: plan.blocked, history_kept: plan.from, undo }));
    else {
      console.log([...outcomes.map(o => `${o.slug}: ${OUTCOME[o.status](o, plan)}`), ...plan.blocked.map(b => `${b.slug}: not moved: ${b.why} ${b.fix}`), historyNote(plan.from),
        ...(undo ? [`To undo: ${shellQuote(undo)}`] : [])].join('\n'));
    }
    if (outcomes.some(o => o.status === 'failed' || o.status === 'moved_old_file_kept')) setCliExitVerdict(1);
    else if (outcomes.some(o => o.status === 'pending')) setCliExitVerdict(10);
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    const env = toAgentError(error, { transport: 'cli', command: 'pages move', render: cliRenderContext() });
    console.log(json ? JSON.stringify(env) : `Refused (${error.code}): ${error.message}\nFix: ${error.suggestion ?? USAGE}`);
    setCliExitVerdict(error.code === 'invalid_params' ? 2 : 1);
  }
}
