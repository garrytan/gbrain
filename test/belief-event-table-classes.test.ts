/**
 * Every field of the belief event table carries its class by name (slice g3, review pass 7 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the allowlist table that decides what a remote read of the belief history may carry (belief-event-table.ts, and the same
 *    text in the Rust store) names the class of EVERY field, with no default: a field is its own subject's content (`own`), or it is derived
 *    from data whose visibility the event does not carry and is checked (`ref`, `lifetime`, `slug`, `eslug`, `slugs`, `pair`, `key`),
 *    hashed over without (`agg`), covered by a sibling field that is checked (`bound`), or hides the event (`hidden`). A field written
 *    with no class is a table that does not parse, so a new writer field cannot reach a remote caller by being left unclassified. A `bound`
 *    field has a `key` field in the same object; the fields that commit to held text hide the event.
 *  - Regression: an unclassified field read as `own`, so `trust.held`'s `value_hash` (a hash of held text) and a retier cause's input
 *    event key (a hash of an input subject's key) reached a remote caller as plain content.
 *  - Why existing coverage misses it: belief-event-table-parity.test.ts pins the TypeScript and Rust text equal, and
 *    belief-event-writers-guard.test.ts that each writer's field is listed; neither says what the field is derived from.
 *  - Seam: none. The table text and its parser.
 */
import { describe, expect, test } from 'bun:test';
import { BELIEF_EVENT_TABLE, parseBeliefEventTable, type FieldSpec } from '../src/core/engine-sql/belief-event-table.ts';

/** Every leaf token of the table text, with the line it is on: set lines and event rows, value and cause cells. */
function tokens(): Array<{ line: string; token: string }> {
  const out: Array<{ line: string; token: string }> = [];
  for (const raw of BELIEF_EVENT_TABLE.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const cells = line.startsWith('@') ? [line.split(/\s+/).slice(1).join(' ')] : line.split('|').slice(1);
    for (const cell of cells) for (const token of cell.trim().split(/\s+/)) if (token !== '-' && !token.startsWith('@')) out.push({ line, token });
  }
  return out;
}

function leaves(fields: ReadonlyMap<string, FieldSpec>, prefix = ''): Array<{ path: string; cls: string; siblings: Array<{ name: string; cls: string | null }> }> {
  const out: Array<{ path: string; cls: string; siblings: Array<{ name: string; cls: string | null }> }> = [];
  const siblings = [...fields].map(([name, f]) => ({ name, cls: f.cls }));
  for (const [name, f] of fields) {
    if (f.fields === null) out.push({ path: `${prefix}${name}`, cls: f.cls!, siblings });
    else out.push(...leaves(f.fields, `${prefix}${name}${f.list ? '[]' : ''}.`));
  }
  return out;
}

describe('the belief event table names the class of every field', () => {
  test('every leaf of the table text has an explicit class', () => {
    const bare = tokens().filter(({ token }) => !token.includes(':')).map(({ line, token }) => `${token} in: ${line}`);
    expect(bare).toEqual([]);
  });

  test('a field with no class is a table that does not parse, and so is an unknown class', () => {
    expect(() => parseBeliefEventTable('fact fact.asserted | fact | op:own')).toThrow(/no class/);
    expect(() => parseBeliefEventTable('fact fact.asserted | fact:own | op')).toThrow(/no class/);
    expect(() => parseBeliefEventTable('@SET op\nfact fact.asserted | fact:own | @SET')).toThrow(/no class/);
    expect(() => parseBeliefEventTable('fact fact.asserted | fact:invented | op:own')).toThrow(/unknown class/);
    expect(parseBeliefEventTable('fact fact.asserted | fact:own | op:own').size).toBe(1);
  });

  test('every bound field has a key field in the same object, and the fields that commit to held text hide the event', () => {
    for (const [name, shape] of parseBeliefEventTable(BELIEF_EVENT_TABLE)) {
      for (const part of [shape.value, shape.cause]) {
        for (const leaf of leaves(part)) {
          if (leaf.cls === 'bound') expect({ name, leaf: leaf.path, hasKey: leaf.siblings.some(s => s.cls === 'key') }).toEqual({ name, leaf: leaf.path, hasKey: true });
        }
      }
    }
    const held = parseBeliefEventTable(BELIEF_EVENT_TABLE).get('fact trust.held')!;
    expect(leaves(held.value).map(l => `${l.path}:${l.cls}`)).toEqual(['value_hash:hidden']);
    expect(parseBeliefEventTable(BELIEF_EVENT_TABLE).get('take trust.held')!.value.get('value_hash')!.cls).toBe('hidden');
  });

  test('the fields derived from other subjects carry the class that checks or hides them', () => {
    const shapes = parseBeliefEventTable(BELIEF_EVENT_TABLE);
    const at = (kind: string, part: 'value' | 'cause', path: string) => {
      const [head, ...rest] = path.split('.');
      let field = shapes.get(kind)![part].get(head!)!;
      for (const name of rest) field = field.fields!.get(name)!;
      return field.cls;
    };
    expect(at('fact trust.retiered', 'cause', 'inputs.subject_key')).toBe('key');
    expect(at('fact trust.retiered', 'cause', 'inputs.event_key')).toBe('bound');
    expect(at('page trust.retiered', 'cause', 'inputs.subject_key')).toBe('key');
    expect(at('take trust.retiered', 'cause', 'inputs.event_key')).toBe('bound');
    expect(at('fact fact.asserted', 'cause', 'replaces')).toBe('key');
    expect(at('fact fact.retracted', 'cause', 'replaced_by')).toBe('key');
    expect(at('fact fact.adopted', 'cause', 'from_key')).toBe('key');
    expect(at('page page.published', 'value', 'counts')).toBe('agg');
    expect(at('page trust.retiered#summary', 'value', 'subjects')).toBe('agg');
  });
  test('an event is read remotely only when it names no subject other than its own: every field naming another subject, and every event that carries a hash of text, hides the event', () => {
    const shapes = parseBeliefEventTable(BELIEF_EVENT_TABLE);
    const at = (kind: string, part: 'value' | 'cause', path: string) => {
      const [head, ...rest] = path.split('.');
      let field = shapes.get(kind)![part].get(head!)!;
      for (const name of rest) field = field.fields!.get(name)!;
      return field.cls;
    };
    for (const [kind, path] of [['fact trust.retiered', 'inputs.subject_key'], ['fact trust.retiered', 'inputs.event_key'], ['page trust.retiered', 'inputs.subject_key'],
      ['take trust.retiered', 'inputs.event_key'], ['fact fact.asserted', 'replaces'], ['take take.asserted', 'replaces'], ['fact fact.retracted', 'replaced_by'],
      ['fact fact.adopted', 'from_key'], ['take take.transferred', 'from_key'], ['link link.transferred', 'from_key']] as const) {
      expect({ kind, path, cls: at(kind, 'cause', path) }).toEqual({ kind, path, cls: 'foreign' });
    }
    expect(at('page page.renamed', 'value', 'old_slug')).toBe('live');
    expect(at('page page.renamed', 'value', 'new_slug')).toBe('live');
    expect(at('page redaction.released', 'value', 'releases.released_hash')).toBe('hidden');
    // The classes that judged one named subject at a time are gone.
    const classes = new Set<string>();
    for (const shape of shapes.values()) for (const part of [shape.value, shape.cause]) for (const leaf of leaves(part)) classes.add(leaf.cls);
    expect(classes.has('key')).toBe(false);
    expect(classes.has('bound')).toBe(false);
  });
});
