import { expect } from 'bun:test';
import { flat as sharedFlat } from './part7b-74-same-statements.ts';

type Call = { text: string; params: unknown[] | undefined };

/**
 * A statement with each `$n` replaced by the value bound there, by the scanner that keeps every quoted literal and identifier
 * (and every inlined bind value) byte for byte and only collapses the layout whitespace between them: two statements that agree
 * after this send the same SQL, whatever the bind numbering, and a changed space inside a literal is a different statement.
 */
const flat = (call: Call): string => sharedFlat(call).trim();

/** Master wrote its code-constant lists as `col IN ('a','b')`; the engine-sql guard (check-engine-sql-dynamic, rule 4) makes the helpers bind them as `col = ANY($n::text[])`. */
const listAsBinding = (text: string): string => text.replace(/\b((?:f\.source|r\.error_message)) IN \(((?:'(?:[^']|'')*',?\s*)+)\)/g,
  (_match, column: string, list: string) => `${column} = ANY(${JSON.stringify([...list.matchAll(/'((?:[^']|'')*)'/g)].map(item => item[1]!.replaceAll("''", "'")))}::text[])`);

/** Every statement the helper sent equals master's after inlining binds (and, for those code-constant lists, binding them as arrays). */
export function sameStatements(actual: Call[], master: Call[]): void {
  expect(actual.map(flat)).toEqual(master.map(call => flat({ text: listAsBinding(call.text), params: call.params })));
}
