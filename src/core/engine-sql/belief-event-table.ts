/**
 * The belief events a remote caller may read, by an allowlist: for each kind of event (its subject kind and its event type) the table
 * below lists every field its value and its cause may carry, and what each field is. A remote read keeps an event only when its kind
 * is in the table and every value and cause field it carries is listed for that kind; any other event is hidden (fail closed). The
 * Rust store holds the same text (rust/crates/gbrain-store/src/trust/belief_history/table.rs) and test/belief-event-table-parity.test.ts
 * pins the two equal. A writer that emits a new kind or a new field adds it here first (docs/designs/rust-engine/multi-user-server.md,
 * "The pages a belief event names"); test/belief-event-writers-guard.test.ts drives every writer and fails on one the table does not list.
 *
 * Syntax. A line is a comment (`#`), a set (`@NAME field...`, which later lines name as `@NAME`), or an event row
 * `subject_kind event_type[,event_type...] | value fields | cause fields`. A list of `-` is no field: the value is null. A `!` among the
 * value fields marks a kind whose events a remote read never returns (see below). A field is
 * `name:class`, always with its class (a field with none is a table that does not parse: nothing is `own` by default); `a.b` is the
 * field `b` of the object `a`, and `a[].b` the field `b` of each object of the list `a`. An event type that ends in `#summary` is the
 * variant of the event whose value carries `summary: true`. Each class says what the field is derived from, and so what a remote read
 * does with it (test/belief-event-table-classes.test.ts pins that every field has one):
 *
 * - `own`: plain content of the event's own subject, or an operation name, a count of the event itself, an id that is no content (a
 *   publication, a purge request, a hold row): derived from nothing whose visibility the event does not carry; read as it is;
 * - `lifetime`: a page lifetime (a uuid), a page the event names;
 * - `ref`: a page reference (`L:<uuid>` or `S:<incarnation>:<slug>`), a page the event names;
 * - `slug`: a slug in the event's own source, a page the event names; `eslug`: the same, read also as a bare entity name;
 * - `slugs`: a list of such slugs;
 * - `pair`: `[source id, slug]`, a page the event names;
 * - `agg`: an aggregate over other subjects of the page (totals, counts of rows), which commits to rows the caller may not read: a
 *   remote read hides the field and sends hashes over the value without it (belief/history.ts);
 * - `hidden`: a value or hash derived from data whose own visibility the event does not carry (the hash of held text, the hash of
 *   released text): a remote read hides the whole event when the field is present, and so does one keyed by a hold (the `h` key);
 * - `foreign`: a key or hash that names another subject than the event's own (an input of a retier, a replaced or replacing key, the
 *   key a move came from): a remote read hides the whole event when the field is present;
 * - `live`: a slug in the event's own source that must name a page that exists now and that the caller may read (the slugs of a
 *   rename): a slug no page holds, or one a page the caller may not read holds, hides the event.
 *
 * The rule of a remote read is that an event is returned only when it names no subject other than its own: the `foreign` and `hidden`
 * fields, the `!` kinds (a bulk summary, a release, a hold, a fact's contested event, a fact's hidden derived rows) and a fact key that
 * does not say `world` hide the event, whatever the page it lies on. A subject named by key is never judged at its own visibility:
 * an event that names one is not read, so nothing of that subject's privacy has to be re-derived from the event.
 */

export type FieldClass = 'own' | 'lifetime' | 'ref' | 'slug' | 'eslug' | 'slugs' | 'pair' | 'agg' | 'hidden' | 'foreign' | 'live';
const CLASSES: ReadonlySet<string> = new Set(['own', 'lifetime', 'ref', 'slug', 'eslug', 'slugs', 'pair', 'agg', 'hidden', 'foreign', 'live']);

/** One field of a value or a cause: a leaf of a class, or an object (a list of objects when `list`) with fields of its own. */
export interface FieldSpec { cls: FieldClass | null; list: boolean; fields: Map<string, FieldSpec> | null }

/** The fields an event of one kind may carry. */
export interface EventShape { value: Map<string, FieldSpec>; cause: Map<string, FieldSpec>; /** A kind a remote read never returns (the `!` of its row). */ hidden: boolean }

export const BELIEF_EVENT_TABLE = `
# What a batch's cause may carry on any event it writes (the cause its caller gave, and the operation and publication).
@BATCH op:own request:own proposal:own action:own refused:own hold:own guard:own purge_request:own derived_walk:own owner_decision.tier:own owner_decision.via:own owner_decision.action:own owner_decision.by:own
# The value of a subject, as its writer builds it.
@FACT claim_metric:own claim_period:own claim_unit:own claim_value:own confidence:own context:own count:own entity:ref event_type:own fact:own kind:own notability:own valid_from:own valid_until:own value:own
@TAKE active:own claim:own holder:own kind:own resolved_at:own resolved_by:own resolved_outcome:own resolved_quality:own resolved_source:own resolved_unit:own resolved_value:own since_date:own source:own until_date:own weight:own
@LINK origin_field:own link_kind:own resolution_type:own assertion_tense:own context:own
@TRANS date_precision:own line_hash:own
# The pages a subject's label names, and the keys and lifetimes a move or a replacement names (a key of another subject hides the event).
@LFACT row:own label.subject_slug:slug label.entity_slug:eslug
@LTAKE row:own label.slug:slug
@LLINK label.from:pair label.to:pair label.origin:pair
@FROM from_key:foreign from_lifetime:lifetime
@REPLACES replaces:foreign
@REPLACED replaced_by:foreign
@INPUTS inputs[].subject_key:foreign inputs[].event_key:foreign
@REPLAY cause:own request_id:own outcome:own
@RUN op:own run:own row:own
@BACKFILL version:own at_coverage_start:own

fact fact.asserted | @FACT | @BATCH @LFACT @REPLACES @BACKFILL
fact fact.revised | @FACT | @BATCH @LFACT @BACKFILL
fact fact.adopted,fact.transferred | @FACT | @BATCH @LFACT @FROM
fact fact.retracted,fact.superseded,fact.withdrawn,fact.purged | - | @BATCH @LFACT @REPLACED @REPLAY @BACKFILL
take take.asserted | @TAKE | @BATCH @LTAKE @REPLACES @BACKFILL
take take.revised,take.resolved,take.unresolved | @TAKE | @BATCH @LTAKE @BACKFILL
take take.transferred | @TAKE | @BATCH @LTAKE @FROM
take take.retracted,take.purged | - | @BATCH @LTAKE @REPLACED @REPLAY @BACKFILL
link link.asserted,link.revised | @LINK | @BATCH @LLINK
link link.transferred | @LINK | @BATCH @LLINK @FROM
link link.retracted | - | @BATCH @LLINK
link_transition link.transition_added,link.transition_revised | @TRANS | @BATCH label.from:pair label.to:pair
link_transition link.transition_removed | - | @BATCH label.from:pair label.to:pair

page page.published | revision_before:own revision_after:own snapshot:own counts:agg deleted:own | @BATCH @BACKFILL
page page.deleted,page.expired,page.restored,page.reverted,page.merged,page.view_changed,page.visibility_changed | revision_before:own revision_after:own hard:own materialized:own visible:own | @BATCH
page page.renamed | old_slug:live new_slug:live absorbed_lifetime:lifetime | @BATCH
page page.purged | - | @BATCH @REPLAY
page backfill | backfill_complete:own versions:own reasons:own coverage_start:own | op:own purge_epoch:own
page baseline | revision_after:own snapshot:own counts:agg deleted:own | op:own run:own
page reconcile | revision_after:own full_set:own counts:agg deleted:own absent:own | op:own drift:own prior_event:own uncertified_from:own absent:own

fact baseline | @FACT | @RUN label.subject_slug:slug label.entity_slug:eslug
take baseline | @TAKE | @RUN label.slug:slug
link baseline | @LINK | op:own run:own @LLINK
link_transition baseline | @TRANS | op:own run:own label.from:pair label.to:pair
fact reconcile | @FACT | op:own drift:own prior_event:own uncertified_from:own absent:own @LFACT
take reconcile | @TAKE | op:own drift:own prior_event:own uncertified_from:own absent:own @LTAKE
link reconcile | @LINK | op:own drift:own prior_event:own uncertified_from:own absent:own @LLINK
link_transition reconcile | @TRANS | op:own drift:own prior_event:own uncertified_from:own absent:own label.from:pair label.to:pair

# A tier change of one subject, or of a stream's subjects at once (the summary counts every subject of the stream, hidden ones too).
page trust.retiered | from:own to:own | @BATCH @INPUTS
fact trust.retiered | from:own to:own | @BATCH @INPUTS @LFACT
take trust.retiered | from:own to:own | @BATCH @INPUTS @LTAKE
page trust.retiered#summary | ! summary:own subjects:agg to:agg | op:own manifest:own
page,take trust.contested | - | @BATCH
fact trust.contested | ! | @BATCH
fact,take trust.held | ! value_hash:hidden | @BATCH
page,take,link,link_transition derived.hidden | - | @BATCH row:own
fact derived.hidden | ! | @BATCH row:own
page,fact,take,link,link_transition redaction.released | ! releases[].field:own releases[].purge_request:own releases[].released_hash:hidden | op:own released_by:own

coverage coverage.started,coverage.stopped | - | op:own run:own
coverage coverage.complete | - | op:own run:own certified:own pages:own unkeyable_slugs:slugs unbaselined_slugs:slugs
coverage coverage.restored | - | op:own restore_id:own archived_at:own purge_replay:own replays:own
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
