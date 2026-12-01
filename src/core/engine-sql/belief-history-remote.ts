/**
 * A remote caller's page of the belief history: the events it may read and no other, judged before the limit and the cursor apply, so a
 * hidden event takes no place in a page, moves no cursor and leaves no trace of itself (the rule of belief/history.ts
 * `remoteVisibleBeliefRows`, and the Rust store's belief_history.rs).
 *
 * The read walks the source's events in chunks. SQL answers the cheap rules of a chunk (the event and the claim's later events are world,
 * a take's holder is one the caller may read, the stream's page is visible now, a fact has no page lifetime and needs none). The pages an
 * event names are read from the event by the grammar of its writers (belief-history-refs.ts), never by scanning its text: each reference
 * is parsed to exactly one lifetime or one slug, an event that does not parse is hidden, and the lookups for a chunk are one statement for
 * each kind of page, over the distinct pages the chunk names. A lifetime must be open with a live page that passes the floor in a granted
 * source; a slug ref must lie in the incarnation of a granted source and name no page of that incarnation that fails the floor (a page
 * that does not exist hides nothing); a fact's label must name no page that fails the floor, with the pages a bare entity name reads as,
 * and a fact with no page lifetime sits on its own stream's page. A fact or a take that an event names by key in its value or cause (an
 * input of a retier, a replaced or replacing key, the key a move came from) is judged at its own visibility: a fact key must say
 * `world`, its claim must be carried by no private fact event of the source, and its page must pass the floor and not be quarantined;
 * a take key's page must not be quarantined and its newest holder must be one the caller may read.
 */
import { NAME_KEY_PAGE_DIRS } from '../entities/basename-dirs.ts';
import { quarantineFilterFragment } from '../quarantine.ts';
import { remoteReadFloorSql } from '../search/private-visibility.ts';
import { eventRefs, type NamedPages, type NamedSubject, type PageRef } from './belief-history-refs.ts';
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
  takesHolders: readonly string[] | null;
  grantedSources: readonly string[] | null;
}

async function rows<T>(tx: Raw, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return tx.executeRaw<T>(text, params);
}

/** What the read has learned about the pages events name, kept across the chunks of one read. */
class PageJudge {
  private readonly lifetimes = new Map<string, boolean>();
  private readonly slugRefs = new Map<string, boolean>();
  private readonly slugs = new Map<string, boolean>();
  private incarnations: Set<string> | null = null;
  /** The pages named by a fact or take key that are quarantined, by lifetime and by incarnation and slug. */
  private readonly quarantined = new Map<string, boolean>();
  /** The claim fingerprints a private fact event of the source carries, and the newest holder of each take key. */
  private readonly privateClaims = new Map<string, boolean>();
  private readonly holders = new Map<string, string | null>();

  constructor(private readonly tx: Raw, private readonly sourceId: string, private readonly granted: readonly string[] | null,
    private readonly readableHolders: readonly string[]) {}

  private static pageKey(ref: PageRef): string { return 'lifetime' in ref ? `L${ref.lifetime}` : `S${ref.incarnation}\u0000${ref.slug}`; }

  /** The pages of one chunk, looked up with one statement for each kind. */
  async load(chunk: ReadonlyArray<{ row: Row; named: NamedPages }>): Promise<void> {
    const lifetimes = new Set<string>();
    const refs = new Map<string, [string, string]>();
    const own = new Map<string, [string, string]>();
    for (const { row, named } of chunk) {
      for (const ref of named.refs) {
        if ('lifetime' in ref) { if (!this.lifetimes.has(ref.lifetime)) lifetimes.add(ref.lifetime); continue; }
        const key = `${ref.incarnation}\u0000${ref.slug}`;
        if (!this.slugRefs.has(key)) refs.set(key, [ref.incarnation, ref.slug]);
      }
      for (const [source, slug] of this.labelSlugs(row, named)) {
        const key = `${source}\u0000${slug}`;
        if (!this.slugs.has(key)) own.set(key, [source, slug]);
      }
    }
    await this.loadSubjects(chunk.flatMap(({ named }) => named.subjects));
    if (this.granted && this.incarnations === null) {
      const found = await rows<{ incarnation: string }>(this.tx, sqlFragment`SELECT s.incarnation::text AS incarnation FROM sources s WHERE s.id = ANY(${[...this.granted]}::text[])`);
      this.incarnations = new Set(found.map(r => r.incarnation.toLowerCase()));
    }
    if (lifetimes.size) {
      const granted = this.granted ? [...this.granted] : null;
      const open = await rows<{ page_lifetime: string }>(this.tx, sqlFragment`SELECT l.page_lifetime::text AS page_lifetime
        FROM belief_page_lifetimes l JOIN pages p ON p.source_id = l.source_id AND p.slug = l.slug AND p.deleted_at IS NULL AND (l.page_id IS NULL OR p.id = l.page_id)
        WHERE l.page_lifetime = ANY(${[...lifetimes]}::uuid[]) AND l.ended_at IS NULL AND ${trustedSql(remoteReadFloorSql('p'))}
          AND (${granted}::text[] IS NULL OR p.source_id = ANY(${granted}::text[]))`);
      const seen = new Set(open.map(r => r.page_lifetime.toLowerCase()));
      for (const lifetime of lifetimes) this.lifetimes.set(lifetime, seen.has(lifetime));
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
  }

  /** The quarantine, private claims and take holders of the facts and takes one chunk names by key. */
  private async loadSubjects(subjects: readonly NamedSubject[]): Promise<void> {
    const lifetimes = new Set<string>();
    const slugRefs = new Map<string, [string, string]>();
    const claims = new Set<string>();
    const takes = new Set<string>();
    for (const subject of subjects) {
      const key = PageJudge.pageKey(subject.page);
      if (!this.quarantined.has(key)) {
        if ('lifetime' in subject.page) lifetimes.add(subject.page.lifetime);
        else slugRefs.set(key, [subject.page.incarnation, subject.page.slug]);
      }
      if (subject.kind === 'fact' && !this.privateClaims.has(subject.fingerprint)) claims.add(subject.fingerprint);
      if (subject.kind === 'take' && !this.holders.has(subject.key)) takes.add(subject.key);
    }
    if (lifetimes.size) {
      const found = await rows<{ page_lifetime: string }>(this.tx, sqlFragment`SELECT l.page_lifetime::text AS page_lifetime
        FROM belief_page_lifetimes l JOIN pages p ON p.source_id = l.source_id AND p.slug = l.slug AND p.deleted_at IS NULL AND (l.page_id IS NULL OR p.id = l.page_id)
        WHERE l.page_lifetime = ANY(${[...lifetimes]}::uuid[]) AND l.ended_at IS NULL AND NOT ${trustedSql(quarantineFilterFragment('p'))}`);
      const bad = new Set(found.map(r => r.page_lifetime.toLowerCase()));
      for (const lifetime of lifetimes) this.quarantined.set(`L${lifetime}`, bad.has(lifetime));
    }
    if (slugRefs.size) {
      const pairs = [...slugRefs.values()];
      const found = await rows<{ incarnation: string; slug: string }>(this.tx, sqlFragment`SELECT DISTINCT r.incarnation, r.slug
        FROM unnest(${pairs.map(p => p[0])}::text[], ${pairs.map(p => p[1])}::text[]) AS r(incarnation, slug)
        JOIN sources ns ON ns.incarnation::text = r.incarnation JOIN pages np ON np.source_id = ns.id AND np.slug = r.slug
        WHERE NOT ${trustedSql(quarantineFilterFragment('np'))}`);
      const bad = new Set(found.map(r => `${r.incarnation}\u0000${r.slug}`));
      for (const [key, [incarnation, slug]] of slugRefs) this.quarantined.set(key, bad.has(`${incarnation}\u0000${slug}`));
    }
    if (claims.size) {
      const found = await rows<{ claim_fp: string }>(this.tx, sqlFragment`SELECT DISTINCT v.claim_fp FROM belief_events v
        WHERE v.source_id = ${this.sourceId} AND v.source_incarnation = (SELECT s.incarnation FROM sources s WHERE s.id = ${this.sourceId})
          AND v.subject_kind = 'fact' AND v.visibility = 'private' AND v.claim_fp = ANY(${[...claims]}::text[])`);
      const bad = new Set(found.map(r => r.claim_fp));
      for (const claim of claims) this.privateClaims.set(claim, bad.has(claim));
    }
    if (takes.size) {
      const found = await rows<{ subject_key: string; holder: string | null }>(this.tx, sqlFragment`SELECT k.subject_key,
          (SELECT t.value->>'holder' FROM belief_events t WHERE t.source_id = ${this.sourceId}
            AND t.source_incarnation = (SELECT s.incarnation FROM sources s WHERE s.id = ${this.sourceId})
            AND t.subject_kind = 'take' AND t.subject_key = k.subject_key AND t.value->>'holder' IS NOT NULL ORDER BY t.id DESC LIMIT 1) AS holder
        FROM unnest(${[...takes]}::text[]) AS k(subject_key)`);
      for (const r of found) this.holders.set(r.subject_key, r.holder);
    }
  }

  /** The `[source, slug]` pages the event's label names (and the page of its own stream when a fact has no page lifetime). */
  private labelSlugs(row: Row, named: NamedPages): Array<[string, string]> {
    const out: Array<[string, string]> = [];
    if (row.subject_kind === 'fact' && row.page_lifetime == null) out.push([this.sourceId, String(row.slug)]);
    for (const slug of named.ownSlugs) out.push([this.sourceId, slug]);
    if (named.entitySlug !== null && !named.entitySlug.includes('/')) for (const dir of NAME_KEY_PAGE_DIRS) out.push([this.sourceId, `${dir}/${named.entitySlug}`]);
    for (const [source, slug] of named.labelPages) out.push([source, slug]);
    return out;
  }

  /** Whether every page the event names is one the caller may read. */
  readable(row: Row, named: NamedPages): boolean {
    for (const [source] of named.labelPages) if (this.granted && !this.granted.includes(source)) return false;
    for (const [source, slug] of this.labelSlugs(row, named)) if (this.slugs.get(`${source}\u0000${slug}`) === true) return false;
    for (const ref of named.refs) {
      if ('lifetime' in ref) { if (this.lifetimes.get(ref.lifetime) !== true) return false; continue; }
      if (this.incarnations !== null && !this.incarnations.has(ref.incarnation)) return false;
      if (this.slugRefs.get(`${ref.incarnation}\u0000${ref.slug}`) === true) return false;
    }
    return named.subjects.every(subject => this.subjectReadable(subject));
  }

  /** A fact or a take named by key, judged at its own visibility (the header). A subject the lookups did not reach is not readable. */
  private subjectReadable(subject: NamedSubject): boolean {
    if (this.quarantined.get(PageJudge.pageKey(subject.page)) !== false) return false;
    if (subject.kind === 'fact') return subject.visibility === 'world' && this.privateClaims.get(subject.fingerprint) === false;
    const holder = this.holders.get(subject.key);
    return typeof holder === 'string' && this.readableHolders.includes(holder);
  }
}

/**
 * The page of events a remote caller may read. `events(after, before)` is the statement for the source's events with the query's own
 * filters and the given cursors (the columns of a history row plus the visibility facts); `order` is ASC or DESC.
 */
export async function readRemoteBeliefRows(
  tx: Raw, q: RemoteHistoryQuery, events: (after: number, before: number | null) => SqlFragment,
): Promise<Row[]> {
  if (!(q.limit > 0)) return [];
  const order = trustedSql(q.descending ? 'DESC' : 'ASC');
  const holders = [...(q.takesHolders ?? ['world'])];
  const judge = new PageJudge(tx, q.sourceId, q.grantedSources ?? null, holders);
  const size = Math.min(CHUNK_MAX, Math.max(CHUNK_MIN, q.limit));
  const kept: Row[] = [];
  let after = q.afterId;
  let before = q.beforeId;
  for (;;) {
    const chunk = await rows<Row>(tx, sqlFragment`SELECT x.* FROM (${events(after, before)}) x
      WHERE x.visibility = 'world' AND NOT x.later_private
        AND (x.subject_kind <> 'take' OR (x.take_holder IS NOT NULL AND x.take_holder = ANY(${holders}::text[])))
        AND CASE WHEN x.page_lifetime IS NULL THEN x.subject_kind = 'fact' ELSE COALESCE(x.stream_visible, false) END
      ORDER BY x.id ${order} LIMIT ${size}`);
    const parsed = chunk.map(row => ({ row, named: eventRefs(row as never) })).filter((e): e is { row: Row; named: NamedPages } => e.named !== null);
    await judge.load(parsed);
    for (const { row, named } of parsed) {
      if (judge.readable(row, named)) kept.push(row);
    }
    if (kept.length >= q.limit) return kept.slice(0, q.limit);
    if (chunk.length < size) return kept;
    const last = Number(chunk[chunk.length - 1]!.id);
    if (q.descending) before = last; else after = last;
  }
}
