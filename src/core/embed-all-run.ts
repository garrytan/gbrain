/**
 * One `gbrain embed --all` run (#13396). The run used to read a single list of the 100,000 most recently changed pages,
 * report success, and start from the top of the same list the next time. It now walks every page, and saves when it
 * began (engine-sql/embed-all-run.ts), so a stopped run goes on with the pages that are not done yet: a page is done
 * when every chunk of its current text was embedded for the current model since that start. A finished run forgets its
 * start, so the next `--all` embeds every page again, as does a run for another model, dimension or source, or one
 * started with --start-over. The saved start is dropped by the checkpoint purge seven days after the run's last batch.
 */
import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { embeddingWriteTarget } from './page-state/projections.ts';
import {
  claimEmbedAllMark, countEmbedAllPages, deleteEmbedAllMark, readEmbedAllDone, readEmbedAllMark, touchEmbedAllMark,
  type EmbedAllMark, type EmbedAllPageState,
} from './engine-sql/embed-all-run.ts';

export type { EmbedAllMark } from './engine-sql/embed-all-run.ts';

const LIST_PAGES = 500;
/** A page edited behind the walk is picked up by another pass; one that keeps changing is left for the next run. */
const MAX_PASSES = 3;

const scopeOf = (sourceId: string | undefined): string => sourceId === undefined ? 'every-source' : `source:${sourceId}`;

/** The stopped run this command would go on with, and its pages by state; null when it starts from the beginning. */
export async function savedEmbedAllRun(engine: BrainEngine, opts: { sourceId?: string; signature: string | null }): Promise<{ mark: EmbedAllMark; note: string; left: number } | null> {
  const mark = await readEmbedAllMark(engine, scopeOf(opts.sourceId));
  if (!mark || mark.signature !== opts.signature || mark.column !== (await embeddingWriteTarget(engine)).column.name) return null;
  const pages = await countEmbedAllPages(engine, mark, opts.sourceId);
  return { mark, left: pages.left ?? 0, note: `continues the embed --all run that began ${mark.startedAt.replace(/\.\d+/, '')}: ${pages.done ?? 0} page(s) done, ${pages.left ?? 0} left (--start-over embeds every page again)` };
}

const LEFT_OUT: Record<Exclude<EmbedAllPageState, 'done' | 'left'>, string> = {
  archived: 'in an archived source', embed_skip: 'marked embed_skip', quarantined: 'quarantined',
  held: 'held or at the per-page spend cap (gbrain embed --held --dry-run)', rederiving: 'waiting to be derived again',
};

export interface EmbedAllOutcome {
  pages_done: number;
  /** Pages the run still owes; the saved start stays until this is 0. */
  pages_left: number;
  /** Pages left out on purpose, by reason. */
  pages_left_out: Partial<Record<EmbedAllPageState, number>>;
}

export class EmbedAllRun {
  private readonly tried = new Map<number, number>();
  /** The pages by state after the last pass; on a brain of 800,000 pages one count takes about 20 seconds. */
  private counted: Partial<Record<EmbedAllPageState, number>> = {};
  private constructor(private readonly engine: BrainEngine, private readonly sourceId: string | undefined, private readonly mark: EmbedAllMark | null,
    private readonly dryRun: boolean, readonly note: string | null, readonly total: number) {}

  /** `startOver`: when the user asked for a fresh run (ISO time). A dry run reads the saved start and writes nothing. */
  static async begin(engine: BrainEngine, opts: { sourceId?: string; signature: string | null; dryRun: boolean; startOver?: string }): Promise<EmbedAllRun> {
    const saved = opts.startOver && opts.dryRun ? null : await savedEmbedAllRun(engine, opts);
    const target = { signature: opts.signature, column: (await embeddingWriteTarget(engine)).column.name };
    const mark = opts.dryRun ? saved?.mark ?? null : await claimEmbedAllMark(engine, scopeOf(opts.sourceId), target, opts.startOver ?? null);
    const continued = saved && saved.mark.startedAt === mark?.startedAt ? saved : null;
    const total = continued?.left ?? (mark ? (await countEmbedAllPages(engine, mark, opts.sourceId)).left ?? 0 : 0);
    return new EmbedAllRun(engine, opts.sourceId, mark, opts.dryRun, continued?.note ?? null, total);
  }

  /** Every page of the scope that is not done, by source and slug, without its body. Each version of a page is offered once. */
  async *batches(): AsyncGenerator<Page[]> {
    const sources: Array<string | undefined> = this.sourceId ? [this.sourceId] : (await this.engine.listAllSources({ includeArchived: true }) ?? []).map(s => s.id);
    if (sources.length === 0) sources.push(undefined);
    for (let pass = 0, offered = 1; offered > 0 && pass < MAX_PASSES; pass++) {
      offered = 0;
      for (const sourceId of sources) {
        for (let after: string | undefined; ;) {
          const listed = await this.engine.listPages({ limit: LIST_PAGES, sort: 'slug', omitBodies: true, ...(sourceId && { sourceId }), ...(after !== undefined && { slugAfter: after }) });
          const last = listed.at(-1)?.slug;
          if (last === undefined || last === after) break;
          after = last;
          const done = this.mark ? await readEmbedAllDone(this.engine, this.mark, listed.map(p => p.id)) : new Set<number>();
          const next = listed.filter(page => {
            if (done.has(page.id)) return false;
            const version = page.updated_at?.getTime() ?? 0;
            if (page.id !== undefined && this.tried.get(page.id) === version) return false;
            if (page.id !== undefined) this.tried.set(page.id, version);
            return true;
          });
          if (next.length === 0) continue;
          offered += next.length;
          yield next;
          if (!this.dryRun) await touchEmbedAllMark(this.engine, scopeOf(this.sourceId)).catch(() => {});
        }
      }
      if (!this.mark || this.dryRun) return;
      this.counted = await countEmbedAllPages(this.engine, this.mark, this.sourceId);
      if (!this.counted.left) return;
    }
  }

  /** Whether another path embedded the page for this run's target since the run began; asked under the page's embedding lease. */
  async isDone(pageId: number): Promise<boolean> {
    return this.mark !== null && (await readEmbedAllDone(this.engine, this.mark, [pageId])).has(pageId);
  }

  /** After the walk: with nothing left the run is finished and its saved start is dropped. */
  async finish(): Promise<EmbedAllOutcome> {
    const { done = 0, left = 0, ...leftOut } = this.counted;
    if (this.mark && left === 0) await deleteEmbedAllMark(this.engine, scopeOf(this.sourceId), this.mark.startedAt);
    return { pages_done: done, pages_left: left, pages_left_out: leftOut };
  }
}

/** The stderr lines of a finished walk: pages left out on purpose, then pages the run still owes. */
export function embedAllOutcomeLines(outcome: EmbedAllOutcome): string[] {
  const out = (Object.entries(LEFT_OUT) as Array<[keyof typeof LEFT_OUT, string]>).flatMap(([state, why]) => outcome.pages_left_out[state] ? [`${outcome.pages_left_out[state]} ${why}`] : []);
  return [
    ...(out.length ? [`[embed] left out on purpose: ${out.join('; ')}`] : []),
    ...(outcome.pages_left ? [`[embed] ${embedAllLeftMessage(outcome)}`] : []),
  ];
}

export function embedAllLeftMessage(outcome: EmbedAllOutcome): string {
  return `${outcome.pages_left} page(s) are not embedded yet (${outcome.pages_done} done). Run the same command again to continue without paying for the finished pages; `
    + 'gbrain embed --stale also covers pages that have text but no chunks.';
}
