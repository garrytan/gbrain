/**
 * The pages a page or link belief event names, read by the grammar its writers use (src/core/belief/keys.ts, subjects.ts, ledger.ts), never by
 * scanning text. The Rust store reads the same grammar (rust/crates/gbrain-store/src/trust/belief_history/refs.rs); the grammar is
 * written down in docs/designs/rust-engine/multi-user-server.md, "The pages a belief event names". A reference is one of two forms:
 *
 * - `L:<uuid>`, a page lifetime;
 * - `S:<incarnation>:<slug>`, a page with no lifetime: the incarnation is a uuid of 36 characters, then a colon, then the rest of the
 *   text is the slug whole (it may be empty, may hold a quote, a colon or a backslash, and has no length limit).
 *
 * A reference is parsed from the one string that holds it, so it gives exactly one slug however long it is and whatever it holds, and
 * the work for an event is linear in its size. Which fields an event may carry, and what each is, is the allowlist table in
 * belief-event-table.ts, by the event's subject kind and event type: an event of a kind the table does not list, one that carries a
 * field the table does not list for its kind, or one whose value or cause is not an object, names pages that cannot be checked:
 * `eventRefs` answers null, and the caller hides it; so does a kind the table marks `!` (every fact, take, coverage, summary and release
 * event), and one that carries a field of class `foreign` (it names another subject). Free text is therefore never read for a page,
 * and never sent.
 *
 * - subject key (a JSON array, by its first element): a page key `["p", ref]`, a link key `["l", from, to, type, source|null, origin|null]`
 *   and a transition key `["lt", <an "l" array>, kind, occurred, producer]`. The key of a fact, a take, an ontology row, a hold or
 *   coverage (`f`, `t`, `o`, `h`, `coverage`) is no key a remote read parses: its event is hidden.
 * - a value or cause field is read by its class in the table: a lifetime (a uuid), a slug that must name a live page, or a
 *   `[source id, slug]` pair, which is read at its place: a link's `label.from`, `label.to` and `label.origin` are the pages the key names
 *   first, second and third, and each must be the source and slug that page holds now.
 */

import { beliefEventShape, type FieldClass, type FieldSpec } from './belief-event-table.ts';

/** A page an event names by reference: a lifetime (lower-cased uuid), or an incarnation (lower-cased) and a slug. */
export type PageRef = { lifetime: string } | { incarnation: string; slug: string };

/** A `[source id, slug]` pair of a link's label, with the page its key names at the same place. */
export interface LabelPage { source: string; slug: string; bound: PageRef }

/** Everything an event names, by the grammar. */
export interface NamedPages {
  /** The pages named by reference (subject key, value, cause). */
  refs: PageRef[];
  /** The pages a link's label names (`from`, `to`, `origin`), each with the page its key names there. */
  labelPages: LabelPage[];
  /** The slugs its value names that must name a page that exists now and that the caller may read (the slugs of a rename). */
  liveSlugs: string[];
}

const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** One reference: the whole string is `L:<uuid>` or `S:<incarnation>:<slug>`; null when it is neither. */
export function parseRef(text: string): PageRef | null {
  if (text.startsWith('L:')) {
    const lifetime = text.slice(2);
    return UUID.test(lifetime) ? { lifetime: lifetime.toLowerCase() } : null;
  }
  if (!text.startsWith('S:') || text.charCodeAt(38) !== 58 /* ':' */) return null;
  const incarnation = text.slice(2, 38);
  return UUID.test(incarnation) ? { incarnation: incarnation.toLowerCase(), slug: text.slice(39) } : null;
}

const isText = (v: unknown): v is string => typeof v === 'string';
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
/** A column that arrives parsed, or as JSON text from a store that returns it so; undefined when the text is not JSON. */
function parsed(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v) as unknown; } catch { return undefined; }
}

/** A reference at a place of a key: a text, or null where `orNull`. False when it is neither. */
function refAt(part: unknown, orNull: boolean, out: PageRef[]): boolean {
  if (part === null) return orNull;
  if (!isText(part)) return false;
  const ref = parseRef(part);
  if (ref === null) return false;
  out.push(ref);
  return true;
}

/** The references of a subject key held as a parsed array (`inside` when it is the link of a transition). */
function arrayRefs(a: unknown, inside: boolean, out: PageRef[]): boolean {
  if (!Array.isArray(a) || !isText(a[0])) return false;
  switch (a[0]) {
    case 'p': return a.length === 2 && refAt(a[1], false, out);
    case 'l': return a.length === 6 && refAt(a[1], false, out) && refAt(a[2], false, out) && (a[4] === null || isText(a[4])) && refAt(a[5], true, out);
    case 'lt': return !inside && a.length === 5 && Array.isArray(a[1]) && a[1][0] === 'l' && arrayRefs(a[1], true, out);
    default: return false;
  }
}

/** The references of a subject key text; null when the text is not a page or link key by the grammar (the key of a fact, a take, a hold or coverage is none). */
export function keyRefs(key: unknown): PageRef[] | null {
  if (!isText(key)) return null;
  const out: PageRef[] = [];
  return arrayRefs(parsed(key), false, out) ? out : null;
}

/** The place of a link's label pages among the references of its key: the first, second and third. */
const LABEL_PLACE: Readonly<Record<string, number>> = { 'label.from': 0, 'label.to': 1, 'label.origin': 2 };

/** One field of an event's value or cause by its class: false when it is not what its class says. A null field is absent. */
function readField(cls: FieldClass, v: unknown, named: NamedPages, path: string, keyRefs: readonly PageRef[]): boolean {
  switch (cls) {
    case 'own': case 'agg': return true;
    case 'foreign': return false;
    case 'lifetime':
      if (!isText(v) || !UUID.test(v)) return false;
      named.refs.push({ lifetime: v.toLowerCase() });
      return true;
    case 'live':
      if (!isText(v)) return false;
      named.liveSlugs.push(v);
      return true;
    case 'pair': {
      // A pair is read only at the place of a link's label, where its key names the page: anywhere else it names no page that can be checked.
      const bound = keyRefs[LABEL_PLACE[path] ?? -1];
      if (bound === undefined || !Array.isArray(v) || v.length !== 2 || !isText(v[0]) || !isText(v[1])) return false;
      named.labelPages.push({ source: v[0], slug: v[1], bound });
      return true;
    }
  }
}

/** The fields of one object, each listed in `spec` and read by its class; false when one is not listed or not as its class says. */
function readFields(object: Record<string, unknown>, spec: ReadonlyMap<string, FieldSpec>, named: NamedPages, prefix: string, keyRefs: readonly PageRef[]): boolean {
  for (const [name, v] of Object.entries(object)) {
    const field = spec.get(name);
    if (field === undefined) return false;
    if (v === null) continue;
    if (field.fields === null) {
      if (!readField(field.cls!, v, named, `${prefix}${name}`, keyRefs)) return false;
      continue;
    }
    const items = field.list ? v : [v];
    if (!Array.isArray(items) || !items.every(item => isRecord(item) && readFields(item, field.fields!, named, `${prefix}${name}.`, keyRefs))) return false;
  }
  return true;
}

/**
 * Every page the event names, by the grammar and the table of its kind (belief-event-table.ts); null when the kind is not in the
 * table or is marked `!`, or its key, value or cause does not parse by it, or carries a field the table does not list for the kind.
 */
export function eventRefs(row: { subject_kind: unknown; subject_key: unknown; event_type: unknown; value?: unknown; cause: unknown }): NamedPages | null {
  const refs = keyRefs(row.subject_key);
  if (refs === null) return null;
  const value = parsed(row.value ?? null);
  const cause = parsed(row.cause);
  if (value === undefined || (value !== null && !isRecord(value)) || !isRecord(cause)) return null;
  const shape = beliefEventShape(row.subject_kind, row.event_type, value);
  if (shape === null || shape.hidden) return null;
  const named: NamedPages = { refs: [...refs], labelPages: [], liveSlugs: [] };
  return (value === null || readFields(value, shape.value, named, '', refs)) && readFields(cause, shape.cause, named, '', refs) ? named : null;
}
