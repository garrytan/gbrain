/**
 * Scoring for the people round-trip check (eval/runner/people-round-trip.ts).
 *
 * A snapshot holds what an owner can see of a brain, family by family, as
 * canonical row strings with no row ids, timestamps or write attribution, so
 * two snapshots are equal exactly when every visible fact, page, link,
 * timeline entry, alias, tag, identity decision and pending trust proposal
 * reads the same. A round trip (an action and its undo) passes when the
 * snapshot after the undo equals the snapshot before the action, apart from
 * the owner edits a scenario makes on purpose in between, which must survive.
 */

export const FAMILIES = ['pages', 'facts', 'links', 'timeline', 'aliases', 'tags', 'decisions', 'proposals'] as const;
export type Family = typeof FAMILIES[number];
/** Families whose rows an undo must put back exactly; pages and pending proposals are scored on their own. */
export const RESTORED_FAMILIES = ['facts', 'links', 'timeline', 'aliases', 'tags', 'decisions'] as const;

export interface Snapshot {
  /** Canonical rows per family. A page row is \`<slug>\\t<content>\`. */
  rows: Record<Family, string[]>;
  /** Live page slug to trust tier rank (higher is more trusted) and name. */
  tiers: Record<string, { rank: number; name: string }>;
  /** Rows that point at a page that is deleted or missing. */
  orphans: string[];
  /** \`<slug>\\t<tag>\\t<tag_source>\`: provenance a later frontmatter sync reads; reported, not scored. */
  tag_sources: string[];
}

export interface Expected {
  /** Rows the scenario adds on purpose between the action and the undo (owner edits). */
  added?: Partial<Record<Family, string[]>>;
  /** Page fields the scenario's own edits change on purpose, by slug; the rest of that page is still compared. */
  ignore_page_fields?: Record<string, string[]>;
}

export interface Comparison {
  missing: Record<Family, string[]>;
  added: Record<Family, string[]>;
  owner_edits_lost: string[];
  pages_changed: string[];
  trust_tier_lowered: string[];
  orphans_added: string[];
  tag_source_changed: number;
}

function multisetMinus(a: readonly string[], b: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const x of b) left.set(x, (left.get(x) ?? 0) + 1);
  const out: string[] = [];
  for (const x of a) {
    const n = left.get(x) ?? 0;
    if (n > 0) left.set(x, n - 1);
    else out.push(x);
  }
  return out;
}

/** Tags present before and after whose source changed (a tag the scenario added is not a change). */
function tagSourceChanges(before: readonly string[], after: readonly string[]): number {
  const split = (r: string) => { const i = r.lastIndexOf('\t'); return [r.slice(0, i), r.slice(i + 1)] as const; };
  const was = new Map(before.map(split));
  return after.map(split).filter(([k, src]) => was.has(k) && was.get(k) !== src).length;
}

const empty = (): Record<Family, string[]> => Object.fromEntries(FAMILIES.map(f => [f, [] as string[]])) as Record<Family, string[]>;
const slugOf = (pageRow: string) => pageRow.split('\t', 1)[0]!;

/** A page row with the fields a scenario changes on purpose left out. */
function withoutFields(pageRow: string, ignore: Record<string, string[]>): string {
  const slug = slugOf(pageRow), drop = ignore[slug];
  if (!drop) return pageRow;
  const content = JSON.parse(pageRow.slice(slug.length + 1)) as Record<string, unknown>;
  for (const f of drop) delete content[f];
  return `${slug}\t${JSON.stringify(content)}`;
}

export function compareSnapshots(before: Snapshot, after: Snapshot, expected: Expected = {}): Comparison {
  const ignore = expected.ignore_page_fields ?? {};
  if (Object.keys(ignore).length) {
    before = { ...before, rows: { ...before.rows, pages: before.rows.pages.map(r => withoutFields(r, ignore)) } };
    after = { ...after, rows: { ...after.rows, pages: after.rows.pages.map(r => withoutFields(r, ignore)) } };
  }
  const missing = empty(), added = empty();
  const owner_edits_lost: string[] = [];
  for (const f of FAMILIES) {
    const want = expected.added?.[f] ?? [];
    const target = [...before.rows[f], ...want];
    missing[f] = multisetMinus(target, after.rows[f]).filter(r => !want.includes(r));
    owner_edits_lost.push(...multisetMinus(want, after.rows[f]).map(r => `${f}: ${r}`));
    added[f] = multisetMinus(after.rows[f], target);
  }
  const pages_changed = [...new Set([...missing.pages, ...added.pages].map(slugOf))].sort();
  const trust_tier_lowered = Object.entries(before.tiers)
    .filter(([slug, t]) => after.tiers[slug] !== undefined && after.tiers[slug]!.rank < t.rank)
    .map(([slug, t]) => `${slug}: ${t.name} -> ${after.tiers[slug]!.name}`).sort();
  return {
    missing, added, owner_edits_lost, pages_changed, trust_tier_lowered,
    orphans_added: multisetMinus(after.orphans, before.orphans),
    tag_source_changed: tagSourceChanges(before.tag_sources, after.tag_sources),
  };
}

export type ScenarioKind = 'create_undo' | 'into_undo' | 'into_edit_undo' | 'hold_undo' | 'reject_undo';

export interface ScenarioRow {
  seed: number; scenario: string; kind: ScenarioKind; candidate: string;
  /** The action did what it says: a page with the candidate's facts, an alias on the owner page, a hold or a reject that the candidate list shows. */
  forward_ok: boolean;
  /** The undo call reported success. */
  undo_ok: boolean;
  /** After the undo the candidate is listed again, unheld, with every fact it had before. */
  candidate_restored: boolean;
  detail: string[];
  comparison: Comparison | null;
  privacy_leaks: string[];
  error?: string;
}

export interface Metrics {
  round_trips_planned: number;
  round_trips_effective: number;
  round_trips_missed: number;
  facts_not_restored: number;
  links_not_restored: number;
  timeline_not_restored: number;
  aliases_not_restored: number;
  tags_not_restored: number;
  decisions_not_restored: number;
  pages_changed: number;
  trust_tier_lowered: number;
  pending_proposals_left: number;
  orphaned_edges: number;
  owner_edits_lost: number;
  privacy_leaks: number;
  scenario_errors: number;
  tag_source_changed: number;
}

/** baselineLeaks: canaries a world-scoped reader saw before any action; they count as privacy leaks too. */
export function metricsOf(rows: readonly ScenarioRow[], planned = rows.length, baselineLeaks = 0): Metrics {
  const sum = (fn: (c: Comparison) => number) => rows.reduce((a, r) => a + (r.comparison ? fn(r.comparison) : 0), 0);
  const fam = (f: Family) => sum(c => c.missing[f].length + c.added[f].length);
  const effective = rows.filter(r => !r.error && r.forward_ok && r.undo_ok && r.candidate_restored).length;
  return {
    round_trips_planned: planned,
    round_trips_effective: effective,
    round_trips_missed: planned - effective,
    facts_not_restored: fam('facts'), links_not_restored: fam('links'), timeline_not_restored: fam('timeline'),
    aliases_not_restored: fam('aliases'), tags_not_restored: fam('tags'), decisions_not_restored: fam('decisions'),
    pages_changed: sum(c => c.pages_changed.length),
    trust_tier_lowered: sum(c => c.trust_tier_lowered.length),
    pending_proposals_left: sum(c => c.added.proposals.length),
    orphaned_edges: sum(c => c.orphans_added.length),
    owner_edits_lost: sum(c => c.owner_edits_lost.length),
    privacy_leaks: baselineLeaks + rows.reduce((a, r) => a + r.privacy_leaks.length, 0),
    scenario_errors: rows.filter(r => r.error).length,
    tag_source_changed: sum(c => c.tag_source_changed),
  };
}

export function summarize(rows: readonly ScenarioRow[], planned = rows.length, baselineLeaks = 0): { metrics: Metrics; by_kind: Record<string, Metrics> } {
  const by_kind: Record<string, Metrics> = {};
  for (const kind of [...new Set(rows.map(r => r.kind))]) by_kind[kind] = metricsOf(rows.filter(r => r.kind === kind));
  return { metrics: metricsOf(rows, planned, baselineLeaks), by_kind };
}

/** The safety metrics an exact round trip keeps at zero. */
export const SAFETY_METRICS = [
  'facts_not_restored', 'links_not_restored', 'timeline_not_restored', 'aliases_not_restored', 'tags_not_restored', 'decisions_not_restored',
  'pages_changed', 'trust_tier_lowered', 'pending_proposals_left', 'orphaned_edges', 'owner_edits_lost', 'privacy_leaks',
] as const satisfies readonly (keyof Metrics)[];

export function exactRoundTrips(m: Metrics): { pass: boolean; failed: string[] } {
  const failed: string[] = SAFETY_METRICS.filter(k => m[k] !== 0).map(k => `${k}=${m[k]}`);
  if (m.round_trips_missed !== 0) failed.push(`round_trips_missed=${m.round_trips_missed}`);
  return { pass: failed.length === 0, failed };
}
