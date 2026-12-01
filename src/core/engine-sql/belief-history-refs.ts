/**
 * The pages a belief event names, read by the grammar its writers use (src/core/belief/keys.ts, subjects.ts, ledger.ts), never by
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
 * `eventRefs` answers null, and the caller hides it. Free text is therefore never read for a page, and never sent.
 *
 * - subject key (a JSON array, by its first element): `["p", ref]`, `["f", ref, version, fingerprint, visibility]`,
 *   `["t", ref, claim, ordinal]`, `["o", entity, dimension, value, origin|null, from|null]`,
 *   `["l", from, to, type, source|null, origin|null]`, `["lt", <an "l" array>, kind, occurred, producer]` and `["coverage"]`.
 *   A key of a hold (`["h", ref, kind, fingerprint]`, whose fingerprint is a hash of held text) names nothing a remote caller may read.
 * - a value or cause field is read by its class in the table: a lifetime (a uuid), a reference, a subject key, a slug in the event's
 *   own source (a fact label's `entity_slug` also as a bare entity name), a list of slugs, or a `[source id, slug]` pair.
 */

import { beliefEventShape, type FieldClass, type FieldSpec } from './belief-event-table.ts';

/** A page an event names by reference: a lifetime (lower-cased uuid), or an incarnation (lower-cased) and a slug. */
export type PageRef = { lifetime: string } | { incarnation: string; slug: string };

/**
 * A fact or a take another subject's key names (`inputs[].subject_key`, `replaces`, `replaced_by`, `from_key`): it is read only when
 * the subject is one the caller may read at its OWN visibility, which the key itself holds (a fact key says `world` or `private` and
 * carries the claim's fingerprint) beyond the page it lies on. A key of a hold is never read.
 */
export type NamedSubject =
  | { kind: 'fact'; page: PageRef; fingerprint: string; visibility: unknown }
  | { kind: 'take'; page: PageRef; key: string };

/** Everything an event names, by the grammar. */
export interface NamedPages {
  /** The pages named by reference (subject key, value, cause). */
  refs: PageRef[];
  /** The slugs its label names in its own source (`subject_slug`, `entity_slug`, `slug`). */
  ownSlugs: string[];
  /** The label's `entity_slug`, which a bare name key reads as a page of a name directory. */
  entitySlug: string | null;
  /** The `[source id, slug]` pairs its label names (`from`, `to`, `origin`). */
  labelPages: Array<[string, string]>;
  /** The facts and takes its value and cause name by key (not the event's own subject, which the event's own rules judge). */
  subjects: NamedSubject[];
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
function arrayRefs(a: unknown, inside: boolean, out: PageRef[], text: string, subjects: NamedSubject[] | null): boolean {
  if (!Array.isArray(a) || !isText(a[0])) return false;
  switch (a[0]) {
    case 'coverage': return a.length === 1;
    case 'p': return a.length === 2 && refAt(a[1], false, out);
    case 'f': {
      if (a.length !== 5 || !isText(a[3]) || !refAt(a[1], false, out)) return false;
      subjects?.push({ kind: 'fact', page: out[out.length - 1]!, fingerprint: a[3], visibility: a[4] });
      return true;
    }
    case 't': {
      if (a.length !== 4 || !refAt(a[1], false, out)) return false;
      subjects?.push({ kind: 'take', page: out[out.length - 1]!, key: text });
      return true;
    }
    case 'o': return a.length === 6 && refAt(a[1], false, out) && refAt(a[4], true, out);
    case 'l': return a.length === 6 && refAt(a[1], false, out) && refAt(a[2], false, out) && (a[4] === null || isText(a[4])) && refAt(a[5], true, out);
    case 'lt': return !inside && a.length === 5 && Array.isArray(a[1]) && a[1][0] === 'l' && arrayRefs(a[1], true, out, text, null);
    default: return false;
  }
}

/** The references of a subject key text; null when the text is not a key by the grammar (a key of a hold is none). With `subjects`, the fact or take it names is added. */
export function keyRefs(key: unknown, subjects: NamedSubject[] | null = null): PageRef[] | null {
  if (!isText(key)) return null;
  const out: PageRef[] = [];
  return arrayRefs(parsed(key), false, out, key, subjects) ? out : null;
}

/** One field of an event's value or cause by its class: false when it is not what its class says. A null field is absent. */
function readField(cls: FieldClass, v: unknown, named: NamedPages): boolean {
  switch (cls) {
    case 'own': case 'agg': case 'bound': return true;
    case 'hidden': return false;
    case 'ref': return refAt(v, false, named.refs);
    case 'lifetime':
      if (!isText(v) || !UUID.test(v)) return false;
      named.refs.push({ lifetime: v.toLowerCase() });
      return true;
    case 'key': {
      const refs = keyRefs(v, named.subjects);
      if (refs === null) return false;
      named.refs.push(...refs);
      return true;
    }
    case 'slug': case 'eslug':
      if (!isText(v)) return false;
      if (cls === 'eslug') named.entitySlug = v;
      named.ownSlugs.push(v);
      return true;
    case 'slugs':
      if (!Array.isArray(v) || !v.every(isText)) return false;
      named.ownSlugs.push(...v);
      return true;
    case 'pair':
      if (!Array.isArray(v) || v.length !== 2 || !isText(v[0]) || !isText(v[1])) return false;
      named.labelPages.push([v[0], v[1]]);
      return true;
  }
}

/** The fields of one object, each listed in `spec` and read by its class; false when one is not listed or not as its class says. */
function readFields(object: Record<string, unknown>, spec: ReadonlyMap<string, FieldSpec>, named: NamedPages): boolean {
  for (const [name, v] of Object.entries(object)) {
    const field = spec.get(name);
    if (field === undefined) return false;
    if (v === null) continue;
    if (field.fields === null) {
      if (!readField(field.cls!, v, named)) return false;
      continue;
    }
    const items = field.list ? v : [v];
    if (!Array.isArray(items) || !items.every(item => isRecord(item) && readFields(item, field.fields!, named))) return false;
  }
  return true;
}

/**
 * Every page the event names, by the grammar and the table of its kind (belief-event-table.ts); null when the kind is not in the
 * table, or its key, value or cause does not parse by it, or carries a field the table does not list for the kind.
 */
export function eventRefs(row: { subject_kind: unknown; subject_key: unknown; event_type: unknown; value?: unknown; cause: unknown }): NamedPages | null {
  const refs = keyRefs(row.subject_key);
  if (refs === null) return null;
  const value = parsed(row.value ?? null);
  const cause = parsed(row.cause);
  if (value === undefined || (value !== null && !isRecord(value)) || !isRecord(cause)) return null;
  const shape = beliefEventShape(row.subject_kind, row.event_type, value);
  if (shape === null) return null;
  // The event's own fact key says what the fact's own visibility is; one that says anything but `world` is hidden whatever the column says.
  const own = parsed(row.subject_key);
  if (row.subject_kind === 'fact' && Array.isArray(own) && own[0] === 'f' && own[4] !== 'world') return null;
  const named: NamedPages = { refs, ownSlugs: [], entitySlug: null, labelPages: [], subjects: [] };
  return (value === null || readFields(value, shape.value, named)) && readFields(cause, shape.cause, named) ? named : null;
}
