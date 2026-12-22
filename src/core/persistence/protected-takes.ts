import type { BrainEngine } from '../engine.ts';
import type { StoredRegion } from '../page-body/segmenter.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { opError } from '../ops/contract.ts';
import { sanitizeText } from '../batch-rows.ts';
import { codeEndAt, protectedRegions, scanMarkdownCode } from '../fence-scan.ts';
import { unparsedFenceRefusal } from '../fence-repair/refusal.ts';
import { PROTECTED_PAIRS, renderFactsRegion } from '../remote-body.ts';
import { parseFactsFenceFor, renderFactsTable } from '../facts-fence.ts';
import { loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { bodyBlocks } from '../page-body/segment-blocks.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { storedAuthorityView } from './large-page-guard.ts';
import type { Page } from '../types.ts';
import type { WriteRequest } from './model.ts';

const TAKES_PAIR=[{begin:TAKES_FENCE_BEGIN,end:TAKES_FENCE_END}];

/** The takes fence remote reads hide in this body (the region stripTakesFence removes); read=false when readers see it as code. */
function fence(body:string):{text:string,read:boolean}|null {
  const {regions,truncatedAt}=protectedRegions(body,TAKES_PAIR);
  if(regions.length===0 && truncatedAt===-1) return null;
  if(truncatedAt!==-1 || regions.length>1) {
    throw opError('invalid_params','The takes fence must be repaired before replacing this page.',
      'The stored page has an unclosed or repeated takes fence, so a full replacement could lose takes. Ask the user to repair the fence (one begin and one end marker) in the page, then replace it again.');
  }
  const region=regions[0]!;
  return {text:body.slice(region.start,region.end),read:region.read};
}
/** Remote full-page reads omit takes; a round trip must preserve their canonical fence. */
export function preserveProtectedTakes(incoming:string,stored:string):string {
  const before=fence(stored),after=fence(incoming);
  if(after!==null && after.text!==before?.text) throw opError('permission_denied','Use the scoped takes operations to mutate a takes fence.',
    'Send the page without its takes fence (it is preserved automatically), and change takes with takes_add, takes_update, takes_supersede, or takes_resolve.');
  if(before===null || after!==null) return incoming;
  // A fence quoted in markdown code was hidden from the remote reader, but
  // re-appending it at EOF would move it out of the code and make it live.
  if(!before.read) throw opError('invalid_params','This page quotes a takes fence inside markdown code, so a remote replacement cannot preserve it.',
    'Ask the user to replace this page with a local write (gbrain put on the brain host), or send the page with only the prose you mean to change through a scoped edit.',
    { why: 'Remote reads hide the quoted fence; re-appending it at the end of the page would move it out of the code block and turn the example into a live takes fence.' });
  return `${incoming.trimEnd()}\n\n${before.text}`;
}

const MARKERS = new RegExp(PROTECTED_PAIRS.flatMap(pair => [pair.begin, pair.end]).join('|'), 'g');

/** What a writer's own whole-page read shows: the page as stored (`whole`), its facts as stored (`owner`), or the world rows, less the `held` ones and, unless `withdrawn`, the struck-out forgotten ones. */
interface ReadView { whole: boolean; owner: boolean; withdrawn: boolean; held?: ReadonlySet<number> }

/** Whether that read shows everything a facts region holds: all its rows, and no line that is not a row. */
function showsFacts(region: string, view: ReadView): boolean {
  if (view.owner) return true;
  const { facts, warnings, rewriteWarnings } = parseFactsFenceFor(region, { reader: true });
  return warnings.length === 0 && !rewriteWarnings?.length && renderFactsRegion(region, view.withdrawn, view.held) === renderFactsTable(facts);
}

/**
 * The text a writer's read hides that no fence merge restores: facts examples quoted in code that it does not show whole
 * (every one, without a `view`), and the tail an unpaired marker hides. `marks` says of every marker in it, in order,
 * whether readers skip it as quoted (q) or read it (r).
 */
function hiddenText(body: string, view?: ReadView): Array<{ text: string; marks: string; tail: boolean }> {
  if (view?.whole) return [];
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  const code = scanMarkdownCode(body);
  const piece = (start: number, end: number, tail: boolean) => {
    const text = body.slice(start, end);
    return { text, marks: Array.from(text.matchAll(MARKERS), mark => (codeEndAt(code, start + mark.index) === -1 ? 'r' : 'q')).join(''), tail };
  };
  const hidden = regions.filter(region => region.pair === 0 && !region.read && !(view && showsFacts(body.slice(region.start, region.end), view))).map(region => piece(region.start, region.end, false));
  return truncatedAt === -1 ? hidden : [...hidden, piece(truncatedAt, body.length, true)];
}

type WriterRow = Pick<WriteRequest, 'operation' | 'slug' | 'source_id' | 'authority' | 'intent'>;
type StoredPage = Pick<Page, 'id' | 'slug' | 'source_id' | 'body_storage' | 'deleted_at'>;

/** The view `row`'s writer reads of the page these `texts` come from. */
async function writerReadView(engine: BrainEngine, row: WriterRow, page: StoredPage, texts: string[]): Promise<ReadView> {
  const segmented = isSegmentedPage(page);
  const { readsHeld, owner, segmentedFull } = await storedAuthorityView(engine, row.authority, row.intent?.keep_hidden_rows === true, segmented);
  const held = readsHeld ? undefined : (await loadFenceChunkOverlay(engine, { sourceId: page.source_id, slug: page.slug, compiled_truth: texts.join('\n\n') }, { hideHeld: true }))?.held;
  return { whole: segmentedFull, owner: owner !== undefined && !segmented, withdrawn: !segmented, held };
}

/**
 * Whether a whole-page read by `row`'s writer hides text of a stored page that a streamed replacement drops: `inline`
 * holds an inline page's sections; a segmented page is read here, only the runs with a facts region (`tail`: an unpaired
 * marker hides its end).
 */
export async function hidesText(engine: BrainEngine, row: WriterRow, page: StoredPage, inline: string[] | null, tail: boolean): Promise<boolean> {
  const texts = inline ?? [];
  let cut = false;
  if (!inline) {
    const facts = (await engine.readManifest(Number(page.id))).filter(entry => entry.factsSlots.length > 0);
    const seqs = new Set(facts.map(entry => entry.seq));
    cut = facts.some(isSplit);
    if (seqs.size && !tail && !cut) for await (const block of bodyBlocks(engine, page, { want: run => run.seqs.some(seq => seqs.has(seq)) })) if (block.region) texts.push(block.text);
  }
  if (!tail && !cut && !texts.some(text => hiddenText(text).length > 0)) return false;
  const view = await writerReadView(engine, row, page, texts);
  return !view.whole && (tail || cut || texts.some(text => hiddenText(text, view).length > 0));
}

/** #13053: a new page over a soft-deleted one would replace text only restore_page can bring back. */
function deletedPageRefusal(slug: string) {
  return opError('invalid_params', `A deleted page named ${slug} can still be restored, and it holds text that remote reads hide. Writing here would lose that text for good. Restore it with restore_page and then edit it, save under another name, or wait until the deleted page is purged (72 hours after the delete by default). If you cannot restore pages, ask the owner to do it.`,
    'Restore the page with restore_page and edit it, or write to another slug.');
}

/**
 * #13053: what a remote replacement of one page section stores. Every piece of text the read hid is still there, in
 * order, each with its own copy, still quoted or still live as it was; otherwise the write is refused. A live takes
 * fence the replacement omits is put back (preserveProtectedTakes), and live facts rows are merged by the import.
 */
function preserveHiddenText(incoming: string, stored: string, page: { slug: string; source_id: string; deleted_at?: unknown }, view: ReadView | undefined): string {
  const sent = sanitizeText(incoming);
  const kept = preserveProtectedTakes(sent, stored);
  if (fence(kept)?.read !== fence(stored)?.read) {
    throw opError('permission_denied', 'This write would turn a live takes fence into a code example, or an example into a live fence.',
      'Keep the code fences around the takes fence as they are, and change takes with takes_add, takes_update, takes_supersede, or takes_resolve.');
  }
  const pieces = hiddenText(kept, view);
  for (const want of hiddenText(stored, view)) {
    let have = pieces.shift();
    while (have && !(want.tail ? have.tail && have.text.startsWith(want.text) && have.marks.startsWith(want.marks) : have.text === want.text && have.marks === want.marks)) have = pieces.shift();
    if (have) continue;
    if (page.deleted_at != null) throw deletedPageRefusal(page.slug);
    if (want.marks.startsWith('r')) throw unparsedFenceRefusal({ compiled_truth: stored }, 'facts', page.slug, page.source_id);
    throw opError('invalid_params', 'This page quotes a facts fence marker inside markdown code, and this write would drop text that remote reads hide. Use edit_page with edits to change the text you can read.',
      'Use edit_page with edits, or ask the user to replace the page locally on the brain host (gbrain put).',
      { why: 'Remote reads hide a facts example quoted in code and everything after an unpaired marker, so the content you read was not the whole page.' });
  }
  return kept === sent ? incoming : kept;
}

/** Whether a segment cut splits a facts fence here: remote windows leave out every piece of it. */
const isSplit = (entry: { factsSlots: unknown[] }): boolean => (entry.factsSlots as StoredRegion[]).some(slot => slot.open_start !== undefined);

/** #13053: no such read holds the whole of a page with a split facts fence, so text a caller sends to replace it cannot keep that fence. */
function splitFactsRefusal(page: StoredPage) {
  if (page.deleted_at != null) return deletedPageRefusal(page.slug);
  return opError('invalid_params', `The facts table of ${page.slug} is too large for one read window, so remote reads leave it out and sending the whole page back would delete it. Use edit_page to change the text around it, or append_page to add text.`,
    'Use edit_page or append_page, or ask the user to replace the page locally on the brain host (gbrain put).');
}

/**
 * #13053: how a remote write keeps what its writer's read of the page (stored sections `texts`) hid. Only these
 * operations store text the caller sent; every other write (`composed`, or another operation) builds the page from the
 * stored text, so only its takes fence is checked, as before.
 */
export async function hiddenTextRule(engine: BrainEngine, row: WriterRow,
  page: StoredPage | null | undefined, texts: string[], composed: boolean): Promise<(next: string, stored: string) => string> {
  if (composed || !['put_page', 'capture', 'edit_page', 'revert_version'].includes(row.operation)) return preserveProtectedTakes;
  const split = page && row.operation !== 'edit_page' && isSegmentedPage(page) && (await engine.readManifest(Number(page.id))).some(isSplit);
  const view = page && (split || texts.some(text => hiddenText(text).length > 0)) ? await writerReadView(engine, row, page, texts) : undefined;
  if (page && split && !view!.whole) throw splitFactsRefusal(page);
  return (next, stored) => preserveHiddenText(next, stored, page ?? row, view);
}
