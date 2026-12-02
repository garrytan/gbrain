/**
 * Every field of the belief event table carries its class by name (slice g3, review pass 7 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: the allowlist table that decides what a remote read of the belief history may carry (belief-event-table.ts, and the same
 *    text in the Rust store) names the class of EVERY field, with no default: a field is its own subject's content (`own`), or it is derived
 *    from data whose visibility the event does not carry and is checked (`lifetime`, `pair`, `live`), hashed over without (`agg`), or hides
 *    the event because it names another subject (`foreign`). A field written with no class is a table that does not parse, so a new writer
 *    field cannot reach a remote caller by being left unclassified. A slug that must name a readable page now is `live`. A remote read
 *    returns page and link events only: every other kind is marked `!` (never read remotely) and carries no field.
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
    const bare = tokens().filter(({ token }) => token !== '!' && !token.includes(':')).map(({ line, token }) => `${token} in: ${line}`);
    expect(bare).toEqual([]);
  });

  test('a field with no class is a table that does not parse, and so is an unknown class', () => {
    expect(() => parseBeliefEventTable('fact fact.asserted | fact | op:own')).toThrow(/no class/);
    expect(() => parseBeliefEventTable('fact fact.asserted | fact:own | op')).toThrow(/no class/);
    expect(() => parseBeliefEventTable('@SET op\nfact fact.asserted | fact:own | @SET')).toThrow(/no class/);
    expect(() => parseBeliefEventTable('fact fact.asserted | fact:invented | op:own')).toThrow(/unknown class/);
    expect(parseBeliefEventTable('fact fact.asserted | fact:own | op:own').size).toBe(1);
  });

  test('an event is read remotely only when it names no subject other than its own: every field naming another subject hides the event', () => {
    const shapes = parseBeliefEventTable(BELIEF_EVENT_TABLE);
    const at = (kind: string, part: 'value' | 'cause', path: string) => {
      const [head, ...rest] = path.split('.');
      let field = shapes.get(kind)![part].get(head!)!;
      for (const name of rest) field = field.fields!.get(name)!;
      return field.cls;
    };
    for (const [kind, path] of [['page trust.retiered', 'inputs.subject_key'], ['page trust.retiered', 'inputs.event_key'], ['link link.transferred', 'from_key'],
      ['page reconcile', 'prior_event'], ['page reconcile', 'uncertified_from'], ['link reconcile', 'prior_event'], ['link reconcile', 'uncertified_from'],
      ['link_transition reconcile', 'prior_event'], ['link_transition reconcile', 'uncertified_from']] as const) {
      expect({ kind, path, cls: at(kind, 'cause', path) }).toEqual({ kind, path, cls: 'foreign' });
    }
    // A purge's walk bit comes from counting descendants with no caller filter: every kind whose cause lists it hides the event.
    const walks = [...shapes].filter(([, shape]) => shape.cause.has('derived_walk'));
    expect(walks.length).toBeGreaterThan(0);
    for (const [kind, shape] of walks) expect({ kind, cls: shape.cause.get('derived_walk')!.cls }).toEqual({ kind, cls: 'foreign' });
    expect(at('link link.asserted', 'cause', 'label.from')).toBe('pair');
    expect(at('page page.published', 'value', 'counts')).toBe('agg');
    // The classes that judged one named subject at a time are gone.
    const classes = new Set<string>();
    for (const shape of shapes.values()) for (const part of [shape.value, shape.cause]) for (const leaf of leaves(part)) classes.add(leaf.cls);
    expect(classes.has('key')).toBe(false);
    expect(classes.has('bound')).toBe(false);
  });

  test('a remote read returns page and link events only: every fact, take and coverage kind, and the backfill summary, is marked as never read', () => {
    const shapes = parseBeliefEventTable(BELIEF_EVENT_TABLE);
    const wrong: string[] = [];
    for (const [name, shape] of shapes) {
      const kind = name.split(' ')[0]!;
      const mustHide = kind === 'fact' || kind === 'take' || kind === 'coverage' || name === 'page page.renamed' || name === 'page backfill' || name === 'page trust.retiered#summary' || name.endsWith(' redaction.released');
      if (mustHide !== shape.hidden) wrong.push(`${name}: ${shape.hidden ? 'hidden' : 'read'}`);
    }
    expect(wrong).toEqual([]);
    // The classes that only judged a fact's, a take's or an ontology key's pages are gone with them.
    const classes = new Set<string>();
    for (const shape of shapes.values()) for (const part of [shape.value, shape.cause]) for (const leaf of leaves(part)) classes.add(leaf.cls);
    for (const gone of ['ref', 'slug', 'eslug', 'slugs', 'live']) expect(classes.has(gone)).toBe(false);
  });
});
