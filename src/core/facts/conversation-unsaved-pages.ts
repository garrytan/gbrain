/**
 * Stops a conversation extraction whose pages can't be saved. The model has been paid for a page by the time its save fails,
 * so a full disk or a read-only database would let the run pay for every remaining page and keep nothing. After
 * UNSAVED_PAGES_STOP failed saves with no page finished in between, the run ends with `item_failures_systemic`; the same
 * command goes on from there. Only failures that say nothing about the page count (`classifyItemFailure`: transient, not the
 * extraction model's): a page that always fails for its own content must not keep the run from the pages behind it.
 */
import { classifyItemFailure } from '../item-failure.ts';
import { opError, type OperationError } from '../ops/contract.ts';

export const UNSAVED_PAGES_STOP = 5;
const NOT_A_SAVE = new Set(['provider_error', 'lock_stolen', 'aborted', 'budget_exhausted']);

export class UnsavedPages {
  /** Set once the run has to stop. */
  stop: OperationError | null = null;
  private inARow = 0;
  private processed = 0;

  constructor(private readonly result: { pages_processed: number }) {}

  /** Counts one page's failure; returns the error to stop the run with, or null to go on. */
  add(error: unknown): OperationError | null {
    if (error && typeof error === 'object' && 'extractionReason' in error) return this.stop;
    const failure = classifyItemFailure(error);
    if (failure.class !== 'transient' || NOT_A_SAVE.has(failure.code)) return this.stop;
    this.inARow = this.result.pages_processed === this.processed ? this.inARow + 1 : 1;
    this.processed = this.result.pages_processed;
    if (this.inARow >= UNSAVED_PAGES_STOP) {
      this.stop ??= opError('item_failures_systemic', `Stopped: ${this.inARow} conversations in a row could not be saved (${failure.message.slice(0, 300)}).`,
        'Each of them had been read by the model, so going on would have paid for conversations that are not kept. Fix the cause, then run the same command again: finished conversations are not read again.');
    }
    return this.stop;
  }
}
