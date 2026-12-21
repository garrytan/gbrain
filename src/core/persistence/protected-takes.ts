import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, hasRepeatedFactsFenceMarker, parseAllFactsFencesFor } from '../facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { opError } from '../ops/contract.ts';
import { codeEndAt, markdownFenceTrusted, protectedRegions, scanMarkdownCode } from '../fence-scan.ts';
import { sanitizeText } from '../batch-rows.ts';

const TAKES_PAIR = [{ begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END }] as const;
const PROTECTED_PAIRS = [
  { begin: FACTS_FENCE_BEGIN, end: FACTS_FENCE_END },
  { begin: TAKES_FENCE_BEGIN, end: TAKES_FENCE_END },
] as const;

export interface PreserveProtectedOptions {
  /** Allow append_page to preserve a quoted-facts truncated tail while appending marker-free text. */
  allowAppend?: boolean;
  /** Local trusted reconcile: preserve DB takes only, letting local operators edit or remove quoted facts markers. */
  takesOnly?: boolean;
  /** Page slug, passed to parseAllFactsFencesFor so holding-page entity columns validate identically to mergeHiddenFactRows. */
  slug?: string;
}

function lineStartAt(text: string, pos: number): number {
  let i = pos - 1;
  while (i >= 0 && text[i] !== '\n' && text[i] !== '\r') i--;
  return i + 1;
}

function hasAnyProtectedMarker(text: string): boolean {
  return text.includes(FACTS_FENCE_BEGIN)
    || text.includes(FACTS_FENCE_END)
    || text.includes(TAKES_FENCE_BEGIN)
    || text.includes(TAKES_FENCE_END);
}

function takesMustBeRepairedError() {
  return opError('invalid_params', 'The takes fence must be repaired before replacing this page.',
    'The stored page has an unclosed or repeated takes fence, so a full replacement could lose takes. Ask the user to repair the fence (one begin and one end marker) in the page, then replace it again.');
}

function factsMustBeRepairedError() {
  return opError('invalid_params', 'The facts fence must be repaired before replacing this page.',
    'The stored page has an unclosed or malformed facts fence whose tail remote reads hide, so replacing the page remotely could drop hidden text. Ask the user to repair the fence locally on the brain host, then replace it again.');
}

function takesMutationDeniedError() {
  return opError('permission_denied', 'Use the scoped takes operations to mutate a takes fence.',
    'Send the page without its takes fence (it is preserved automatically), and change takes with takes_add, takes_update, takes_supersede, or takes_resolve.');
}

function quotedTakesProtectedError() {
  return opError('invalid_params', 'This page quotes a takes fence inside markdown code, so a remote replacement cannot preserve it.',
    'Ask the user to replace this page with a local write (gbrain put on the brain host), or send the page with only the prose you mean to change through a scoped edit.',
    { why: 'Remote reads hide the quoted fence; re-appending it at the end of the page would move it out of the code block and turn the example into a live takes fence.' });
}

function quotedFactsProtectedError() {
  return opError('invalid_params', 'This page quotes a facts fence marker inside markdown code, so a remote replacement cannot preserve the hidden content.',
    'Use edit_page to change text above the quoted marker, or ask the user to edit or replace this page locally on the brain host.',
    { why: 'Remote reads hide quoted facts fence blocks and everything after an unpaired quoted facts begin marker; writing that truncated view back would delete the hidden prose, facts, or takes.' });
}

/** The takes fence remote reads hide in `body`; read=false when readers see it as code. */
function takesFenceOf(body: string, isIncoming = false): { text: string; start: number; read: boolean } | null {
  const { regions, truncatedAt } = protectedRegions(body, TAKES_PAIR);
  if (regions.length === 0 && truncatedAt === -1) return null;
  if (truncatedAt !== -1 || regions.length > 1) {
    throw isIncoming ? takesMutationDeniedError() : takesMustBeRepairedError();
  }
  const region = regions[0]!;
  return { text: body.slice(region.start, region.end), start: region.start, read: region.read };
}

function preserveTakesOnly(incoming: string, stored: string): string {
  const before = takesFenceOf(stored);
  const after = takesFenceOf(incoming, true);
  if (after !== null && after.text !== before?.text) throw takesMutationDeniedError();
  if (before === null || after !== null) return incoming;
  if (!before.read) throw quotedTakesProtectedError();
  return `${incoming.trimEnd()}\n\n${before.text}`;
}

/**
 * Remote full-page reads omit takes, paired quoted facts blocks, and any tail after an
 * unpaired or cross-pair-interrupted facts/takes begin marker (sanitizeRemoteBody under
 * combined PROTECTED_PAIRS). A remote write-back must preserve everything hidden or refuse.
 */
export function preserveProtectedTakes(incoming: string, stored: string, opts?: PreserveProtectedOptions): string {
  if (opts?.takesOnly) return preserveTakesOnly(incoming, stored);

  const cleanStored = sanitizeText(stored);
  const cleanIncoming = sanitizeText(incoming);
  const before = protectedRegions(cleanStored, PROTECTED_PAIRS);
  const after = protectedRegions(cleanIncoming, PROTECTED_PAIRS);

  // 1. Stored truncated tail (anything sanitizeRemoteBody cut to EOF under combined PROTECTED_PAIRS).
  let storedTailPreserved = false;
  let preservedTailQuoted = false;
  let incomingCode: ReturnType<typeof scanMarkdownCode> | null = null;
  if (before.truncatedAt !== -1) {
    const tailIsTakes = cleanStored.startsWith(TAKES_FENCE_BEGIN, before.truncatedAt);
    const storedTail = cleanStored.slice(before.truncatedAt);
    const storedTailQuoted = codeEndAt(scanMarkdownCode(cleanStored), before.truncatedAt) !== -1;
    const tailBuriesTakes = storedTail.includes(TAKES_FENCE_BEGIN) || storedTail.includes(TAKES_FENCE_END);
    const openTakesAtTail = tailIsTakes || protectedRegions(storedTail, TAKES_PAIR).truncatedAt !== -1;

    incomingCode = after.truncatedAt !== -1 ? scanMarkdownCode(cleanIncoming) : null;
    const incomingTailQuoted = after.truncatedAt !== -1
      && codeEndAt(incomingCode!, after.truncatedAt) !== -1;
    const exactTail = (!tailIsTakes || storedTailQuoted)
      && after.truncatedAt !== -1
      && incomingTailQuoted === storedTailQuoted
      && cleanIncoming.slice(after.truncatedAt) === storedTail;
    const appendedTail = !exactTail && opts?.allowAppend === true && !openTakesAtTail
      && after.truncatedAt !== -1
      && incomingTailQuoted === storedTailQuoted
      && cleanIncoming.slice(after.truncatedAt).startsWith(storedTail)
      && !hasAnyProtectedMarker(cleanIncoming.slice(after.truncatedAt + storedTail.length));

    if (exactTail || appendedTail) {
      storedTailPreserved = true;
      preservedTailQuoted = incomingTailQuoted;
    } else if (!tailIsTakes && !storedTailQuoted && !tailBuriesTakes
      && hasRepeatedFactsFenceMarker(cleanStored) && parseAllFactsFencesFor(cleanStored, opts?.slug ? { slug: opts.slug } : undefined).warnings.length > 0) {
      // Legacy multi-fence page with an unclosed live Fence #2 (no buried takes) that
      // parseAllFactsFencesFor flags with warnings: delegate to mergeHiddenFactRows so
      // callers keep typed target_fence_malformed (#11003).
    } else if (tailIsTakes) {
      throw takesMustBeRepairedError();
    } else if (storedTailQuoted) {
      throw quotedFactsProtectedError();
    } else {
      throw factsMustBeRepairedError();
    }
  }

  // 2. Paired quoted facts blocks (pair 0, read === false): remote reads hide them completely,
  //    so incoming must preserve every stored quoted facts block verbatim and still quoted.
  const storedQuotedFacts = before.regions
    .filter(r => r.pair === 0 && !r.read)
    .map(r => cleanStored.slice(r.start, r.end));
  if (storedQuotedFacts.length > 0) {
    const incomingQuotedFacts = after.regions
      .filter(r => r.pair === 0 && !r.read)
      .map(r => cleanIncoming.slice(r.start, r.end));
    const kept = storedQuotedFacts.length === incomingQuotedFacts.length
      && storedQuotedFacts.every((block, i) => block === incomingQuotedFacts[i]);
    if (!kept) throw quotedFactsProtectedError();
  }

  // 3. Block cross-pair takes smuggling inside an incoming truncated tail (e.g., a quoted facts
  //    begin marker followed by a live takes fence on a page that did not already hold that tail).
  if (!storedTailPreserved && after.truncatedAt !== -1) {
    const incomingTail = cleanIncoming.slice(after.truncatedAt);
    if (incomingTail.includes(TAKES_FENCE_BEGIN) || incomingTail.includes(TAKES_FENCE_END)) {
      throw takesMutationDeniedError();
    }
  }

  // 4. Preserve takes before any preserved stored tail using full-document code context from
  //    `before` / `after` so slicing at truncatedAt never flips read state in either direction.
  const beforeTakesRegions = before.regions.filter(r => r.pair === 1);
  if (beforeTakesRegions.length > 1) throw takesMustBeRepairedError();
  const afterTakesRegions = after.regions.filter(r => r.pair === 1);
  if (afterTakesRegions.length > 1) throw takesMutationDeniedError();

  const beforeTakes = beforeTakesRegions[0]
    ? { text: cleanStored.slice(beforeTakesRegions[0].start, beforeTakesRegions[0].end), start: beforeTakesRegions[0].start, read: beforeTakesRegions[0].read }
    : null;
  const afterTakes = afterTakesRegions[0]
    ? { text: cleanIncoming.slice(afterTakesRegions[0].start, afterTakesRegions[0].end), start: afterTakesRegions[0].start, read: afterTakesRegions[0].read }
    : null;

  if (afterTakes !== null && afterTakes.text !== beforeTakes?.text) {
    throw takesMutationDeniedError();
  }
  if (beforeTakes === null) return incoming;
  if (afterTakes !== null) {
    if (!beforeTakes.read) {
      if (afterTakes.read) throw takesMutationDeniedError();
      return incoming;
    }
    const fullCode = incomingCode ?? scanMarkdownCode(cleanIncoming);
    const fenceTrusted = markdownFenceTrusted(cleanIncoming) || (!storedTailPreserved && !markdownFenceTrusted(cleanStored));
    const hiddenInFull = !afterTakes.read
      || !fenceTrusted
      || (fullCode.unclosedAt !== -1 && afterTakes.start >= fullCode.unclosedAt);
    if (hiddenInFull) throw takesMutationDeniedError();
    return incoming;
  }
  if (!beforeTakes.read) throw quotedTakesProtectedError();

  if (storedTailPreserved) {
    const code = incomingCode ?? scanMarkdownCode(cleanIncoming);
    const failTail = () => (preservedTailQuoted ? quotedFactsProtectedError() : factsMustBeRepairedError());
    if (!markdownFenceTrusted(cleanIncoming)) throw failTail();
    let insertAt = after.truncatedAt;
    if (preservedTailQuoted) {
      const enclosingFence = code.fenced.find(([s, e]) => after.truncatedAt >= s && after.truncatedAt < e);
      insertAt = enclosingFence ? enclosingFence[0] : lineStartAt(cleanIncoming, after.truncatedAt);
    }
    const strictlyInsideFence = code.fenced.some(([s, e]) => insertAt > s && insertAt < e);
    if (strictlyInsideFence || (code.unclosedAt !== -1 && insertAt >= code.unclosedAt)) {
      throw failTail();
    }
    const beforePart = cleanIncoming.slice(0, insertAt).trimEnd();
    const afterPart = cleanIncoming.slice(insertAt);
    const out = beforePart ? `${beforePart}\n\n${beforeTakes.text}\n\n${afterPart}` : `${beforeTakes.text}\n\n${afterPart}`;
    const takesPos = beforePart ? beforePart.length + 2 : 0;
    const outCode = scanMarkdownCode(out);
    if (!markdownFenceTrusted(out) || codeEndAt(outCode, takesPos) !== -1 || (outCode.unclosedAt !== -1 && takesPos >= outCode.unclosedAt)) {
      throw failTail();
    }
    return out;
  }
  return `${incoming.trimEnd()}\n\n${beforeTakes.text}`;
}
