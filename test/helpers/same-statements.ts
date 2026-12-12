import { expect } from 'bun:test';

type Call = { text: string; params: unknown[] | undefined };

/** A statement with each `$n` replaced by the value bound there and whitespace collapsed: two statements that agree after this send the same SQL, whatever the bind numbering. */
const flat = (call: Call): string => call.text
  .replace(/\$(\d+)/g, (_match, n: string) => JSON.stringify((call.params ?? [])[Number(n) - 1]))
  .replace(/\s+/g, ' ').trim();

/** Master wrote its code-constant lists as `col IN ('a','b')`; the engine-sql guard (check-engine-sql-dynamic, rule 4) makes the helpers bind them as `col = ANY($n::text[])`. */
const listAsBinding = (text: string): string => text.replace(/\b((?:f\.source|r\.error_message)) IN \(((?:'(?:[^']|'')*',?\s*)+)\)/g,
  (_match, column: string, list: string) => `${column} = ANY(${JSON.stringify([...list.matchAll(/'((?:[^']|'')*)'/g)].map(item => item[1]!.replaceAll("''", "'")))}::text[])`);

/** Every statement the helper sent equals master's after inlining binds (and, for those code-constant lists, binding them as arrays). */
export function sameStatements(actual: Call[], master: Call[]): void {
  expect(actual.map(flat)).toEqual(master.map(call => flat({ text: listAsBinding(call.text), params: call.params })));
}
