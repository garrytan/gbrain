/**
 * The section of a Google page that holds what somebody wrote on it (own-text.ts writes it), for every reader that takes
 * the page's text as the provider's: it is nobody's message. Engine-free.
 */
export const OWN_TEXT_HEADING = '## Notes added to this page';
/** Provider text can't hold these as they are: `neutralizeOutsideText` changes gbrain's marks. */
export const OWN_TEXT_BEGIN = '<!--- gbrain:own-text:begin -->';
export const OWN_TEXT_END = '<!--- gbrain:own-text:end -->';
export const OWN_TEXT_RE = new RegExp(`(?:^${OWN_TEXT_HEADING}[ \\t]*\\n\\s*)?^${OWN_TEXT_BEGIN}[ \\t]*$\\n?([\\s\\S]*)^${OWN_TEXT_END}[ \\t]*$`, 'm');
/** The section from its start to the end of the text, from the start of the text to its end, and a heading cut off from it: a page in several rows. */
const OPENS_RE = new RegExp(`(?:^${OWN_TEXT_HEADING}[ \\t]*\\n\\s*)?^${OWN_TEXT_BEGIN}[ \\t]*$[\\s\\S]*`, 'm');
const CLOSES_RE = new RegExp(`[\\s\\S]*^${OWN_TEXT_END}[ \\t]*$`, 'm');
const HEADING_LAST_RE = new RegExp(`^${OWN_TEXT_HEADING}\\s*$(?![\\s\\S])`, 'm');

/** A page's text without the section, for a reader that wants only the provider's. */
export const withoutOwnText = (body: string): string => body.replace(OWN_TEXT_RE, '').trimEnd();

/** Whether a page's text is mail, message by message, so that notes on it would read as the last sender's words. */
export const isMailPage = (page: { type?: string | null; frontmatter?: Record<string, unknown> | null }): boolean =>
  page.type === 'email' || typeof page.frontmatter?.thread_id === 'string';

/** A row that holds one of the section's marks, by its place on the page. */
export interface OwnTextMarks { first: number; last: number }

/** The rows the section starts and ends in, of the `rows` that name a mark; null when the page has no whole section. */
export function ownTextMarks(rows: ReadonlyArray<{ index: number; text: string }>): OwnTextMarks | null {
  const first = rows.find(row => OPENS_RE.test(row.text));
  const last = rows.findLast(row => CLOSES_RE.test(row.text));
  return !first || !last || last.index < first.index || (last === first && !OWN_TEXT_RE.test(first.text)) ? null : { first: first.index, last: last.index };
}

/** Row `index`'s text without its part of the section. */
export function rowWithoutOwnText(marks: OwnTextMarks | null, index: number, text: string): string {
  if (!marks || index > marks.last) return text;
  if (index < marks.first) return text.replace(HEADING_LAST_RE, '');
  if (index === marks.first) return text.replace(marks.first === marks.last ? OWN_TEXT_RE : OPENS_RE, '');
  return index === marks.last ? text.replace(CLOSES_RE, '') : '';
}
