/**
 * One import or sync embeds many files against one provider. When that provider accepts requests and never answers,
 * each file waited out the whole retry ladder (about 6.5 minutes) before its chunks were queued for
 * `gbrain embed --stale` (#12514), and that command waited the same way (#14823). A run now shares what its requests learned: after `OPEN_AFTER` in a row ran out
 * their deadline, the run stops calling the provider, except one request every `PROBE_EVERY_MS` in case it is back.
 * Any answer, an error status included, closes it. Outside a run nothing changes.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { AITransientError, readProviderFailureSignals } from './ai/errors.ts';

/** The run did not send this request: the provider had stopped answering. */
export class EmbedNotSentError extends AITransientError {}

const OPEN_AFTER = 2;
const PROBE_EVERY_MS = 5 * 60_000;

export class EmbedRunBreaker {
  private expired = 0;
  private probeAt = 0;
  private lastError: unknown;

  /** Throws instead of letting a request start while the provider is not answering. */
  admit(): void {
    if (this.expired < OPEN_AFTER) return;
    if (Date.now() < this.probeAt) {
      throw new EmbedNotSentError(`the embedding provider did not answer the last ${this.expired} requests of this run in time, so it was not called`, this.lastError);
    }
    this.probeAt = Date.now() + PROBE_EVERY_MS;
  }

  /** Records how a request ended; true when retrying it now cannot help. */
  settled(error?: unknown): boolean {
    if (error === undefined || !readProviderFailureSignals(error).names.includes('TimeoutError')) {
      this.expired = 0;
      return false;
    }
    this.expired++;
    this.lastError = error;
    if (this.expired < OPEN_AFTER) return false;
    this.probeAt = Date.now() + PROBE_EVERY_MS;
    return true;
  }
}

const run = new AsyncLocalStorage<EmbedRunBreaker>();

export const embedRunBreaker = (): EmbedRunBreaker | undefined => run.getStore();

/** Runs `fn` with one breaker for every embed inside it; a nested run (a sync's import) shares the outer one. */
export function withEmbedRunBreaker<T>(fn: () => Promise<T>, breaker = run.getStore() ?? new EmbedRunBreaker()): Promise<T> {
  return run.run(breaker, fn);
}
