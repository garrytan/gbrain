/**
 * Which shadow comparisons must match exactly (plan decision 2, review F7): ONE table, so the child, the counters and
 * the report never keep their own lists.
 *
 *   exact          every `exact` member of reads.ts
 *   trigram        findByTitleFuzzy
 *   keyword_title  searchKeyword, searchKeywordChunks, searchTitles, while the Rust ranker is `ts_rank`
 *   membership     searchTakes, searchTakesVector: no source or private marker on a row, so a leak shows only as a different row set
 *   private_ranked searchVector
 *
 * On the first three, EVERY mismatch (a different row set, order only, score only) goes through the stale / inconclusive rule
 * below. On `membership` only a different row set does: the same rows in another order stay a reported ranking difference.
 *
 * The residual privacy limit (the lane owner's rule, shadow S3): ten reads carry no source or private marker, so a privacy leak on
 * them shows only as a plain `diff` (resolveSlugs, resolveSlugWithAlias, getTags, getTimeline, getChunks, findByTitleFuzzy,
 * getStats, countKeywordPages, searchTakes, searchTakesVector; `READS_WITHOUT_PRIVACY_MARKER`). Every unexplained `diff` on them counts
 * (evidence.ts diverged_unexplained_7d), and is never put in an explained bucket. Facts, links, finds and search rows read under
 * `excludePrivate` are not checked by the classifier, so a `diff` on them counts too.
 *
 * THE ONE EXCEPTION (`RANKED_PRIVATE_EXCEPTION`): a `private_ranked` diff under `excludePrivate` whose extra Rust rows ALL passed the
 * per-row privacy check against the primary's policy under the captured caller stays a reported ranking difference (vector
 * and default-ranker membership differences are legitimate, D17). A diff whose extra rows were not all checked (check skipped,
 * failed, moved, or a row with no page identity) counts. Without `excludePrivate` a searchVector difference is reported only.
 *
 * One mismatch is explained instead: `collation_order`. A read whose output is ordered by text (the table below gives
 * each one's text key) answers in the host's collation on a Postgres primary, while Rust follows PGLite's C byte order by
 * design (RUST_ENGINE.md "Exactness hazards"; ICU and glibc hosts sort differently). Same rows in Rust's C order is that,
 * not a divergence and counts as successful coverage (evidence.ts), unless a relation was dirty in the child (then `stale`, `relation_dirty`); any other
 * difference keeps the stale / inconclusive rule.
 */
import type { Classification } from './classify.ts';
import { canonicalJson } from './codec.ts';
import { SHADOW_READ_MEMBERS } from './reads.ts';

/**
 * Bump when classify.ts or this table changes what counts as a match: it starts a new evidence epoch. 3: the shadow
 * privacy, rerun and recall rules (row-identity clearance, the proof that nothing moved, tie-aware recall) replace the
 * ones an epoch of version 2 collected its records under, and those records must not count. 4: the write comparisons keep a per-session obligation of samples (write-compare.ts), so an epoch of version 3 cannot be shown to have recorded every lost sample; a new epoch also lets criterion 11 name writers of an older build. 5: a mismatch while a relation is dirty is `stale` with reason `relation_dirty` (qualifyMismatch) and evidence.ts counts it as neither compared nor privacy-settling, where version 4 made it `inconclusive` and counted it, so a version 4 record can count a read this version would not. Version 5 also books such a mismatch `relation_dirty` before it is tried as `collation_order` (a successful read under version 4), and a stale row no longer counts toward a search arm. 6: a read under the read policy whose privacy check did not judge every extra Rust row is never `stale`, `diff` or `order_diff` (child.ts `judge`; a `relation_dirty` mismatch stays `stale` and settles nothing), where an older version booked it so and settled its privacy question, so an older record can count a private read as settled that this version keeps open. 7: such a read taken while a relation is dirty is `stale` with reason `relation_dirty` also when it is a ranked read whose rows only moved (`order_diff` on searchVector, searchTakes or searchTakesVector), where version 6 booked it `inconclusive` with reason `privacy_check_incomplete`, so a version 6 record can count as an unexplained divergence a read this version does not compare. 8: a sample whose first privacy question was not answered clean stays open after its rerun (`privacy_open`, child.ts `rerunOne`), escaped read options are judged by the policy they ask for, a lagged or dirty read takes no recall sample, and an epoch whose ledger rows may be lost reads missing (evidence-integrity.ts), so a version 7 record can count a read as settled that this version keeps open.
 */
export const SHADOW_COMPARATOR_VERSION = 8;
/** The only keyword ranker Rust has (D5); the status names it so a better default ranker is a visible change. */
export const SHADOW_KEYWORD_RANKER = 'ts_rank' as const;

export type ExactnessArm = 'exact' | 'trigram' | 'keyword_title' | 'membership' | 'private_ranked';

/** The ten reads whose rows carry no source or private marker (see above). */
export const READS_WITHOUT_PRIVACY_MARKER = ['resolveSlugs', 'resolveSlugWithAlias', 'getTags', 'getTimeline', 'getChunks', 'findByTitleFuzzy', 'getStats', 'countKeywordPages', 'searchTakes', 'searchTakesVector'] as const;
/** Printed by the status and the report next to `diverged_unexplained_7d`. */
export const RANKED_PRIVATE_EXCEPTION = 'every unexplained diff counts, on the reads that carry no privacy marker and on the reads made under excludePrivate; the one exception is a ranked vector search under excludePrivate whose extra Rust rows all passed the per-row privacy check, which stays a reported ranking difference';

const SEARCH_ARMS: Readonly<Record<string, ExactnessArm>> = {
  findByTitleFuzzy: 'trigram', searchKeyword: 'keyword_title', searchKeywordChunks: 'keyword_title', searchTitles: 'keyword_title',
  searchTakes: 'membership', searchTakesVector: 'membership', searchVector: 'private_ranked',
};

/** The exactness arm of an operation, or null when its differences are reported and not counted. */
export function exactnessArm(op: string): ExactnessArm | null {
  if (Object.prototype.hasOwnProperty.call(SEARCH_ARMS, op)) return SEARCH_ARMS[op]!;
  return Object.prototype.hasOwnProperty.call(SHADOW_READ_MEMBERS, op) && (SHADOW_READ_MEMBERS as Record<string, string>)[op] === 'exact' ? 'exact' : null;
}

/**
 * A mismatch on an exactness comparison is `stale` only when the child's follower held committed work older than the
 * read that it had not applied yet (`lagged`), or held a dirty relation when it compared (`relation_dirty`: the store is
 * known to differ until a pass repairs it; reason `relation_dirty`, never counted as compared); otherwise it is `inconclusive`.
 * Outside a dirty relation, a read under the read policy whose privacy check did not judge every extra Rust row is never
 * `stale` (child.ts `judge`): it stays `inconclusive`. The original mismatch stays in
 * `mismatch`. Neither is successful coverage. An inconclusive sample gets one stable rerun (child.ts, checks.ts): a rerun
 * that still differs is `diff`, one that matches closes it as unsuccessful, and one that could not run stays unexplained
 * (evidence.ts). Matches, errors and comparisons outside the table pass through unchanged.
 */
export function qualifyMismatch(op: string, c: Classification, lagged: boolean | 'relation_dirty', sample?: ReadSample): Classification {
  const arm = exactnessArm(op);
  if ((c.outcome !== 'diff' && c.outcome !== 'order_diff') || arm === null || ((arm === 'membership' || arm === 'private_ranked') && c.outcome === 'order_diff')) return c;
  // A relation dirty in the child goes first: the store was known to differ, so even rows that sort into C order are not a successful read.
  if (lagged === 'relation_dirty') return { outcome: 'stale', reason: 'relation_dirty', mismatch: c.outcome };
  if (sample && isCollationOrder(op, sample.args, sample.primary, sample.rust)) return { outcome: 'collation_order', mismatch: c.outcome };
  return { outcome: lagged ? 'stale' : 'inconclusive', mismatch: c.outcome };
}

/** One comparison's encoded call arguments and both encoded results. */
export interface ReadSample { args: unknown; primary: unknown; rust: unknown }

type TextKey = (row: unknown) => string[] | null;
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const field = (row: unknown, name: string): string | null => (row && typeof row === 'object' ? str((row as Record<string, unknown>)[name]) : null);

/** The reads ordered by text, each with the text key of one row for these arguments (null: not text-ordered for them). */
const TEXT_ORDERED: Readonly<Record<string, (args: unknown) => TextKey | null>> = {
  // ORDER BY tag
  getTags: () => (row) => { const t = str(row); return t === null ? null : [t]; },
  // PAGE_SORT_SQL.slug: p.slug, p.source_id; the other sorts order by time.
  listPages: (args) => {
    const sorted = Array.isArray(args) && args.some((a) => a && typeof a === 'object' && (a as Record<string, unknown>).sort === 'slug');
    return sorted ? (row) => { const [s, src] = [field(row, 'slug'), field(row, 'source_id')]; return s === null || src === null ? null : [s, src]; } : null;
  },
};

const byBytes = (a: string[], b: string[]): number => {
  for (let i = 0; i < a.length; i++) { const d = Buffer.compare(Buffer.from(a[i]!), Buffer.from(b[i]!)); if (d !== 0) return d; }
  return 0;
};

/**
 * True when Rust's answer is exactly the primary's rows re-sorted by the operation's text key in C byte order (UTF-8
 * bytes, not JavaScript string order) and differs from the primary's own order. Equal answers are matches, never this.
 */
export function isCollationOrder(op: string, args: unknown, primary: unknown, rust: unknown): boolean {
  if (!Object.prototype.hasOwnProperty.call(TEXT_ORDERED, op) || !Array.isArray(primary) || !Array.isArray(rust)) return false;
  const key = TEXT_ORDERED[op]!(args);
  if (!key) return false;
  const keyed = primary.map((row) => ({ row, k: key(row) }));
  if (keyed.some((x) => x.k === null)) return false;
  const sorted = keyed.sort((x, y) => byBytes(x.k!, y.k!)).map((x) => x.row); // Array.prototype.sort is stable
  return canonicalJson(sorted) === canonicalJson(rust) && canonicalJson(primary) !== canonicalJson(rust);
}
