/**
 * Life Chronicle event identity: same-day disambiguation.
 *
 * `buildChronicleEvent` slugs an event `life/events/<day>-<hash8>` with the
 * hash over who, what and the depth page. Two proposals of one depth page
 * that share who, what and day (two "Call with alice-example" on one day)
 * get the same base slug. Publication resolves each such group here:
 *
 *   - An event's discriminator is its instant (`when`, normalized), `where`
 *     and `kind`, the fields a group's members can differ in.
 *   - One member keeps the bare base slug; every other distinct member gets
 *     `<base>-<hash6>`, the hash over its discriminator. Identical copies
 *     beyond the first get `-2`, `-3`.
 *   - Assignment reads the pages already at the candidate slugs, so it
 *     survives reordering, corrections and re-runs: the member whose
 *     discriminator the base page holds keeps the base slug, a member whose
 *     suffixed slug already exists (live or retired) keeps it, and only then
 *     does the earliest remaining member (by instant, then discriminator)
 *     take a free base slug. A page extracted before disambiguation keeps
 *     its base slug.
 *
 *   - A renamed page keeps its events at the slugs they were written with
 *     (#13022), so a new page at its old slug can propose a slug that is
 *     taken. `separateHeldEventSlugs` gives such a group its own base slug,
 *     `<base>-<hash6>` over the page id, before the rules above run.
 *
 * Ownership, operator protection and retirement stay with publish.ts: an
 * assigned slug is written only when the extractor owns it.
 */
import type { BrainEngine } from '../engine.ts';
import { eventHeldElsewhereSql } from '../engine-sql/rename-derived-bindings.ts';
import { computeContentHash } from '../ingestion/types.ts';
import type { BuiltChronicleEvent } from './publish.ts';

interface EventFields { when?: unknown; where?: unknown; kind?: unknown }

function normalizedWhen(when: unknown): string {
  const text = typeof when === 'string' ? when : when instanceof Date ? when.toISOString() : '';
  const at = Date.parse(text);
  return Number.isNaN(at) ? text : new Date(at).toISOString();
}

/** The fields that tell apart events sharing who, what, depth and day. */
function eventDiscriminator(event: EventFields | null | undefined): string {
  return JSON.stringify([normalizedWhen(event?.when), typeof event?.where === 'string' ? event.where : '', String(event?.kind ?? '')]);
}

function suffixedEventSlug(base: string, discriminator: string): string {
  return `${base}-${computeContentHash(discriminator).slice(0, 6)}`;
}

function discriminatorOf(ev: BuiltChronicleEvent): string {
  return eventDiscriminator(ev.frontmatter.event as EventFields);
}

/**
 * Assign final slugs to one generation. `existing` maps a slug already in the
 * brain (any state) to the discriminator of the event it holds.
 */
export function assignChronicleEventSlugs(events: BuiltChronicleEvent[], existing: Map<string, string>): BuiltChronicleEvent[] {
  const keys = events.map(discriminatorOf);
  const instants = keys.map((key) => Date.parse(JSON.parse(key)[0]) || 0);
  const order = events.map((_, i) => i).sort((a, b) => instants[a] - instants[b] || keys[a].localeCompare(keys[b]));
  const groups = new Map<string, number[]>();
  for (const i of order) groups.set(events[i].slug, [...groups.get(events[i].slug) ?? [], i]);

  const assigned: string[] = [];
  for (const [base, members] of groups) {
    const distinct = [...new Set(members.map((i) => keys[i]))];
    const slugOf = new Map<string, string>();
    const holder = distinct.find((key) => existing.get(base) === key);
    if (holder !== undefined) slugOf.set(holder, base);
    for (const key of distinct) {
      if (!slugOf.has(key) && existing.has(suffixedEventSlug(base, key))) slugOf.set(key, suffixedEventSlug(base, key));
    }
    for (const key of distinct) {
      if (slugOf.has(key)) continue;
      slugOf.set(key, [...slugOf.values()].includes(base) ? suffixedEventSlug(base, key) : base);
    }
    const copies = new Map<string, number>();
    for (const i of members) {
      const slug = slugOf.get(keys[i])!;
      const n = (copies.get(slug) ?? 0) + 1;
      copies.set(slug, n);
      assigned[i] = n === 1 ? slug : `${slug}-${n}`;
    }
  }
  return events.map((ev, i) => (assigned[i] === ev.slug ? ev : { ...ev, slug: assigned[i] }));
}

/** Read the pages at every candidate slug of the generation, then assign. */
export async function resolveChronicleEventSlugs(engine: BrainEngine, sourceId: string,
  events: BuiltChronicleEvent[]): Promise<BuiltChronicleEvent[]> {
  if (events.length === 0) return events;
  const candidates = new Set(events.flatMap((ev) => [ev.slug, suffixedEventSlug(ev.slug, discriminatorOf(ev))]));
  const rows = await engine.executeRaw<{ slug: string; when: string | null; where: string | null; kind: string | null }>(
    `SELECT slug, frontmatter->'event'->>'when' AS "when", frontmatter->'event'->>'where' AS "where", frontmatter->'event'->>'kind' AS kind
       FROM pages WHERE source_id=$1 AND slug = ANY($2::text[])`,
    [sourceId, [...candidates]]);
  return assignChronicleEventSlugs(events, new Map(rows.map((r) => [r.slug, eventDiscriminator(r)])));
}

/**
 * Moves each group of proposals whose slug another page's live event holds onto a base slug of this page's own, and
 * keeps a group there while an event of it is live. An event is another page's when that page's live generation lists
 * it, or (an event from before generations) only that page's ledger does.
 */
export async function separateHeldEventSlugs(engine: BrainEngine, page: { sourceId: string; pageId: number; ownerKey: string },
  events: BuiltChronicleEvent[]): Promise<BuiltChronicleEvent[]> {
  if (events.length === 0) return events;
  const own = (base: string) => suffixedEventSlug(base, `page:${page.pageId}`);
  const slugsOf = (base: string, key: string) => [base, suffixedEventSlug(base, key)];
  const candidates = new Set(events.flatMap((ev) => [...slugsOf(ev.slug, discriminatorOf(ev)), ...slugsOf(own(ev.slug), discriminatorOf(ev))]));
  const rows = await engine.executeRaw<{ slug: string; elsewhere: boolean }>(
    `SELECT p.slug, NOT EXISTS (SELECT 1 FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
           WHERE i.item_key = p.slug AND i.action <> 'retired' AND g.source_id = $1 AND g.kind = 'chronicle_event' AND g.state = 'live' AND g.owner_key = $3)
         AND (${eventHeldElsewhereSql('$1', '$3', 'p.slug')}
           OR (EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.source_id = $1 AND c.page_id <> $4 AND p.slug = ANY(c.event_slugs))
             AND NOT EXISTS (SELECT 1 FROM chronicle_page_state c WHERE c.source_id = $1 AND c.page_id = $4 AND p.slug = ANY(c.event_slugs)))) AS elsewhere
       FROM pages p WHERE p.source_id = $1 AND p.slug = ANY($2::text[]) AND p.type = 'event' AND p.deleted_at IS NULL`,
    [page.sourceId, [...candidates], page.ownerKey, page.pageId]);
  const elsewhere = new Map(rows.map((r) => [r.slug, r.elsewhere]));
  const separate = new Set(events.filter((ev) => slugsOf(ev.slug, discriminatorOf(ev)).some((slug) => elsewhere.get(slug) === true)
    || slugsOf(own(ev.slug), discriminatorOf(ev)).some((slug) => elsewhere.get(slug) === false)).map((ev) => ev.slug));
  return separate.size === 0 ? events : events.map((ev) => (separate.has(ev.slug) ? { ...ev, slug: own(ev.slug) } : ev));
}
