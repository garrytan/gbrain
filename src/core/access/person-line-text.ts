/** The person line's marker, its length rule and how a CLI route prints it; apart from person-line.ts so a slim client loads no engine code. */
import { opError } from '../ops/contract.ts';

export const PERSON_LINE_MARKER = '[gbrain person]';
export const ABOUT_MAX_CHARS = 200;

/** The owner's line, trimmed to one line; refuses an empty or over-long one. */
export function assertAbout(raw: unknown): string {
  const about = typeof raw === 'string' ? raw.replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim() : '';
  const length = [...about].length;
  if (length >= 1 && length <= ABOUT_MAX_CHARS) return about;
  throw opError('access_member_invalid', length ? `The line is ${length} characters; at most ${ABOUT_MAX_CHARS} fit.` : 'The line is empty.',
    `Say in one or two short sentences who this is to you, at most ${ABOUT_MAX_CHARS} characters, or pass none to clear it.`,
    { reason: 'invalid_about', why: 'The line rides on every read made for that person, so it stays short.' });
}

/** The person line among a tool result's text blocks after the first, for a CLI route that prints only the result itself. */
export function personLineOf(content: unknown): string | null {
  for (const block of Array.isArray(content) ? content.slice(1) : []) {
    const text = (block as { text?: unknown } | null)?.text;
    if (typeof text === 'string' && text.startsWith(`${PERSON_LINE_MARKER}\n`)) return text;
  }
  return null;
}

/** Writes the line to stderr, where a command's notices go, so stdout stays the result alone. */
export function printPersonLine(content: unknown): void {
  const line = personLineOf(content);
  if (line) try { process.stderr.write(`${line}\n`); } catch { /* stderr gone */ }
}
