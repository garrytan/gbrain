/**
 * A remote caller's page of the belief history: the page and link events it may read and no other, judged before the limit and the cursor
 * apply, so a hidden event takes no place in a page, moves no cursor and leaves no trace of itself (the rule of belief/history.ts
 * `remoteVisibleBeliefRows`, and the Rust store's belief_history.rs).
 *
 * The read walks the source's events in chunks. SQL answers the cheap rules of a chunk: the event is a page, link or link transition
 * event recorded as world, and its stream's page is visible now under the slug the event was recorded with (a page renamed since hides the
 * events recorded under its earlier slug). Every fact, take, ontology, hold, claim and coverage event is hidden whatever it carries. The pages an
 * event names are read from the event by the grammar of its writers (belief-history-refs.ts), never by scanning its text: each reference
 * is parsed to exactly one lifetime or one slug, an event that does not parse is hidden, and the lookups for a chunk are one statement for
 * each kind of page, over the distinct pages the chunk names. A lifetime must be open with a live page that passes the floor in a granted
 * source; a link's label names each page by the source and slug it holds now; the slugs of a rename must each name a page of the source
 * that exists now and passes the floor. An event is returned only when it names no subject other than its own: one whose cause names
 * another subject's key (an input of a retier, the key a move came from) or is a bulk summary, a release or a backfill summary is hidden by
 * the table (belief-event-table.ts).
 */
import { remoteReadFloorSql } from '../search/private-visibility.ts';
import { eventRefs, type NamedPages } from './belief-history-refs.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;
type Row = Record<string, unknown>;

/** The events of a chunk are fetched this many at a time: the limit, within these bounds. */
const CHUNK_MIN = 32;
const CHUNK_MAX = 1024;

export interface RemoteHistoryQuery {
  sourceId: string;
  limit: number;
  descending: boolean;
  afterId: number;
  beforeId: number | null;
  grantedSources: readonly string[] | null;
}

async function rows<T>(tx: Raw, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return tx.executeRaw<T>(text, params);
}

/** What the read has learned about the pages events name, kept across the chunks of one read. */
class PageJudge {
  /** The source and slug each lifetime holds now, or null when it is not open with a live page the caller may read in a granted source. */
  private readonly lifetimes = new Map<string, { source: string; slug: string } | null>();
  private readonly slugRefs = new Map<string, boolean>();
  /** Whether the page of a label's `[source, slug]` exists and fails the floor. */
  private readonly slugs = new Map<string, boolean>();
  private incarnations: Set<string> | null = null;
  /** The slugs of the source that name a page that exists now and that the caller may read. */
  private readonly liveSlugs = new Map<string, boolean>();

  constructor(private readonly tx: Raw, private readonly sourceId: string, private readonly granted: readonly string[] | null) {}

  /** The pages of one chunk, looked up with one statement for each kind. */
  async load(chunk: ReadonlyArray<{ row: Row; named: NamedPages }>): Promise<void> {
    const lifetimes = new Set<string>();
    const refs = new Map<string, [string, string]>();
    const own = new Map<string, [string, string]>();
    const live = new Set<string>();
    for (const { named } of chunk) {
      for (const slug of named.liveSlugs) if (!this.liveSlugs.has(slug)) live.add(slug);
      for (const ref of named.refs) {
        if ('lifetime' in ref) { if (!this.lifetimes.has(ref.lifetime)) lifetimes.add(ref.lifetime); continue; }
        const key = `${ref.incarnation}\u0000${ref.slug}`;
        if (!this.slugRefs.has(key)) refs.set(key, [ref.incarnation, ref.slug]);
      }
      for (const { source, slug } of named.labelPages) {
        const key = `${source}\u0000${slug}`;
        if (!this.slugs.has(key)) own.set(key, [source, slug]);
      }
    }
    if (this.granted && this.incarnations === null) {
      const found = await rows<{ incarnation: string }>(this.tx, sqlFragment`SELECT s.incarnation::text AS incarnation FROM sources s WHERE s.id = ANY(${[...this.granted]}::text[])`);
      this.incarnations = new Set(found.map(r => r.incarnation.toLowerCase()));
    }
    if (lifetimes.size) {
      const granted = this.granted ? [...this.granted] : null;
      const open = await rows<{ page_lifetime: string; source_id: string; slug: string }>(this.tx, sqlFragment`SELECT l.page_lifetime::text AS page_lifetime, p.source_id, p.slug
        FROM belief_page_lifetimes l JOIN pages p ON p.source_id = l.source_id AND p.slug = l.slug AND p.deleted_at IS NULL AND (l.page_id IS NULL OR p.id = l.page_id)
        WHERE l.page_lifetime = ANY(${[...lifetimes]}::uuid[]) AND l.ended_at IS NULL AND ${trustedSql(remoteReadFloorSql('p'))}
          AND (${granted}::text[] IS NULL OR p.source_id = ANY(${granted}::text[]))`);
      const seen = new Map(open.map(r => [r.page_lifetime.toLowerCase(), { source: r.source_id, slug: r.slug }] as const));
      for (const lifetime of lifetimes) this.lifetimes.set(lifetime, seen.get(lifetime) ?? null);
    }
    if (refs.size) {
      const pairs = [...refs.values()];
      const hidden = await rows<{ incarnation: string; slug: string }>(this.tx, sqlFragment`SELECT DISTINCT r.incarnation, r.slug
        FROM unnest(${pairs.map(p => p[0])}::text[], ${pairs.map(p => p[1])}::text[]) AS r(incarnation, slug)
        JOIN sources ns ON ns.incarnation::text = r.incarnation JOIN pages np ON np.source_id = ns.id AND np.slug = r.slug
        WHERE NOT ${trustedSql(remoteReadFloorSql('np'))}`);
      const bad = new Set(hidden.map(r => `${r.incarnation}\u0000${r.slug}`));
      for (const key of refs.keys()) this.slugRefs.set(key, bad.has(key));
    }
    if (own.size) {
      const pairs = [...own.values()];
      const hidden = await rows<{ source_id: string; slug: string }>(this.tx, sqlFragment`SELECT DISTINCT r.source_id, r.slug
        FROM unnest(${pairs.map(p => p[0])}::text[], ${pairs.map(p => p[1])}::text[]) AS r(source_id, slug)
        JOIN pages ep ON ep.source_id = r.source_id AND ep.slug = r.slug
        WHERE NOT ${trustedSql(remoteReadFloorSql('ep'))}`);
      const bad = new Set(hidden.map(r => `${r.source_id}\u0000${r.slug}`));
      for (const key of own.keys()) this.slugs.set(key, bad.has(key));
    }
    if (live.size) {
      const found = await rows<{ slug: string }>(this.tx, sqlFragment`SELECT DISTINCT r.slug
        FROM unnest(${[...live]}::text[]) AS r(slug)
        JOIN pages lp ON lp.source_id = ${this.sourceId} AND lp.slug = r.slug AND lp.deleted_at IS NULL
        WHERE ${trustedSql(remoteReadFloorSql('lp'))}`);
      const ok = new Set(found.map(r => r.slug));
      for (const slug of live) this.liveSlugs.set(slug, ok.has(slug));
    }
  }

  /** Whether a label's page is the one its key names there, as it is now: the source and slug the lifetime holds, or the slug of the reference. */
  private labelCurrent({ source, slug, bound }: NamedPages['labelPages'][number]): boolean {
    if ('lifetime' in bound) {
      const now = this.lifetimes.get(bound.lifetime);
      return now != null && now.source === source && now.slug === slug;
    }
    return bound.slug === slug;
  }

  /** Whether every page the event names is one the caller may read. */
  readable(named: NamedPages): boolean {
    for (const label of named.labelPages) {
      if (this.granted && !this.granted.includes(label.source)) return false;
      if (this.slugs.get(`${label.source}\u0000${label.slug}`) === true || !this.labelCurrent(label)) return false;
    }
    for (const ref of named.refs) {
      if ('lifetime' in ref) { if (this.lifetimes.get(ref.lifetime) == null) return false; continue; }
      if (this.incarnations !== null && !this.incarnations.has(ref.incarnation)) return false;
      if (this.slugRefs.get(`${ref.incarnation}\u0000${ref.slug}`) === true) return false;
    }
    return named.liveSlugs.every(slug => this.liveSlugs.get(slug) === true);
  }
}

/**
 * The page of events a remote caller may read. `events(after, before)` is the statement for the source's events with the query's own
 * filters and the given cursors (the columns of a history row plus `stream_visible`); `order` is ASC or DESC.
 */
export async function readRemoteBeliefRows(
  tx: Raw, q: RemoteHistoryQuery, events: (after: number, before: number | null) => SqlFragment,
): Promise<Row[]> {
  if (!(q.limit > 0)) return [];
  const order = trustedSql(q.descending ? 'DESC' : 'ASC');
  const judge = new PageJudge(tx, q.sourceId, q.grantedSources ?? null);
  const size = Math.min(CHUNK_MAX, Math.max(CHUNK_MIN, q.limit));
  const kept: Row[] = [];
  let after = q.afterId;
  let before = q.beforeId;
  for (;;) {
    const chunk = await rows<Row>(tx, sqlFragment`SELECT x.* FROM (${events(after, before)}) x
      WHERE x.visibility = 'world' AND x.subject_kind IN ('page', 'link', 'link_transition') AND COALESCE(x.stream_visible, false)
      ORDER BY x.id ${order} LIMIT ${size}`);
    const parsed = chunk.map(row => ({ row, named: eventRefs(row as never) })).filter((e): e is { row: Row; named: NamedPages } => e.named !== null);
    await judge.load(parsed);
    for (const { row, named } of parsed) {
      if (judge.readable(named)) kept.push(row);
    }
    if (kept.length >= q.limit) return kept.slice(0, q.limit);
    if (chunk.length < size) return kept;
    const last = Number(chunk[chunk.length - 1]!.id);
    if (q.descending) before = last; else after = last;
  }
}
