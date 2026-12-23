/**
 * The synopses a page's run had already paid for when the user's spending hook (`spend.hook`) stopped it. The next run
 * uses them instead of paying again, so a page that costs more than a day's limit is finished over several days.
 * They wait on the page's own `page_segment_derivations` row (kind synopsis, occurrence 0: no segment has that id), which
 * goes with the page, with a purge of its text, and once the page is done.
 */
import type { BrainEngine } from './engine.ts';
import { sha256 } from './persistence/digest.ts';
import { spendHookStopIn } from './spend-hook/setting.ts';

const WHOLE_PAGE = 0;
const NO_HASH = new Uint8Array(32);

export class PaidSynopses {
  private readonly used = new Map<string, string>();
  constructor(private readonly earlier: Readonly<Record<string, string>>) {}

  /** `input` is the request as it is sent. A failed `pay` keeps nothing. */
  async get<R extends { kind: string }>(input: unknown, pay: () => Promise<R>): Promise<R | { kind: 'success'; synopsis: string }> {
    const key = sha256(JSON.stringify(input));
    const result = Object.hasOwn(this.earlier, key) ? { kind: 'success' as const, synopsis: this.earlier[key]! } : await pay();
    if (result.kind === 'success') this.used.set(key, (result as { synopsis: string }).synopsis.replaceAll('\0', '').toWellFormed()); // what the database accepts
    return result;
  }
  all(): Record<string, string> { return { ...this.earlier, ...Object.fromEntries(this.used) }; }
}

/** After the page's vectors are saved. A failure here must not repeat that work, so it's only reported. */
export async function dropPaidSynopses(engine: BrainEngine, pageId: number): Promise<void> {
  await engine.retireSegmentDerivations(pageId, [], { kind: 'synopsis' })
    .catch(failed => console.error(`[synopsis] The summaries kept for a stopped run couldn't be removed; the page's next run removes them: ${(failed as Error).message}`));
}

export async function keepingPaidSynopses<T>(engine: BrainEngine, pageId: number, version: number, run: (paid: PaidSynopses) => Promise<T>): Promise<T> {
  const [row] = await engine.readSegmentDerivations(pageId, { kind: 'synopsis', occurrenceIds: [WHOLE_PAGE] });
  const paid = new PaidSynopses((row?.output as { synopses?: Record<string, string> } | null)?.synopses ?? {});
  try {
    return await run(paid);
  } catch (error) {
    const synopses = paid.all();
    if (spendHookStopIn(error) && Object.keys(synopses).length) {
      await engine.upsertSegmentDerivations([{ pageId, kind: 'synopsis', occurrenceId: WHOLE_PAGE, version, segmentSha256: NO_HASH, contextHash: NO_HASH,
        state: 'partial', output: { synopses }, receipt: null }])
        .catch(failed => console.error(`[synopsis] The summaries paid for so far couldn't be kept: ${(failed as Error).message}`));
    }
    throw error;
  }
}
