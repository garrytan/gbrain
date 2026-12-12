import { expect } from 'bun:test';

type Call = { via?: string; text: string; params?: unknown[] };

/**
 * A statement with each `$n` replaced by the value bound there: two statements that agree after this send the same SQL, whatever the
 * bind numbering. Only SQL layout is normalized: a run of the whitespace Postgres reads as a separator (space, tab, newline, carriage
 * return, form feed) outside a quoted literal or identifier becomes one space. An inlined bind value, a `'...'` literal and a `"..."`
 * identifier are kept byte for byte, so a changed space, tab, U+00A0 or U+FEFF inside them is a different statement.
 */
export const flat = (call: Call): string => {
  const params = call.params ?? [];
  const parts: string[] = [];
  const text = call.text;
  let layout = '';
  const flush = () => { parts.push(layout.replace(/[ \t\n\r\f]+/g, ' ')); layout = ''; };
  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (ch === "'" || ch === '"') {
      let end = i + 1;
      for (;;) {
        if (end >= text.length) break;
        if (text[end] === ch) {
          if (text[end + 1] === ch) { end += 2; continue; } // a doubled quote stays inside the literal
          end += 1;
          break;
        }
        end += 1;
      }
      flush();
      parts.push(text.slice(i, end));
      i = end;
      continue;
    }
    const bind = /^\$(\d+)/.exec(text.slice(i, i + 12));
    if (bind && !/[\w$]/.test(text[i - 1] ?? '')) {
      flush();
      parts.push(JSON.stringify(params[Number(bind[1]) - 1]));
      i += bind[0].length;
      continue;
    }
    layout += ch;
    i += 1;
  }
  flush();
  return `${call.via ?? ''} ${parts.join('').trim()}`;
};

/** Master wrote a short audit-source list as `source IN ($n, $m)`; the engine-sql guard (check-engine-sql-dynamic, rule 4) makes the helpers bind it as `source = ANY($n::text[])`. */
const listAsBinding = (text: string): string => text.replace(/\bsource IN \(((?:"(?:[^"\\]|\\.)*"(?:, ?)?)+)\)/g, (_m, list: string) => `source = ANY([${list.replace(/", "/g, '","')}]::text[])`);

/** Every statement the helper sent equals master's after inlining each bound value (and, for those short lists, binding them as arrays). */
export function sameStatements(actual: Call[], master: Call[]): void {
  const inlined = (call: Call) => listAsBinding(flat(call));
  expect(actual.map(inlined)).toEqual(master.map(inlined));
}
