import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { opError } from '../ops/contract.ts';
import { sanitizeText } from '../batch-rows.ts';
import { codeEndAt, protectedRegions, scanMarkdownCode } from '../fence-scan.ts';
import { unparsedFenceRefusal } from '../fence-repair/refusal.ts';
import { PROTECTED_PAIRS } from '../remote-body.ts';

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

/** The text remote reads hide that no fence merge restores: facts examples quoted in code, and the tail an unpaired marker hides. */
function hiddenText(body: string): Array<{ text: string; quoted: boolean; tail: boolean }> {
  const { regions, truncatedAt } = protectedRegions(body, PROTECTED_PAIRS);
  const hidden = regions.filter(region => region.pair === 0 && !region.read)
    .map(region => ({ text: body.slice(region.start, region.end), quoted: true, tail: false }));
  return truncatedAt === -1 ? hidden
    : [...hidden, { text: body.slice(truncatedAt), quoted: codeEndAt(scanMarkdownCode(body), truncatedAt) !== -1, tail: true }];
}

/** Whether a remote read of `body` hides text a replacement could not know it drops. */
export function hidesText(body: string): boolean {
  return hiddenText(body).length > 0;
}

/**
 * #13053: what a remote replacement of one page section stores. Every piece of text the read hid is still there, in
 * order, each with its own copy, still quoted or still live as it was; otherwise the write is refused. A live takes
 * fence the replacement omits is put back (preserveProtectedTakes), and live facts rows are merged by the import.
 */
export function preserveHiddenText(incoming: string, stored: string, page: { slug: string; source_id: string }): string {
  const sent = sanitizeText(incoming);
  const kept = preserveProtectedTakes(sent, stored);
  if (fence(kept)?.read !== fence(stored)?.read) {
    throw opError('permission_denied', 'This write would turn a live takes fence into a code example, or an example into a live fence.',
      'Keep the code fences around the takes fence as they are, and change takes with takes_add, takes_update, takes_supersede, or takes_resolve.');
  }
  const pieces = hiddenText(kept);
  for (const want of hiddenText(stored)) {
    let have = pieces.shift();
    while (have && !(have.quoted === want.quoted && (want.tail ? have.tail && have.text.startsWith(want.text) : have.text === want.text))) have = pieces.shift();
    if (have) continue;
    if (!want.quoted) throw unparsedFenceRefusal({ compiled_truth: stored }, 'facts', page.slug, page.source_id);
    throw opError('invalid_params', 'This page quotes a facts fence marker inside markdown code, and this write would drop text that remote reads hide.',
      'Use edit_page to change the text above the quoted marker, or ask the user to replace the page locally on the brain host (gbrain put).',
      { why: 'Remote reads hide a facts example quoted in code and everything after an unpaired marker, so the content you read was not the whole page.' });
  }
  return kept === sent ? incoming : kept;
}
