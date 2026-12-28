/**
 * The owner's identity decisions (`BrainEngine.listIdentityDecisions` / `applyIdentityDecisions`, migration v325): "same
 * person" and "different people" verdicts on a group of pages, kept by (source_id, slug), and the entity_identities rows
 * a "same" decision materializes (established_by 'dedupe:confirm'). One implementation for both engines; the write runs
 * inside the engine's transaction, so the decision rows and the identity rows change together or not at all.
 *
 * Materializing: every member page that exists (live) and belongs to no identity group gets a row in the decision's
 * entity_id; across a group's "same" decisions, the desired canonical prefers a decision whose canonical sits in the
 * home/default source, then non-connector sources over connector sources, then the newest decision (decided_at, then
 * decision_id), replacing a stale 'dedupe:confirm' canonical while leaving canonical rows written by other actors untouched. A
 * 'dedupe:confirm' row with no "same" decision behind it (the decision was removed or turned into "different") is
 * deleted. Rows any other actor wrote (a hand link) are never touched. A member whose page is missing, or sits in
 * another group, is pending: listIdentityDecisions names it, and the next apply retries it.
 *
 * #13325: a decision keeps the names its pages had when it was made, and its id is a hash of them. Every read here finds
 * the page through slug_rename_history, by the first rename away from the recorded name since the decision (MEMBER_SLUG).
 * An earlier rename moved another page, so a page that takes the freed name later is never taken for the member. Two
 * decisions made under different names can turn out to be about the same pages and disagree: one of them is overruled.
 *
 * The company sweep's links ('dedupe:auto', core/entities/company-auto-link.ts) are written here too, so they change in the
 * same locked transaction as the decisions they depend on. A planned automatic group is written only when every member
 * page still exists at the generation the sweep read and sits in no other group; otherwise it is skipped and the next
 * sweep plans it again. Every apply also removes the automatic groups a decision now covers (a member of a "same"
 * decision, whose confirm takes over, or two members of one "different" decision) and any left with one member, no canonical member or a deleted member.
 *
 * Every apply takes one transaction-scoped advisory lock on Postgres, so applies run one at a time; an apply given the
 * revision of the rows its caller read writes nothing when they changed since (a projection planned from an older read).
 */
import { jsonbParam, type SqlExecutor } from './executor.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import { sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import { privatePagesFilterFragment } from '../search/private-visibility.ts';
import { CONNECTOR_SOURCE_KINDS } from '../persistence/connector-kinds.ts';

export interface IdentityMemberRef { source_id: string; slug: string }
/** since: a rename away from this name up to then moved another page, though this database learned of it after decided_at (the projection sets it). */
export interface IdentityDecisionMember extends IdentityMemberRef { since?: string }
export type IdentityVerdict = 'same' | 'different';

export interface IdentityDecision {
  /** 16 hex characters of sha256 over the sorted "source_id<TAB>slug" member lines. */
  decision_id: string;
  verdict: IdentityVerdict;
  /** Sorted by (source_id, slug). */
  members: IdentityDecisionMember[];
  /** Set when a page was renamed since: `members` in the same order, by the names the pages have now. */
  members_now?: IdentityMemberRef[];
  /** Set when a decision about the same pages, made under other names, counts instead (overruledDecisions). */
  overruled?: true;
  /** The preview group id the owner decided on, when it came from one. */
  group_id: string | null;
  /** The identity group a "same" decision materializes into; null for "different". */
  entity_id: string | null;
  canonical: IdentityMemberRef | null;
  decided_by: string;
  decided_at: string;
  /** 'git': projected from .gbrain/identity/<decision_id>.md in home_source_id; 'database': the row is the record. */
  origin: 'database' | 'git';
  home_source_id: string | null;
  git_blob: string | null;
  /** On a "different" decision: each member's fingerprint (pageFingerprint) when it was recorded; null when none was kept. */
  evidence: string[] | null;
  /** 'never': a database decision built on private or owner-only evidence (gbrain people reject/hold) that no reconcile commits to git. */
  git_export?: 'never' | null;
}

/** page_missing: no live page; unlinked: the page exists and sits in no group (the next apply links it); other_group: it sits in another group. */
export interface PendingIdentityMember extends IdentityMemberRef { decision_id: string; reason: 'page_missing' | 'unlinked' | 'other_group' }

/** A page that moved from `slug` to another name `at`: every name it had, the last one first. */
export interface IdentityRename extends IdentityMemberRef { names: string[]; at: string }

/** renames: the renames away from the names asked for. unsettled: pages are still linked by an overruled decision (the next apply unlinks them). revision: decisionsRevision of the rows read, for an apply that must not overwrite a newer change (expectRevision). */
export interface IdentityDecisionsRead { decisions: IdentityDecision[]; pending: PendingIdentityMember[]; renames: IdentityRename[]; unsettled: boolean; revision: string }

export interface ApplyIdentityDecisionsInput {
  /** Decisions written as given (decided_at defaults to now). */
  upsert?: Array<Omit<IdentityDecision, 'decided_at' | 'evidence' | 'git_export' | 'members_now' | 'overruled'> & { decided_at?: string; evidence?: string[] | null; git_export?: 'never' | null }>;
  /** Decision ids removed. */
  remove?: string[];
  /** decisionsRevision of the rows the caller read; when the rows changed since, nothing is written and the result is stale. */
  expectRevision?: string;
  /** The company sweep's plan: automatic groups to write, and automatic groups (by entity_id) to remove first. */
  auto?: { link: AutoLinkGroup[]; unlink: string[] };
}

export interface AutoLinkGroup {
  entity_id: string;
  canonical_page_id: number;
  members: Array<{ source_id: string; page_id: number; generation: number }>;
}

export interface ApplyIdentityDecisionsResult {
  upserted: number; removed: number; linked: number; unlinked: number; stale?: true;
  /** Automatic groups written, removed, and skipped because a member changed or joined another group since the sweep read it. */
  auto?: { linked: number; unlinked: number; skipped: number };
}

type RevisionRow = Pick<IdentityDecision, 'decision_id' | 'verdict' | 'entity_id' | 'origin' | 'git_blob'> & { stamp: string };

/** A revision of the decision rows: every row's id, verdict, entity, origin, blob, decided_at and members, in id order. */
function decisionsRevision(decisions: readonly RevisionRow[]): string {
  return [...decisions].sort((a, b) => (a.decision_id < b.decision_id ? -1 : a.decision_id > b.decision_id ? 1 : 0))
    .map(d => [d.decision_id, d.verdict, d.entity_id ?? '', d.origin, d.git_blob ?? '', d.stamp].join(':')).join(',');
}

interface DecisionRow extends RevisionRow {
  decision_id: string; verdict: IdentityVerdict; members: unknown; members_now: unknown; group_id: string | null; entity_id: string | null;
  canonical_source_id: string | null; canonical_slug: string | null; decided_by: string; decided_at: string | Date;
  origin: 'database' | 'git'; home_source_id: string | null; git_blob: string | null; evidence: unknown; git_export: 'never' | null;
}

/** The name member `m` of decision `r` has now (a rename row from a name to itself only marks that a second page had it, engine-sql/old-slug-facts.ts); a purged page's is its marker without the hashes of its names, which may not reach a decision file. */
const MEMBER_SLUG = `COALESCE((SELECT regexp_replace(h.new_slug, '^(~purged/[^/]+)/.*$', '\\1') FROM slug_rename_history h
    WHERE h.source_id = m.member->>'source_id' AND h.old_slug = m.member->>'slug' AND h.new_slug <> h.old_slug AND h.created_at >= GREATEST(r.decided_at, (m.member->>'since')::timestamptz)
    ORDER BY h.created_at, h.new_slug LIMIT 1), m.member->>'slug')`;

const STAMP = "extract(epoch FROM r.decided_at)::text || '/' || md5(r.members::text)";

/** `r` joined to its members' pages, for the decisions that count. */
const memberPagesFragment = (overruled: readonly string[]) => sqlFragment`(SELECT * FROM entity_identity_reviews WHERE decision_id <> ALL(${[...overruled]}::text[])) r
  CROSS JOIN LATERAL jsonb_array_elements(r.members) m(member)
  CROSS JOIN LATERAL (SELECT ${trustedSql(MEMBER_SLUG)} AS slug) n
  LEFT JOIN pages p ON p.source_id = m.member->>'source_id' AND p.slug = n.slug AND p.deleted_at IS NULL`;

const desiredCanonicalFragment = (memberPages: SqlFragment) => sqlFragment`SELECT DISTINCT ON (r.entity_id) r.entity_id, p.source_id, p.id AS page_id
  FROM ${memberPages}
  JOIN entity_identities ei ON ei.entity_id = r.entity_id AND ei.source_id = p.source_id AND ei.page_id = p.id
   AND ei.established_by IN ('dedupe:confirm', 'manual')
  LEFT JOIN sources s ON s.id = p.source_id
 WHERE r.verdict = 'same' AND r.entity_id IS NOT NULL AND p.id IS NOT NULL
   AND m.member->>'source_id' = r.canonical_source_id AND m.member->>'slug' = r.canonical_slug
 ORDER BY r.entity_id,
          (p.source_id = COALESCE(r.home_source_id, 'default')) DESC,
          (NOT (COALESCE(s.config->>'kind', '') = ANY(${[...CONNECTOR_SOURCE_KINDS]}::text[]))) DESC,
          r.decided_at DESC,
          r.decision_id`;

const refKey = (m: IdentityMemberRef) => `${m.source_id}\t${m.slug}`;
const AUTOMATIC = 'dedupe:auto:';

const automatic = (d: { decided_by: string }) => Number(d.decided_by.startsWith(AUTOMATIC));

/** Which of two decisions about the same pages counts (the first in this order): the owner's before an automatic link, then the newer one, then "different". */
export const decisionOrder = (a: Pick<IdentityDecision, 'verdict' | 'decided_by' | 'decided_at'>, b: Pick<IdentityDecision, 'verdict' | 'decided_by' | 'decided_at'>) =>
  automatic(a) - automatic(b) || Date.parse(b.decided_at) - Date.parse(a.decided_at) || Number(b.verdict === 'different') - Number(a.verdict === 'different');

/**
 * The decisions that stopped counting because a rename showed another one to be about the same pages (#13325): a "same"
 * two of whose pages a "different" keeps apart, or one of whose pages is marked as not a person, and a "different" whose
 * pages all sit in one "same" (decisionOrder says which counts). Decisions whose pages kept their names are left as they are.
 */
export function overruledDecisions(decisions: ReadonlyArray<Pick<IdentityDecision, 'decision_id' | 'verdict' | 'members' | 'members_now' | 'decided_by' | 'decided_at'>>): Set<string> {
  const overruled = new Set<string>();
  if (!decisions.some(d => d.members_now)) return overruled;
  const counting = new Map<string, Array<{ verdict: IdentityVerdict; renamed: boolean; alone: boolean; pages: Set<string> }>>();
  for (const d of [...decisions].sort(decisionOrder)) {
    const pages = new Set((d.members_now ?? d.members).map(refKey));
    const held = { verdict: d.verdict, renamed: !!d.members_now, alone: d.verdict === 'different' && d.members.length === 1, pages };
    const others = new Set([...pages].flatMap(k => counting.get(k) ?? []));
    if ((pages.size > 1 || held.alone) && [...others].some(o => {
      if (o.verdict === d.verdict || !(o.renamed || held.renamed)) return false;
      const shared = [...pages].filter(k => o.pages.has(k)).length;
      return d.verdict === 'same' ? shared > 1 || o.alone : shared === pages.size;
    })) { overruled.add(d.decision_id); continue; }
    for (const k of pages) counting.set(k, [...counting.get(k) ?? [], held]);
  }
  return overruled;
}

async function readDecisions(exec: Pick<SqlExecutor, 'run'>): Promise<{ decisions: IdentityDecision[]; overruled: string[]; revision: string }> {
  const { rows } = await exec.run<DecisionRow>(sqlFragment`
    SELECT r.decision_id, r.verdict, r.members, r.group_id, r.entity_id, r.canonical_source_id, r.canonical_slug, r.decided_by,
           r.decided_at::text AS decided_at, ${trustedSql(STAMP)} AS stamp, r.origin, r.home_source_id, r.git_blob, r.evidence, r.git_export,
           (SELECT jsonb_agg(jsonb_build_object('source_id', m.member->>'source_id', 'slug', ${trustedSql(MEMBER_SLUG)}) ORDER BY m.ord)
              FROM jsonb_array_elements(r.members) WITH ORDINALITY m(member, ord)) AS members_now
      FROM entity_identity_reviews r
     ORDER BY r.decision_id`);
  const refs = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v) as IdentityDecisionMember[];
  const movedTo = (r: DecisionRow) => {
    const [members, now] = [refs(r.members), refs(r.members_now)];
    return members.some((m, i) => m.slug !== now[i]!.slug) ? { members_now: now } : {};
  };
  const decisions: IdentityDecision[] = rows.map(r => ({
    decision_id: r.decision_id, verdict: r.verdict, members: refs(r.members), ...movedTo(r),
    group_id: r.group_id, entity_id: r.entity_id,
    canonical: r.canonical_source_id && r.canonical_slug ? { source_id: r.canonical_source_id, slug: r.canonical_slug } : null,
    decided_by: r.decided_by, decided_at: String(r.decided_at), origin: r.origin, home_source_id: r.home_source_id, git_blob: r.git_blob,
    evidence: (typeof r.evidence === 'string' ? JSON.parse(r.evidence) : r.evidence ?? null) as string[] | null,
    git_export: r.git_export ?? null,
  }));
  const overruled = overruledDecisions(decisions);
  return { decisions: decisions.map(d => (overruled.has(d.decision_id) ? { ...d, overruled: true as const } : d)), overruled: [...overruled], revision: decisionsRevision(rows) };
}

export async function listIdentityDecisions(exec: LegacyUnscopedRead, renamesOf: ReadonlyArray<IdentityMemberRef> = []): Promise<IdentityDecisionsRead> {
  const { decisions, overruled, revision } = await readDecisions(exec);
  const { rows: pending } = await exec.run<PendingIdentityMember>(sqlFragment`
    SELECT r.decision_id, m.member->>'source_id' AS source_id, n.slug,
           CASE WHEN p.id IS NULL THEN 'page_missing' WHEN x.entity_id IS NULL THEN 'unlinked' ELSE 'other_group' END AS reason
      FROM ${memberPagesFragment(overruled)}
      LEFT JOIN entity_identities x ON x.source_id = p.source_id AND x.page_id = p.id
     WHERE r.verdict = 'same' AND (p.id IS NULL OR x.entity_id IS DISTINCT FROM r.entity_id)
     ORDER BY r.decision_id, 2, 3`);
  const { rows: renames } = renamesOf.length ? await exec.run<IdentityRename>(sqlFragment`
    SELECT h.source_id, h.old_slug AS slug, h.created_at::text AS at,
           h.new_slug || ARRAY(SELECT o.old_slug FROM slug_rename_history o WHERE o.source_id = h.source_id AND o.new_slug = h.new_slug AND o.old_slug <> o.new_slug ORDER BY o.old_slug) AS names
      FROM slug_rename_history h
     WHERE h.new_slug <> h.old_slug AND EXISTS (SELECT 1 FROM unnest(${renamesOf.map(m => m.source_id)}::text[], ${renamesOf.map(m => m.slug)}::text[]) AS n(source_id, slug)
       WHERE n.source_id = h.source_id AND n.slug = h.old_slug)`) : { rows: [] };
  const unsettled = overruled.length > 0 && (await exec.run(sqlFragment`
    SELECT 1 FROM entity_identities ei
     WHERE ei.established_by = 'dedupe:confirm'
       AND ei.entity_id IN (SELECT entity_id FROM entity_identity_reviews WHERE verdict = 'same' AND decision_id = ANY(${overruled}::text[]))
       AND NOT EXISTS (SELECT 1 FROM ${memberPagesFragment(overruled)}
         WHERE r.verdict = 'same' AND r.entity_id = ei.entity_id AND p.id = ei.page_id AND p.source_id = ei.source_id)
     LIMIT 1`)).rows.length > 0;
  return { decisions, renames, unsettled, pending: pending.map(p => ({ decision_id: p.decision_id, source_id: p.source_id, slug: p.slug, reason: p.reason })), revision };
}

/** The members whose page names readers, sits under a folder rule or carries a private label: not every reader may read them. */
export async function listRestrictedIdentityMembers(exec: LegacyUnscopedRead, members: ReadonlyArray<IdentityMemberRef>): Promise<IdentityMemberRef[]> {
  if (!members.length) return [];
  const { rows } = await exec.run<IdentityMemberRef>(sqlFragment`
    SELECT p.source_id, p.slug FROM pages p
      JOIN unnest(${members.map(m => m.source_id)}::text[], ${members.map(m => m.slug)}::text[]) AS t(source_id, slug) ON p.source_id = t.source_id AND p.slug = t.slug
     WHERE NOT ${trustedSql(privatePagesFilterFragment('p'))}`);
  return rows;
}

/** Writes and removes decisions, then reconciles the 'dedupe:confirm' identity rows; the engine runs it in one transaction. */
export async function applyIdentityDecisions(exec: SqlExecutor, input: ApplyIdentityDecisionsInput): Promise<ApplyIdentityDecisionsResult> {
  if (exec.capabilities.transactionAdvisoryLocks) await exec.run(sqlFragment`SELECT pg_advisory_xact_lock(hashtextextended('gbrain:identity-decisions', 0))`);
  if (input.expectRevision !== undefined) {
    const { rows } = await exec.run<RevisionRow>(sqlFragment`
      SELECT r.decision_id, r.verdict, r.entity_id, r.origin, r.git_blob, ${trustedSql(STAMP)} AS stamp FROM entity_identity_reviews r`);
    if (decisionsRevision(rows) !== input.expectRevision) return { upserted: 0, removed: 0, linked: 0, unlinked: 0, stale: true };
  }
  let removed = 0;
  if (input.remove?.length) {
    removed = (await exec.run(sqlFragment`DELETE FROM entity_identity_reviews WHERE decision_id = ANY(${input.remove}::text[]) RETURNING 1`)).rows.length;
  }
  for (const d of input.upsert ?? []) {
    await exec.run(sqlFragment`
      INSERT INTO entity_identity_reviews (decision_id, verdict, members, group_id, entity_id, canonical_source_id, canonical_slug,
                                           decided_by, decided_at, origin, home_source_id, git_blob, evidence, git_export)
      VALUES (${d.decision_id}, ${d.verdict}, ${jsonbParam(d.members)}, ${d.group_id}, ${d.entity_id}, ${d.canonical?.source_id ?? null},
              ${d.canonical?.slug ?? null}, ${d.decided_by}, COALESCE(${d.decided_at ?? null}::timestamptz, now()), ${d.origin},
              ${d.home_source_id}, ${d.git_blob}, ${d.evidence?.length ? jsonbParam(d.evidence) : null}, ${d.git_export ?? null})
      ON CONFLICT (decision_id) DO UPDATE SET
        verdict = EXCLUDED.verdict, members = EXCLUDED.members, group_id = EXCLUDED.group_id, entity_id = EXCLUDED.entity_id,
        canonical_source_id = EXCLUDED.canonical_source_id, canonical_slug = EXCLUDED.canonical_slug,
        decided_by = EXCLUDED.decided_by, decided_at = EXCLUDED.decided_at, origin = EXCLUDED.origin,
        home_source_id = EXCLUDED.home_source_id, git_blob = EXCLUDED.git_blob, evidence = EXCLUDED.evidence, git_export = EXCLUDED.git_export`);
  }
  const memberPages = memberPagesFragment((await readDecisions(exec)).overruled);
  let autoUnlinked = input.auto?.unlink.length
    ? Number((await exec.run<{ n: number | string }>(sqlFragment`
        WITH gone AS (DELETE FROM entity_identities WHERE established_by = 'dedupe:auto' AND entity_id = ANY(${input.auto.unlink}::text[]) RETURNING entity_id)
        SELECT count(DISTINCT entity_id) AS n FROM gone`)).rows[0]?.n ?? 0) : 0;
  autoUnlinked += Number((await exec.run<{ n: number | string }>(sqlFragment`
    WITH decided AS (SELECT r.decision_id, r.verdict, p.id AS page_id FROM ${memberPages} WHERE p.id IS NOT NULL),
     gone AS (DELETE FROM entity_identities ei
     WHERE ei.established_by = 'dedupe:auto'
       AND ei.entity_id IN (
         SELECT a.entity_id FROM decided d JOIN entity_identities a ON a.page_id = d.page_id AND a.established_by = 'dedupe:auto'
          WHERE d.verdict = 'same'
         UNION
         SELECT a.entity_id FROM decided d JOIN entity_identities a ON a.page_id = d.page_id AND a.established_by = 'dedupe:auto'
           JOIN decided o ON o.decision_id = d.decision_id AND o.page_id <> d.page_id
           JOIN entity_identities b ON b.page_id = o.page_id AND b.entity_id = a.entity_id
          WHERE d.verdict = 'different')
     RETURNING ei.entity_id)
    SELECT count(DISTINCT entity_id) AS n FROM gone`)).rows[0]?.n ?? 0);
  const plan = input.auto?.link.flatMap(g => g.members.map(m => ({ ...m, entity_id: g.entity_id, canonical_page_id: g.canonical_page_id }))) ?? [];
  let autoLinked = 0, autoSkipped = 0;
  if (plan.length) {
    const { rows: counts } = await exec.run<{ planned: number | string; ok: number | string; linked: number | string }>(sqlFragment`
      WITH plan AS (
        SELECT * FROM unnest(${plan.map(m => m.entity_id)}::text[], ${plan.map(m => m.source_id)}::text[], ${plan.map(m => m.page_id)}::int[],
                             ${plan.map(m => m.generation)}::bigint[], ${plan.map(m => m.canonical_page_id)}::int[]) AS m(entity_id, source_id, page_id, generation, canonical_page_id)),
      ok AS (
        SELECT pl.entity_id FROM plan pl
          LEFT JOIN pages p ON p.id = pl.page_id AND p.source_id = pl.source_id AND p.generation = pl.generation AND p.deleted_at IS NULL
          LEFT JOIN entity_identities x ON x.source_id = pl.source_id AND x.page_id = pl.page_id AND x.entity_id <> pl.entity_id
         GROUP BY pl.entity_id
        HAVING count(p.id) = count(*) AND count(x.id) = 0),
      ins AS (
        INSERT INTO entity_identities (entity_id, source_id, page_id, confidence, established_by, canonical)
        SELECT pl.entity_id, pl.source_id, pl.page_id, 1.0, 'dedupe:auto', pl.page_id = pl.canonical_page_id FROM plan pl JOIN ok ON ok.entity_id = pl.entity_id
        ON CONFLICT (source_id, page_id) DO NOTHING
        RETURNING entity_id)
      SELECT (SELECT count(DISTINCT entity_id) FROM plan) AS planned, (SELECT count(*) FROM ok) AS ok, (SELECT count(DISTINCT entity_id) FROM ins) AS linked`);
    autoLinked = Number(counts[0]?.linked ?? 0);
    autoSkipped = Number(counts[0]?.planned ?? 0) - Number(counts[0]?.ok ?? 0);
  }
  autoUnlinked += Number((await exec.query<{ n: number | string }>(`
    WITH gone AS (DELETE FROM entity_identities ei
     WHERE ei.established_by = 'dedupe:auto'
       AND ei.entity_id IN (
         SELECT o.entity_id FROM entity_identities o LEFT JOIN pages p ON p.id = o.page_id
          WHERE o.established_by = 'dedupe:auto'
          GROUP BY o.entity_id
         HAVING count(*) < 2 OR NOT bool_or(o.canonical) OR bool_or(p.id IS NULL OR p.deleted_at IS NOT NULL))
     RETURNING ei.entity_id)
    SELECT count(DISTINCT entity_id) AS n FROM gone`)).rows[0]?.n ?? 0);
  const unlinked = (await exec.run(sqlFragment`
    DELETE FROM entity_identities ei
     WHERE ei.established_by = 'dedupe:confirm'
       AND NOT EXISTS (
         SELECT 1 FROM ${memberPages}
          WHERE r.verdict = 'same' AND r.entity_id = ei.entity_id AND p.id = ei.page_id AND p.source_id = ei.source_id)
    RETURNING 1`)).rows.length;
  const linked = (await exec.run(sqlFragment`
    INSERT INTO entity_identities (entity_id, source_id, page_id, confidence, established_by, canonical)
    SELECT DISTINCT ON (p.source_id, p.id) r.entity_id, p.source_id, p.id, 1.0, 'dedupe:confirm', false
      FROM ${memberPages}
     WHERE r.verdict = 'same' AND r.entity_id IS NOT NULL AND p.id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM entity_identities x WHERE x.source_id = p.source_id AND x.page_id = p.id)
     ORDER BY p.source_id, p.id, r.decided_at DESC, r.decision_id
    ON CONFLICT (source_id, page_id) DO NOTHING
    RETURNING 1`)).rows.length;
  const desiredCanonical = desiredCanonicalFragment(memberPages);
  await exec.run(sqlFragment`
    UPDATE entity_identities ei SET canonical = false
      FROM (${desiredCanonical}) c
     WHERE ei.entity_id = c.entity_id AND ei.canonical AND ei.established_by = 'dedupe:confirm'
       AND (ei.source_id <> c.source_id OR ei.page_id <> c.page_id)`);
  await exec.run(sqlFragment`
    UPDATE entity_identities ei SET canonical = true
      FROM (${desiredCanonical}) c
     WHERE ei.entity_id = c.entity_id AND ei.source_id = c.source_id AND ei.page_id = c.page_id
       AND ei.established_by IN ('dedupe:confirm', 'manual') AND NOT ei.canonical
       AND NOT EXISTS (SELECT 1 FROM entity_identities x WHERE x.entity_id = c.entity_id AND x.canonical)`);
  return { upserted: input.upsert?.length ?? 0, removed, linked, unlinked, ...(input.auto ? { auto: { linked: autoLinked, unlinked: autoUnlinked, skipped: autoSkipped } } : {}) };
}
