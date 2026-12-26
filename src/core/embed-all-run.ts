/**
 * One `gbrain embed --all` run (#13396). The run used to read a single list of the 100,000 most recently changed pages,
 * report success, and start from the top of the same list the next time. It now walks every page, and saves when it
 * began (engine-sql/embed-all-run.ts), so a stopped run goes on with the pages that are not done yet: a page is done
 * when every chunk of its current text was embedded for the current model since that start. After a finished run the
 * next `--all` embeds every page again, as does a run for another model, dimension or source, or one started with
 * --start-over. The record is dropped by the checkpoint purge seven days after the run's last batch.
 *
 * Nobody pays twice for one request. A request is answered by any run that began after it was made (`askedAt`), so a
 * repeated job goes on with its own run or finds it finished, and an approval for the rest of a run (`continueRun`)
 * never starts another one.
 */
import type { BrainEngine } from './engine.ts';
import type { Page } from './types.ts';
import { resolveProvenanceStamp, stampIfPageProvenanceComplete } from './embed-stale.ts';
import { splitEmbeddingSignature } from './embedding-invalidation.ts';
import { embeddingWriteTarget } from './page-state/projections.ts';
import { shellQuote } from './shell-quote.ts';
import {
  countEmbedAllPages, finishEmbedAllMark, readEmbedAllDone, readEmbedAllMark, startEmbedAllMark, touchEmbedAllMark,
  type EmbedAllMark, type EmbedAllPageState,
} from './engine-sql/embed-all-run.ts';

export type { EmbedAllMark } from './engine-sql/embed-all-run.ts';

const LIST_PAGES = 500;
/** A page edited behind the walk is picked up by another pass; one that keeps changing is left for the next run. */
const MAX_PASSES = 3;

const scopeOf = (sourceId: string | undefined): string => !sourceId ? 'every-source' : `source:${sourceId}`;

/** What the user asked for; times are the database's. */
export interface EmbedAllAsk {
  /** When: at the price question, or when the job was queued. */
  askedAt?: string;
  startOver?: boolean;
  /** The start of the run whose rest the user approved paying for. */
  continueRun?: string;
  /** Told the start of the run that answers this, before anything is sent: every command that resumes it names that start. */
  onRun?: (startedAt: string) => void;
}

/** The arguments of `gbrain embed` that go on with the run begun at `startedAt`, and never begin another one. */
export function embedAllContinueArgs(args: readonly string[], startedAt: string): string[] {
  const kept = args.filter((a, i) => a !== '--start-over' && a !== '--continue-run' && args[i - 1] !== '--continue-run');
  kept.splice(kept.indexOf('--all') + 1, 0, '--continue-run', startedAt);
  return kept;
}

/** Nothing was sent to the provider, and asking again without a change would end the same way. */
export class EmbedAllRefused extends Error {}

const began = (mark: EmbedAllMark): string => mark.startedAt.replace(/\.\d+/, '');

/** The run this command would go on with, and its pages by state; null when it starts from the beginning. */
export async function savedEmbedAllRun(engine: BrainEngine, opts: { sourceId?: string; signature: string | null; continueRun?: string }): Promise<{ mark: EmbedAllMark; note: string; left: number } | null> {
  if (engine.capabilities?.has('raw_sql') === false) return null;
  const mark = await readEmbedAllMark(engine, scopeOf(opts.sourceId));
  if (!mark || mark.signature !== opts.signature || mark.column !== (await embeddingWriteTarget(engine)).column.name) return null;
  if (mark.finishedAt) return mark.startedAt === opts.continueRun ? { mark, left: 0, note: `was approved for the rest of the embed --all run that began ${began(mark)}, which has finished: nothing is left to embed` } : null;
  const pages = await countEmbedAllPages(engine, mark, opts.sourceId || undefined);
  return { mark, left: pages.left ?? 0, note: `continues the embed --all run that began ${began(mark)}: ${pages.done ?? 0} page(s) done, ${pages.left ?? 0} left (--start-over embeds every page again)` };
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
  /** The vector column the brain switched to during the run, which stopped it. */
  column_moved_to?: string;
  /** With pages left: the command that goes on with this run and this scope only. */
  continue_command?: string;
  /** With pages left: the command for pages without a vector in this scope. */
  stale_command?: string;
}

export class EmbedAllRun {
  private readonly tried = new Map<number, number>();
  /** The pages by state after the last pass; on a brain of 800,000 pages one count takes about 20 seconds. */
  private counted: Partial<Record<EmbedAllPageState, number>> = {};
  /** The vector column pages are being written to since it changed under the run. */
  private movedTo: string | undefined;
  private constructor(private readonly engine: BrainEngine, private readonly sourceId: string | undefined, private readonly mark: EmbedAllMark | null,
    private readonly dryRun: boolean, readonly note: string | null, readonly total: number) {}

  /** Go on with a saved run or start one. The caller holds the backfill locks. A dry run reads the saved start and writes nothing. */
  static async begin(engine: BrainEngine, opts: { sourceId?: string; signature: string | null; dryRun: boolean; ask?: EmbedAllAsk }): Promise<EmbedAllRun> {
    const { askedAt, startOver, continueRun } = opts.ask ?? {};
    const sourceId = opts.sourceId || undefined;
    if (opts.dryRun) {
      const saved = startOver ? null : await savedEmbedAllRun(engine, opts);
      return new EmbedAllRun(engine, sourceId, saved?.mark ?? null, true, saved?.note ?? null, saved?.left ?? 0);
    }
    const { column } = await embeddingWriteTarget(engine);
    // The legacy column has its own check before this one (EmbeddingDimMismatchError).
    const dims = opts.signature === null ? null : splitEmbeddingSignature(opts.signature).dims;
    if (column.name !== 'embedding' && dims !== null && column.dimensions !== dims) {
      throw new EmbedAllRefused(`The active vector column ${column.name} holds ${column.dimensions} dimensions and the configured model returns ${dims}, so no vector could be stored. Nothing was sent to the provider. Make the two match, then run gbrain embed --all again.`);
    }
    const last = await readEmbedAllMark(engine, scopeOf(sourceId));
    const mine = last?.signature === opts.signature && last?.column === column.name ? last : null;
    if (continueRun !== undefined && mine?.startedAt !== continueRun) {
      throw new EmbedAllRefused('The embed --all run this command was approved to continue was replaced or has expired, so nothing was embedded or paid for. gbrain embed --all --dry-run shows what a new run would embed.');
    }
    const answers = mine !== null && (continueRun !== undefined || (askedAt !== undefined && mine.startedAt > askedAt));
    const goesOn = mine !== null && (answers || (!mine.finishedAt && !startOver));
    const mark = goesOn ? mine : await startEmbedAllMark(engine, scopeOf(sourceId), { signature: opts.signature, column: column.name });
    if (mark) opts.ask?.onRun?.(mark.startedAt);
    const { done = 0, left = 0 } = !mark || mark.finishedAt ? {} : await countEmbedAllPages(engine, mark, sourceId);
    const note = mark?.finishedAt ? `nothing left to embed: the embed --all run that began ${began(mark)} has finished`
      : goesOn && mark ? `continues the embed --all run that began ${began(mark)}: ${done} page(s) done, ${left} left` : null;
    return new EmbedAllRun(engine, sourceId, mark, false, note, left);
  }

  /** Every page of the scope that is not done, by source and slug, without its body. Each version of a page is offered once. */
  async *batches(): AsyncGenerator<Page[]> {
    if (this.mark?.finishedAt) return;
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
          if (this.movedTo) return;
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

  /**
   * Whether nothing more of a segmented page is to be sent, asked under its embedding lease: its rows would go to another
   * column, or it is done. The path that finished it stamps its signature after it released the lease, so the rows decide.
   */
  async sendsNoMore(page: { id: number; slug: string; source_id: string }, column: string): Promise<boolean> {
    if (this.columnMoved(column) || await this.isDone(page.id)) return true;
    const stamp = await resolveProvenanceStamp(this.engine, this.mark?.signature ?? undefined);
    return stamp !== undefined && await stampIfPageProvenanceComplete(this.engine, page.slug, page.source_id, stamp) && this.isDone(page.id);
  }

  /** Whether the brain now writes vectors to another column; the walk then stops, because its count of finished pages no longer holds. */
  columnMoved(column: string): boolean {
    if (this.mark && this.mark.column !== column) this.movedTo = column;
    return this.movedTo !== undefined;
  }

  /** After the walk; `early` when it stopped before the last page. A run with nothing left is finished; one that met an archived source goes on once that is restored or archived pages are gone. */
  async finish(early = false): Promise<EmbedAllOutcome> {
    if (this.mark && (early || this.movedTo)) this.counted = await countEmbedAllPages(this.engine, this.mark, this.sourceId);
    const { done = 0, left = 0, ...leftOut } = this.counted;
    if (this.mark && !this.mark.finishedAt && !early && left === 0 && !leftOut.archived) await finishEmbedAllMark(this.engine, scopeOf(this.sourceId), this.mark.startedAt);
    const source = this.sourceId ? ['--source', this.sourceId] : [];
    const command = (args: string[]): string => ['gbrain', 'embed', ...args, ...source].map(shellQuote).join(' ');
    return {
      pages_done: done, pages_left: left, pages_left_out: leftOut, ...(this.movedTo && { column_moved_to: this.movedTo }),
      ...(left > 0 && { continue_command: command(this.mark ? embedAllContinueArgs(['--all'], this.mark.startedAt) : ['--all']), stale_command: command(['--stale']) }),
    };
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
  if (outcome.column_moved_to) return `the active vector column changed to ${outcome.column_moved_to} during the run, so it stopped with ${outcome.pages_left} page(s) left. ${outcome.stale_command} embeds the pages that have no vector in the new column.`;
  return `${outcome.pages_left} page(s) are not embedded yet (${outcome.pages_done} done). Run ${outcome.continue_command} to continue without paying for the finished pages; `
    + `${outcome.stale_command} also covers pages that have text but no chunks.`;
}
