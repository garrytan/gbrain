/**
 * The section of a connector's page that holds what somebody wrote on it (own-text.ts writes it), for every reader that takes
 * the page's text as the provider's: it is nobody's message. Engine-free.
 */
export const OWN_TEXT_HEADING = '## Notes added to this page';
/** Provider text can't hold these as they are: `neutralizeOutsideText` changes gbrain's marks. */
export const OWN_TEXT_BEGIN = '<!--- gbrain:own-text:begin -->';
export const OWN_TEXT_END = '<!--- gbrain:own-text:end -->';
/** A section's begin mark, with its heading, or an end mark, each on a line of its own. */
const MARK_RE = new RegExp(`(?:^${OWN_TEXT_HEADING}[ \\t\\r]*\\n\\s*)?^${OWN_TEXT_BEGIN}[ \\t]*$|^${OWN_TEXT_END}[ \\t]*$`, 'gm');
/** The heading at the end of a row before the one its section begins in. */
const HEADING_LAST_RE = new RegExp(`^${OWN_TEXT_HEADING}\\s*$(?![\\s\\S])`, 'm');

/** Notes without lines that are marks, by the same rule for a line as MARK_RE, so that they can't end their own section. */
const MARK_LINE_RE = new RegExp(`^[ \\t]*(?:${OWN_TEXT_BEGIN}|${OWN_TEXT_END})[ \\t]*$`, 'gm');
export const withoutMarkLines = (notes: string): string => notes.replace(MARK_LINE_RE, '').trim();

/** One section, from the row and offset its begin mark (or heading) starts at to where its end mark stops. */
export interface OwnTextSpan { from: number; start: number; notes: number; to: number; end: number; endMark: number }

/**
 * The sections in `rows`, the rows of a page that name a mark. A section runs from an end mark back to the nearest begin
 * mark, so mail between two sections, or after a begin mark that somebody quoted, is never taken for notes.
 */
export function ownTextSpans(rows: ReadonlyArray<{ index: number; text: string }>): OwnTextSpan[] {
  const spans: OwnTextSpan[] = [];
  let open: { from: number; start: number; notes: number } | null = null;
  for (const { index, text } of rows) for (const mark of text.matchAll(MARK_RE)) {
    const stop = mark.index + mark[0].length;
    if (!mark[0].startsWith(OWN_TEXT_END)) open = { from: index, start: mark.index, notes: stop };
    else if (open) { spans.push({ ...open, to: index, end: stop, endMark: mark.index }); open = null; }
  }
  return spans;
}

/** Row `index`'s text without its part of the sections. */
export function rowWithoutOwnText(spans: readonly OwnTextSpan[], index: number, text: string): string {
  let out = '', at = 0;
  for (const span of spans) if (span.from <= index && index <= span.to) {
    out += text.slice(at, span.from === index ? Math.max(at, span.start) : at);
    at = span.to === index ? span.end : text.length;
  }
  out += text.slice(at);
  return spans.some(span => span.from > index) ? out.replace(HEADING_LAST_RE, '') : out;
}

/** A page's text without the sections, and the notes in them. */
export function splitOwnText(body: string): { rest: string; notes: string } {
  const spans = ownTextSpans([{ index: 0, text: body }]);
  return { rest: rowWithoutOwnText(spans, 0, body), notes: spans.map(span => body.slice(span.notes, span.endMark).trim()).filter(Boolean).join('\n\n') };
}

/** A page's text without the sections, for a reader that wants only the provider's. */
export const withoutOwnText = (body: string): string => splitOwnText(body).rest.trimEnd();

/** Whether a page's text is mail, a chat or a connector's meeting, message by message, so that notes on it would read as the last speaker's words. */
export const isMailPage = (page: { type?: string | null; frontmatter?: Record<string, unknown> | null }): boolean =>
  ['email', 'slack', 'imessage'].includes(page.type ?? '') || ['thread_id', 'meeting_id'].some(id => typeof page.frontmatter?.[id] === 'string');
