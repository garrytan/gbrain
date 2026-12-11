/**
 * The bound on the database work one citation scan does (PR 11321: /ship r3 A1, Capy 01M9HSNQR6YM4JG8BW2A7F6JFQ,
 * carbon r16). A remote caller's citation lines can name any number of links; checking each one costs lookups, so:
 *
 *  - Before any lookup, every link a citation line names is charged once per distinct spelling: its source and the
 *    slugs the extractor reads from it before any lookup, as written (carbon r17 MUST 1: the lookups key the spelling,
 *    so `[[Members/x]]` and `[[members/x]]` are two). An `#anchor` names no other page, so 513 identical links cost
 *    one, anchors or not (verify-1). A bare name with no link syntax is keyed by its normalized slug, so it shares a
 *    link's key only when the link is spelled as that slug; a bare name the resolver maps elsewhere counts apart. A self-link counts (the dry run reads it from a page slug no link can name). The charged set is request-wide:
 *    a write's preparation and its publication recheck share it. Past MAX_CITED_SOURCES_CHECKED spellings the scan
 *    refuses `edit_citation_limit`, before the lookup past the bound: only that zero-DB count decides the refusal.
 *  - Each lookup kind (basename probe, live-page probe, alias, page, visibility) runs at most once per key per scan,
 *    its result reused, and at most MAX_CITATION_KIND_LOOKUPS distinct keys per scan, whatever the link extractor asks.
 *  - The caller its path exempts (the owner speaking for itself) is asked once, on overflow, and is never refused.
 */
import { OperationError } from '../ops/contract.ts';
import { editError } from './edit-error.ts';
import { extractBodyLinks } from '../link-extraction.ts';
import { normalizeSlug } from '../utils.ts';

/** One remote scan checks at most this many distinct citation sources, and this many distinct link spellings. */
export const MAX_CITED_SOURCES_CHECKED = 512;

/** The hard bound on one lookup kind's distinct keys per scan. A charged spelling costs at most 3 'live' probes (its at
 * most two direct slug forms, then the first basename match, which the probe read live, so the walk stops) and at most
 * 2 'alias' or 'hidden' lookups (its pick, and on the bare fallback the alias of an alias); 'matches' and 'page' cost
 * at most 1. So 512 spellings cost at most 1,536 and 1,024 keys, under this bound: a scan the charge admits never
 * reaches it, and whether a hidden page exists cannot decide a refusal (carbon r17 MUST 1). */
export const MAX_CITATION_KIND_LOOKUPS = MAX_CITED_SOURCES_CHECKED * 4;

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
    hit = (async () => { if (ran > MAX_CITATION_KIND_LOOKUPS) await overflow(budget); return run(); })();
    budget.memo.set(id, hit);
  }
  return hit;
}

/** A page slug no link names: the dry run keeps self-links (the real pass looks them up before it drops them) while
 * page-relative hrefs still resolve against the citing page's directory. */
const dryRunSlug = (pageSlug: string) => `${pageSlug.includes('/') ? pageSlug.slice(0, pageSlug.lastIndexOf('/') + 1) : ''}\u0000citation-dry-run`;
const NO_LOOKUP = { resolve: async () => null, resolveBasenameMatches: async () => [] as string[] };

/** A citation line's links, read with no database lookup (the extractor already drops an `#anchor`): `pages`, one key
 * per link span (source and normalized slug), and `spellings`, one per span's candidates as written, the keys charged.
 * `keep` drops the spans the real pass does not read either. */
export async function citationTargetKeys(sourceId: string, pageSlug: string, text: string,
  keep: (link: { pass: number; index: number }) => boolean): Promise<{ pages: Set<string>; spellings: Set<string> }> {
  const spans = new Map<number, string[]>();
  for (const link of (await extractBodyLinks(dryRunSlug(pageSlug), text, 'note', NO_LOOKUP)).links) {
    if (!keep(link)) continue;
    spans.set(link.index, [...(spans.get(link.index) ?? []), `${link.candidate.targetSourceId ?? sourceId}\0${link.candidate.targetSlug}`]);
  }
  const page = (key: string) => { const at = key.indexOf('\0'); return `${key.slice(0, at)}\0${normalizeSlug(key.slice(at + 1))}`; };
  return { pages: new Set([...spans.values()].map(([first]) => page(first!))), spellings: new Set([...spans.values()].map(keys => keys.join('\n'))) };
}
