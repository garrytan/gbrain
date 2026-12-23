/**
 * Text on its way to a terminal, printed so that two different texts never look the same. `visibleText` writes a
 * character that has no shape of its own as `\n`, `\t`, `\r` or `\u{hex}`, and doubles a backslash that would read as one
 * of those. `unprintable` names the ones a policy rule cannot hold (fence.ts); tabs and line breaks are fine there.
 */
const NO_SHAPE = '\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}\\p{Default_Ignorable_Code_Point}\\u2800\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000';
const TO_ESCAPE = new RegExp(`(\\\\+)(?=[tnru${NO_SHAPE}])|[${NO_SHAPE}]`, 'gu');
const NOT_ASCII = new RegExp(`(?![\\0-\\x7e])[${NO_SHAPE}]`, 'gu');
const NAMED: Record<string, string> = { '\n': '\\n', '\r': '\\r', '\t': '\\t' };

export function visibleText(s: string): string {
  return s.replace(TO_ESCAPE, (c, slashes?: string) => slashes ? slashes + slashes : NAMED[c] ?? `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

/** The same for JSON: what `JSON.stringify` leaves as it is becomes a JSON escape, so the value still parses back. */
export function visibleJson(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(NOT_ASCII, c =>
    Array.from({ length: c.length }, (_, i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));
}

export function unprintable(s: string): { index: number; name: string } | null {
  const m = /[^\P{Cc}\t\n]|[\u202a-\u202e\u2066-\u2069]/u.exec(s);
  return m ? { index: m.index, name: `U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}` } : null;
}
