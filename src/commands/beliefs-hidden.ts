/**
 * `gbrain beliefs hidden` lists what a restore could not decide, by number and page and never by its words, so agents and scripts may read it.
 * `gbrain beliefs open` shows the owner at a terminal the same list with the words, asks once and opens the closed sources again
 * (core/belief/closed-sources.ts). Nothing else opens one.
 */
import type { BrainEngine } from '../core/engine.ts';
import { HIDDEN_MARKS, listUndecided, openClosedSources, readClosed, type ClosedSource, type Undecided } from '../core/belief/closed-sources.ts';
import { listTakeIds, readUndecidedText } from '../core/engine-sql/closed-sources.ts';
import { isOwnerAtTerminal, readLine } from '../core/interaction.ts';
import { opError } from '../core/ops/contract.ts';
import { shellQuote } from '../core/shell-quote.ts';

export interface OpenIo { interactive?: () => boolean; ask?: (prompt: string) => Promise<string | null>; print?: (text: string) => void }

/** Text of the brain on one line, without what would change the terminal. */
const plain = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]+/g, ' ');
const WHERE = (pages: readonly string[]) => pages.length ? ` on ${pages.join(', ')}` : '';
function describe(item: Undecided): string {
  if ((item.kind === 'fact' || item.kind === 'take') && item.other_name) {
    const it = item.kind === 'fact' ? `fact ${item.id}` : `take ${item.row ?? '?'}`, where = item.kind === 'fact' ? item.pages.join(', ') : item.slug;
    return item.gone ? `${it} is no longer on ${where}. If you did not delete it, its words may stand there or on another page now` : `${it} on ${where} says the same as something you purged, under another name. It may be that or someone else's, so GBrain did not hide it`;
  }
  if (item.kind === 'fact') return item.gone ? `fact ${item.id} is no longer there. If you did not delete it, its words may stand on another page now` : `fact ${item.id}${WHERE(item.pages)} may be the one you purged, or another one`;
  if (item.kind === 'take') return item.gone ? `take ${item.row ?? '?'} is no longer on ${item.slug}. If you did not delete it, its words may stand on another page now` : `take ${item.row ?? '?'} on ${item.slug} may be the one you purged, or another one`;
  if (item.kind === 'entry') return item.pages.length ? `${item.pages.join(', ')} ${item.pages.length === 1 ? 'has an entry' : 'have entries'} that ${item.pages.length === 1 ? 'names' : 'name'} a purged fact (${item.ids.join(', ')})` : `an entry that named a purged fact (${item.ids.join(', ')}) is no longer there. If you did not take it off, its words may stand on another page now`;
  if (item.kind === 'page') return item.gone ? `page ${item.slug} is no longer there. If you did not delete it, its words may stand on another page now` : `page ${item.slug} may be the one you purged: that purge may not have finished, or this is another page`;
  if (!item.backup) return 'GBrain cannot read what a restore noted here, so something you purged may be back. It cannot say what or where';
  return `the record of purges was damaged or incomplete when the backup of ${item.backup} was restored, so something you purged after it may be back. GBrain cannot say what or where`;
}
/** The command that deletes just this item. A take has only its place for a name, so the command also carries the page's revision. */
const commandOf = (item: Undecided, revision?: string): string[] | null => item.kind === 'fact' && !item.gone ? ['gbrain', 'forget', String(item.id), '--purge', '--dry-run', '--source', item.source_id]
  : item.kind === 'page' && !item.gone ? ['gbrain', 'delete', item.slug, '--source', item.source_id, '--purge', '--dry-run']
  : item.kind === 'take' && revision ? ['gbrain', 'takes', 'remove', item.slug, '--row', String(item.row), '--source-id', item.source_id, '--expected-revision', revision] : null;
/** The page a take is on now, or null when that take is not in its place. The page is read first, so a take put there since makes the revision an old one. */
async function pageOfTake(engine: BrainEngine, item: Undecided & { kind: 'take' }) {
  if (item.gone || item.row === null) return null;
  const seen = await engine.readPageSnapshot(item.slug, { sourceId: item.source_id, includeDeleted: true });
  return seen && (await listTakeIds(engine.executeRaw.bind(engine), item.source_id, item.slug, item.row)).includes(item.id) ? seen : null;
}

type Item = Undecided & { delete_argv?: string[] };
export interface HiddenReport { closed_sources: string[]; undecided: Item[] }
async function reportOf(engine: BrainEngine, closed: readonly ClosedSource[]): Promise<HiddenReport> {
  const undecided: Item[] = [];
  for (const item of await listUndecided(engine, closed)) {
    const argv = commandOf(item, item.kind === 'take' ? (await pageOfTake(engine, item))?.revision : undefined);
    undecided.push({ ...item, ...(argv ? { delete_argv: argv } : {}) });
  }
  return { closed_sources: closed.map(c => c.source_id), undecided };
}
export const hiddenReport = async (engine: BrainEngine, source?: string): Promise<HiddenReport> => reportOf(engine, await readClosed(engine, source));

function render(report: HiddenReport, words: ReadonlyMap<Item, string> = new Map()): string {
  const { closed_sources: closed, undecided } = report;
  if (!closed.length) return 'No source is closed after a restore.';
  return [`Source ${closed.join(', ')} ${closed.length === 1 ? 'is' : 'are'} closed after a restore: no other connection can read or change ${closed.length === 1 ? 'it' : 'them'}, agents connected through MCP included. GBrain could not decide about ${undecided.length === 1 ? 'this' : `these ${undecided.length}`}:`,
    ...undecided.map(item => `  - ${item.source_id}: ${describe(item)}.${words.has(item) ? `\n      ${words.get(item)}` : ''}${item.delete_argv ? `\n      To delete it: ${item.delete_argv.map(shellQuote).join(' ')}${item.kind === 'take' ? '' : ', then the command it prints'}` : ''}`)].join('\n');
}

/** Lists what is undecided. It takes no decision, wherever it runs. */
export async function hiddenCli(engine: BrainEngine, source?: string): Promise<{ value: HiddenReport; text: string }> {
  const closed = await readClosed(engine, source), value = await reportOf(engine, closed);
  return { value, text: `${render(value)}${closed.some(c => c.text === null) ? `\n${HIDDEN_MARKS}` : ''}${value.closed_sources.length ? `\nDelete what should go; that alone opens nothing. Only the owner opens ${value.closed_sources.length === 1 ? 'the source' : 'the sources'}, with gbrain beliefs open at a terminal on this machine.` : ''}` };
}

/** Opens a closed source, or every one, once its owner has seen what is undecided and said so at a terminal. */
export async function openCli(engine: BrainEngine, source?: string, io: OpenIo = {}): Promise<{ opened: string[]; text: string }> {
  if (!(io.interactive ?? isOwnerAtTerminal)()) throw opError('permission_denied', 'Only the owner of this brain can open a source that is closed after a restore, at a terminal on this machine.', 'Ask the user to run gbrain beliefs open in a terminal. gbrain beliefs hidden lists what is undecided.');
  const closed = await readClosed(engine, source);
  if (!closed.length) return { opened: [], text: source ? `Source ${source} is not closed after a restore.` : 'No source is closed after a restore.' };
  if (closed.some(c => c.text === null)) throw opError('permission_denied', `Source ${closed.map(c => c.source_id).join(', ')} is closed after a restore, and GBrain cannot show why, so nothing was opened.`, HIDDEN_MARKS);
  const report = await reportOf(engine, closed), words = new Map<Item, string>(), ids = report.closed_sources.join(', '), left = report.undecided.length;
  for (const item of report.undecided) {
    if (item.kind === 'page' && !item.gone) words.set(item, `Title: ${plain((await engine.readPageSnapshot(item.slug, { sourceId: item.source_id, includeDeleted: true }))?.page.title ?? '')}\n      To read it: ${['gbrain', 'get', item.slug, '--source', item.source_id].map(shellQuote).join(' ')}`);
    if ((item.kind === 'fact' || item.kind === 'take') && !item.gone) words.set(item, plain(await readUndecidedText(engine.executeRaw.bind(engine), item) ?? ''));
  }
  (io.print ?? (text => console.log(text)))(render(report, words));
  const answer = await (io.ask ?? ((prompt: string) => readLine({ prompt, output: process.stderr }).then(r => r.kind === 'line' ? r.text : null)))(
    `\nIf something should go, delete it first and run this again. If you open now, other connections can read ${left === 1 ? 'it' : `these ${left}`} wherever a page still says it; a hidden fact or take stays out of search and recall.\nType "open" to open ${ids}, or anything else to leave ${closed.length === 1 ? 'it' : 'them'} closed: `);
  if (answer?.trim().toLowerCase() !== 'open') return { opened: [], text: `Nothing changed. ${ids} ${closed.length === 1 ? 'stays' : 'stay'} closed.` };
  if (!await openClosedSources(engine, closed)) return { opened: [], text: `Nothing changed: a restore added something just now. Run gbrain beliefs open again to see it.` };
  return { opened: report.closed_sources, text: `Source ${ids} ${closed.length === 1 ? 'is' : 'are'} open again.` };
}
