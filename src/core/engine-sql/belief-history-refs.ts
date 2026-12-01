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
 * the work for an event is linear in its size. The fields an event carries references in are the fixed list below; any other field
 * holds free text and is not read. An event that does not parse by the grammar names pages that cannot be checked: `eventRefs` answers
 * null, and the caller hides it.
 *
 * - subject key (a JSON array, by its first element): `["p", ref]`, `["f", ref, version, fingerprint, visibility]`,
 *   `["t", ref, claim, ordinal]`, `["h", ref, kind, fingerprint]`, `["o", entity, dimension, value, origin|null, from|null]`,
 *   `["l", from, to, type, source|null, origin|null]`, `["lt", <an "l" array>, kind, occurred, producer]` and `["coverage"]`.
 * - value: an object or null; for a fact, `entity` is a reference or null.
 * - cause: `replaces`, `replaced_by` and `from_key` are subject keys, `inputs` is a list of objects whose `subject_key` is a subject
 *   key, `from_lifetime` is a uuid (a page lifetime), and `label` names pages by slug: `subject_slug`, `entity_slug` and `slug` in the
 *   event's own source, `from`, `to` and `origin` as `[source id, slug]`.
 */

/** A page an event names by reference: a lifetime (lower-cased uuid), or an incarnation (lower-cased) and a slug. */
export type PageRef = { lifetime: string } | { incarnation: string; slug: string };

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
    case 'coverage': return a.length === 1;
    case 'p': return a.length === 2 && refAt(a[1], false, out);
    case 'f': return a.length === 5 && refAt(a[1], false, out);
    case 't': return a.length === 4 && refAt(a[1], false, out);
    case 'h': return a.length === 4 && refAt(a[1], false, out);
    case 'o': return a.length === 6 && refAt(a[1], false, out) && refAt(a[4], true, out);
    case 'l': return a.length === 6 && refAt(a[1], false, out) && refAt(a[2], false, out) && (a[4] === null || isText(a[4])) && refAt(a[5], true, out);
    case 'lt': return !inside && a.length === 5 && Array.isArray(a[1]) && a[1][0] === 'l' && arrayRefs(a[1], true, out);
    default: return false;
  }
}

/** The references of a subject key text; null when the text is not a key by the grammar. */
export function keyRefs(key: unknown): PageRef[] | null {
  if (!isText(key)) return null;
  const out: PageRef[] = [];
  return arrayRefs(parsed(key), false, out) ? out : null;
}

/** A cause field that is present and not null. */
const present = (cause: Record<string, unknown>, field: string): unknown => (cause[field] === null ? undefined : cause[field]);

function causeRefs(causeColumn: unknown, named: NamedPages): boolean {
  const cause = parsed(causeColumn);
  if (!isRecord(cause)) return false;
  for (const field of ['replaces', 'replaced_by', 'from_key']) {
    const key = present(cause, field);
    if (key === undefined) continue;
    const refs = keyRefs(key);
    if (refs === null) return false;
    named.refs.push(...refs);
  }
  const inputs = present(cause, 'inputs');
  if (inputs !== undefined) {
    if (!Array.isArray(inputs)) return false;
    for (const input of inputs) {
      const refs = isRecord(input) ? keyRefs(input.subject_key) : null;
      if (refs === null) return false;
      named.refs.push(...refs);
    }
  }
  const lifetime = present(cause, 'from_lifetime');
  if (lifetime !== undefined) {
    if (!isText(lifetime) || !UUID.test(lifetime)) return false;
    named.refs.push({ lifetime: lifetime.toLowerCase() });
  }
  const label = present(cause, 'label');
  if (label === undefined) return true;
  if (!isRecord(label)) return false;
  for (const field of ['subject_slug', 'entity_slug', 'slug']) {
    const slug = present(label, field);
    if (slug === undefined) continue;
    if (!isText(slug)) return false;
    if (field === 'entity_slug') named.entitySlug = slug;
    named.ownSlugs.push(slug);
  }
  for (const field of ['from', 'to', 'origin']) {
    const pair = present(label, field);
    if (pair === undefined) continue;
    if (!Array.isArray(pair) || pair.length !== 2 || !isText(pair[0]) || !isText(pair[1])) return false;
    named.labelPages.push([pair[0], pair[1]]);
  }
  return true;
}

/** Every page the event names, by the grammar; null when its key, value or cause does not parse by it. */
export function eventRefs(row: { subject_kind: unknown; subject_key: unknown; value: unknown; cause: unknown }): NamedPages | null {
  const refs = keyRefs(row.subject_key);
  if (refs === null) return null;
  const named: NamedPages = { refs, ownSlugs: [], entitySlug: null, labelPages: [] };
  const value = parsed(row.value ?? null);
  if (value === undefined || (value !== null && !isRecord(value))) return null;
  if (row.subject_kind === 'fact' && value !== null && value.entity != null && !refAt(value.entity, false, named.refs)) return null;
  return causeRefs(row.cause, named) ? named : null;
}
