/**
 * The belief events a remote caller may read, by an allowlist: a remote belief history read returns page and link events only. Every
 * fact, take, ontology, hold, claim and coverage event, every bulk summary and every release is marked `!` below, and no remote read
 * returns it, whatever its fields. For each kind of event (its subject kind and its event type) the table lists every field its value and
 * its cause may carry, and what each field is. A remote read keeps an event only when its kind is in the table, is not
 * marked `!`, and every value and cause field it carries is listed for that kind; any other event is hidden (fail closed). The Rust
 * store holds the same text (rust/crates/gbrain-store/src/trust/belief_history/table.rs) and test/belief-event-table-parity.test.ts pins
 * the two equal. A writer that emits a new kind or a new field adds it here first (docs/designs/rust-engine/multi-user-server.md,
 * "The pages a belief event names"); test/belief-event-writers-guard.test.ts drives every writer and fails on a kind the table lacks, or
 * on a field it does not list for a kind a remote read returns.
 *
 * Syntax. A line is a comment (`#`), a set (`@NAME field...`, which later lines name as `@NAME`), or an event row
 * `subject_kind event_type[,event_type...] | value fields | cause fields`. A list of `-` is no field: the value is null. A `!` among the
 * value fields marks a kind whose events a remote read never returns (a row of one lists no field: `! | -`). A field is
 * `name:class`, always with its class (a field with none is a table that does not parse: nothing is `own` by default); `a.b` is the
 * field `b` of the object `a`, and `a[].b` the field `b` of each object of the list `a`. An event type that ends in `#summary` is the
 * variant of the event whose value carries `summary: true`. Each class says what the field is derived from, and so what a remote read
 * does with it (test/belief-event-table-classes.test.ts pins that every field has one):
 *
 * - `own`: plain content of the event's own subject, or an operation name, a count of the event itself, an id that is no content (a
 *   publication, a purge request): derived from nothing whose visibility the event does not carry; read as it is;
 * - `lifetime`: a page lifetime (a uuid), a page the event names;
 * - `pair`: `[source id, slug]`, a page the event names: a link's label, which must be the source and the slug the page holds now (the
 *   lifetime the key names at the same place; for a page with no lifetime, the slug of its reference);
 * - `agg`: an aggregate over other subjects of the page (totals, counts of rows), which commits to rows the caller may not read: a
 *   remote read hides the field and sends hashes over the value without it (belief/history.ts);
 * - `foreign`: a key or hash that names another subject than the event's own (an input of a retier), or the id or the time of another
 *   event of the stream (a reconcile's `prior_event` and `uncertified_from`, which name the newest event before it, a private fact's
 *   included), or a bound or a count that the writer reached by reading rows the caller may not (a purge's `derived_walk`, set when
 *   the walk over every descendant of the purged claim, readable or not, was cut short): a remote read hides the whole event when
 *   the field is present;
 *
 * The rule of a remote read is that an event is returned only when it is a page or link event whose own recorded visibility is world,
 * whose pages are readable and granted now, and whose every slug (the event's own, and a label's) is the one its lifetime holds now: an
 * event recorded under an earlier slug of a renamed page is hidden on every read, not only one that names slugs. The `!` kinds and a
 * field of class `foreign` hide the event, whatever the page it lies on. A subject named by key is never judged at its own visibility:
 * an event that names one is not read, so nothing of that subject's privacy has to be re-derived from the event.
 */

export type FieldClass = 'own' | 'lifetime' | 'pair' | 'agg' | 'foreign';
const CLASSES: ReadonlySet<string> = new Set(['own', 'lifetime', 'pair', 'agg', 'foreign']);

/** One field of a value or a cause: a leaf of a class, or an object (a list of objects when `list`) with fields of its own. */
export interface FieldSpec { cls: FieldClass | null; list: boolean; fields: Map<string, FieldSpec> | null }

/** The fields an event of one kind may carry. */
export interface EventShape { value: Map<string, FieldSpec>; cause: Map<string, FieldSpec>; /** A kind a remote read never returns (the `!` of its row). */ hidden: boolean }

export const BELIEF_EVENT_TABLE = `
# What a batch's cause may carry on any event it writes (the cause its caller gave, and the operation and publication).
@BATCH op:own request:own proposal:own action:own refused:own hold:own guard:own purge_request:own derived_walk:foreign owner_decision.tier:own owner_decision.via:own owner_decision.action:own owner_decision.by:own
# The value of a link and of a transition, as its writer builds it.
@LINK origin_field:own link_kind:own resolution_type:own assertion_tense:own context:own
@TRANS date_precision:own line_hash:own
# The pages a link's label names, each the source and slug the page holds now.
@LLINK label.from:pair label.to:pair label.origin:pair
@INPUTS inputs[].subject_key:foreign inputs[].event_key:foreign
@BACKFILL version:own at_coverage_start:own

# Page events: read when the page is readable and the event was recorded under the slug the page holds now.
page page.published | revision_before:own revision_after:own snapshot:own counts:agg deleted:own | @BATCH @BACKFILL
page page.deleted,page.expired,page.restored,page.reverted,page.merged,page.view_changed,page.visibility_changed | revision_before:own revision_after:own hard:own materialized:own visible:own | @BATCH
page page.purged | - | @BATCH request_id:own cause:own outcome:own
page baseline | revision_after:own snapshot:own counts:agg deleted:own | op:own run:own
page reconcile | revision_after:own full_set:own counts:agg deleted:own absent:own | op:own drift:own prior_event:foreign uncertified_from:foreign absent:own
page trust.retiered | from:own to:own | @BATCH @INPUTS
page trust.contested | - | @BATCH

# Link events: read when every page the key and the label name is readable and granted now, and each label is the slug its page holds now.
link link.asserted,link.revised | @LINK | @BATCH @LLINK
link link.transferred | @LINK | @BATCH @LLINK from_key:foreign from_lifetime:lifetime
link link.retracted | - | @BATCH @LLINK
link_transition link.transition_added,link.transition_revised | @TRANS | @BATCH label.from:pair label.to:pair
link_transition link.transition_removed | - | @BATCH label.from:pair label.to:pair
link baseline | @LINK | op:own run:own @LLINK
link_transition baseline | @TRANS | op:own run:own label.from:pair label.to:pair
link reconcile | @LINK | op:own drift:own prior_event:foreign uncertified_from:foreign absent:own @LLINK
link_transition reconcile | @TRANS | op:own drift:own prior_event:foreign uncertified_from:foreign absent:own label.from:pair label.to:pair
page,link,link_transition derived.hidden | - | @BATCH row:own

# Never read remotely (a fact, a take, an ontology or hold key, a claim, coverage, a rename, a summary over a whole stream, a release): the event
# of any of these kinds names a subject, a count or a hash a remote caller may not read, whatever its fields.
fact fact.asserted,fact.revised,fact.adopted,fact.transferred,fact.retracted,fact.superseded,fact.withdrawn,fact.purged,baseline,reconcile,trust.retiered,trust.contested,trust.held,derived.hidden | ! | -
take take.asserted,take.revised,take.resolved,take.unresolved,take.transferred,take.retracted,take.purged,baseline,reconcile,trust.retiered,trust.contested,trust.held,derived.hidden | ! | -
coverage coverage.started,coverage.stopped,coverage.complete,coverage.restored | ! | -
page backfill | ! | -
page page.renamed | ! | -
page trust.retiered#summary | ! | -
page,fact,take,link,link_transition redaction.released | ! | -
`;

const SUBJECT_KINDS = ['page', 'fact', 'take', 'link', 'link_transition', 'coverage'] as const;

/** Adds one field path (`a`, `a.b`, `a[].b`) to a field map. */
function addField(map: Map<string, FieldSpec>, token: string): void {
  const [path, cls] = token.split(':') as [string, string?];
  if (cls === undefined) throw new Error(`belief event table: ${token} has no class (name one: ${path}:own is plain content)`);
  if (!CLASSES.has(cls)) throw new Error(`belief event table: unknown class ${cls} in ${token}`);
  const parts = path.split('.');
  let at = map;
  parts.forEach((part, i) => {
    const list = part.endsWith('[]');
    const name = list ? part.slice(0, -2) : part;
    const last = i === parts.length - 1;
    const have = at.get(name);
    if (last) {
      if (have) throw new Error(`belief event table: ${path} listed twice`);
      at.set(name, { cls: cls as FieldClass, list: false, fields: null });
      return;
    }
    if (have && (have.fields === null || have.list !== list)) throw new Error(`belief event table: ${path} is both a field and an object`);
    const next = have ?? { cls: null, list, fields: new Map<string, FieldSpec>() };
    at.set(name, next);
    at = next.fields!;
  });
}

function fieldsOf(list: string, sets: ReadonlyMap<string, string[]>): Map<string, FieldSpec> {
  const out = new Map<string, FieldSpec>();
  for (const token of list.trim().split(/\s+/)) {
    if (token === '-') continue;
    if (!token.startsWith('@')) { addField(out, token); continue; }
    const set = sets.get(token);
    if (!set) throw new Error(`belief event table: unknown set ${token}`);
    for (const t of set) addField(out, t);
  }
  return out;
}

/** The table text as one shape for each `subject_kind event_type` (with `#summary` on the type of a summary variant). */
export function parseBeliefEventTable(text: string): Map<string, EventShape> {
  const sets = new Map<string, string[]>();
  const shapes = new Map<string, EventShape>();
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('@')) {
      const [name, ...tokens] = line.split(/\s+/) as [string, ...string[]];
      sets.set(name, tokens.flatMap(t => t.startsWith('@') ? sets.get(t) ?? [t] : [t]));
      continue;
    }
    const [head, rawValue, cause, ...extra] = line.split('|').map(s => s.trim()) as [string, string?, string?, ...string[]];
    const hidden = rawValue !== undefined && rawValue.split(/\s+/)[0] === '!';
    const value = hidden ? rawValue!.slice(1).trim() || '-' : rawValue;
    const [kinds, types, ...more] = head.split(/\s+/) as [string, string?, ...string[]];
    if (!types || value === undefined || cause === undefined || extra.length || more.length) throw new Error(`belief event table: malformed row ${line}`);
    for (const kind of kinds.split(',')) {
      if (!(SUBJECT_KINDS as readonly string[]).includes(kind)) throw new Error(`belief event table: unknown subject kind ${kind}`);
      for (const type of types.split(',')) {
        if (shapes.has(`${kind} ${type}`)) throw new Error(`belief event table: ${kind} ${type} listed twice`);
        shapes.set(`${kind} ${type}`, { value: fieldsOf(value, sets), cause: fieldsOf(cause, sets), hidden });
      }
    }
  }
  return shapes;
}

let parsedTable: Map<string, EventShape> | null = null;

/** The fields an event of this kind may carry, or null when the kind is not in the table. A bulk summary is the `#summary` variant. */
export function beliefEventShape(subjectKind: unknown, eventType: unknown, value: unknown): EventShape | null {
  if (typeof subjectKind !== 'string' || typeof eventType !== 'string') return null;
  parsedTable ??= parseBeliefEventTable(BELIEF_EVENT_TABLE);
  const summary = typeof value === 'object' && value !== null && !Array.isArray(value) && (value as Record<string, unknown>).summary === true;
  return parsedTable.get(`${subjectKind} ${eventType}${summary ? '#summary' : ''}`) ?? null;
}

/** The top-level fields of a value that the shape marks as aggregates. */
export function aggregateFields(shape: EventShape): string[] {
  return [...shape.value].filter(([, field]) => field.cls === 'agg').map(([name]) => name);
}
