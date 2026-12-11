/**
 * The bound on the database work one citation scan does (PR 11321: /ship r3 A1, Capy 01M9HSNQR6YM4JG8BW2A7F6JFQ,
 * carbon r16). A remote caller's citation lines can name any number of links; checking each one costs lookups, so:
 *
 *  - Before any lookup, every link a citation line names is charged once per distinct cited page, keyed by its source
 *    and its normalized slug. An `#anchor` names no other page, so 513 links to one page cost one, anchors or not
 *    (verify-1). A bare name with no link syntax is keyed by the same normalization, so it shares a link's key only
 *    when it normalizes to that link's slug; a bare name the resolver maps elsewhere counts apart. A self-link counts (the dry run reads it from a page slug no link can name). The charged set is request-wide:
 *    a write's preparation and its publication recheck share it. Past MAX_CITED_SOURCES_CHECKED targets the scan
 *    refuses `edit_citation_limit`, before the lookup past the bound.
 *  - Each lookup kind (basename probe, live-page probe, alias, page, visibility) runs at most once per key per scan,
 *    its result reused, and at most MAX_CITED_SOURCES_CHECKED distinct keys per scan, whatever the link extractor asks.
 *  - The caller its path exempts (the owner speaking for itself) is asked once, on overflow, and is never refused.
 */
import { OperationError } from '../ops/contract.ts';
import { editError } from './edit-error.ts';
import { extractBodyLinks } from '../link-extraction.ts';
import { normalizeSlug } from '../utils.ts';

/** One remote scan checks at most this many distinct citation sources, and this many distinct link targets. */
export const MAX_CITED_SOURCES_CHECKED = 512;

export interface CitationBudget {
  /** Request-wide: the distinct link targets charged so far. */
  readonly charged: Set<string>;
  /** Per scan: each lookup's result by kind and key, and how many distinct keys each kind ran. */
  readonly memo: Map<string, Promise<unknown>>;
  readonly runs: Map<string, number>;
  readonly exempt: () => Promise<boolean>;
}

/** A scan's budget; `request` shares its charged set and exemption (a publication recheck after its preparation). */
export function newCitationBudget(exempt: () => Promise<boolean>, request?: CitationBudget): CitationBudget {
  let once: Promise<boolean> | undefined;
  return { charged: request?.charged ?? new Set(), memo: new Map(), runs: new Map(), exempt: request?.exempt ?? (() => once ??= exempt()) };
}

export const citationLimit = () => editError('edit_citation_limit',
  `This page cites more than ${MAX_CITED_SOURCES_CHECKED} distinct pages, over the limit one edit of this connection can check.`,
  'Ask the owner to share the cited pages, split the page, or edit it from a connection that can read every page it cites.');

export const isCitationLimit = (error: unknown) => error instanceof OperationError && error.code === 'edit_citation_limit';

async function overflow(budget: CitationBudget): Promise<void> {
  if (!(await budget.exempt())) throw citationLimit();
}

/** Charges `keys` to the request-wide set; past the bound, a caller who is not exempt is refused. */
export async function chargeTargets(budget: CitationBudget | undefined, keys: Iterable<string>): Promise<void> {
  if (!budget) return;
  for (const key of keys) budget.charged.add(key);
  if (budget.charged.size > MAX_CITED_SOURCES_CHECKED) await overflow(budget);
}

/** `run` once per (kind, key) per scan, its result reused; past the bound of distinct keys of one kind, refused first. */
export function lookupOnce<T>(budget: CitationBudget | undefined, kind: string, key: string, run: () => Promise<T>): Promise<T> {
  if (!budget) return run();
  const id = `${kind}\0${key}`;
  let hit = budget.memo.get(id) as Promise<T> | undefined;
  if (!hit) {
    const ran = (budget.runs.get(kind) ?? 0) + 1;
    budget.runs.set(kind, ran);
    hit = (async () => { if (ran > MAX_CITED_SOURCES_CHECKED) await overflow(budget); return run(); })();
    budget.memo.set(id, hit);
  }
  return hit;
}

/** A page slug no link names: the dry run keeps self-links (the real pass looks them up before it drops them) while
 * page-relative hrefs still resolve against the citing page's directory. */
const dryRunSlug = (pageSlug: string) => `${pageSlug.includes('/') ? pageSlug.slice(0, pageSlug.lastIndexOf('/') + 1) : ''}\u0000citation-dry-run`;
const NO_LOOKUP = { resolve: async () => null, resolveBasenameMatches: async () => [] as string[] };

/** The distinct pages a citation line links to, read with no database lookup: one key per link span (source and
 * normalized slug; the extractor already drops an `#anchor`). `keep` drops the spans the real pass does not read either. */
export async function citationTargetKeys(sourceId: string, pageSlug: string, text: string,
  keep: (link: { pass: number; index: number }) => boolean): Promise<Set<string>> {
  const spans = new Map<number, string>();
  for (const link of (await extractBodyLinks(dryRunSlug(pageSlug), text, 'note', NO_LOOKUP)).links) {
    if (spans.has(link.index) || !keep(link)) continue;
    spans.set(link.index, `${link.candidate.targetSourceId ?? sourceId}\0${normalizeSlug(link.candidate.targetSlug)}`);
  }
  return new Set(spans.values());
}
