import { expect } from 'bun:test';

type Call = { via?: string; text: string; params?: unknown[] };

/** A statement with each `$n` replaced by the value bound there and whitespace collapsed: two statements that agree after this send the same SQL, whatever the bind numbering. */
const flat = (call: Call): string => `${call.via ?? ''} ${call.text
  .replace(/\$(\d+)/g, (_match, n: string) => JSON.stringify((call.params ?? [])[Number(n) - 1]))
  .replace(/\s+/g, ' ').trim()}`;

/** Master wrote a short audit-source list as `source IN ($n, $m)`; the engine-sql guard (check-engine-sql-dynamic, rule 4) makes the helpers bind it as `source = ANY($n::text[])`. */
const listAsBinding = (text: string): string => text.replace(/\bsource IN \(((?:"(?:[^"\\]|\\.)*"(?:,\s*)?)+)\)/g, (_m, list: string) => `source = ANY([${list.replace(/,\s+/g, ',')}]::text[])`);

/** Every statement the helper sent equals master's after inlining each bound value (and, for those short lists, binding them as arrays). */
export function sameStatements(actual: Call[], master: Call[]): void {
  const inlined = (call: Call) => listAsBinding(flat(call));
  expect(actual.map(inlined)).toEqual(master.map(inlined));
}
