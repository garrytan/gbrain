import { withAIInvocationPreflight } from './ai/invocation-guard.ts';
import { EMBED_SKIP_KEY, isEmbedSkipped } from './embed-skip.ts';
import type { BrainEngine } from './engine.ts';

/** Text that was about to be sent is from a page that carries `embed_skip` now, or is gone. Never a failure: keyword search still finds it. */
export class EmbedSkipMarkedError extends Error {
  constructor() { super('The page is marked embed_skip; its text was not sent to the embedding provider.'); this.name = 'EmbedSkipMarkedError'; }
}

export interface PageRef { source_id: string; slug: string }

/**
 * The one way to send text to the embedding provider that may come from a marked page (#13533). The marker can arrive
 * while the caller waits for a lease, a budget or a retry, so `allowed` is asked once before `send` and again before
 * every request the gateway makes inside it: each batch and each retry.
 */
export async function sendIfUnmarked<T>(allowed: () => Promise<boolean>, send: () => Promise<T>): Promise<T> {
  const check = async () => { if (!await allowed()) throw new EmbedSkipMarkedError(); };
  await check();
  return withAIInvocationPreflight(check, send);
}

async function markerOf(engine: Pick<BrainEngine, 'readStoredPageHead'>, { source_id, slug }: PageRef): Promise<'gone' | 'marked' | 'unmarked'> {
  const head = await engine.readStoredPageHead(source_id, slug);
  if (!head) return 'gone';
  return isEmbedSkipped((typeof head.frontmatter === 'string' ? JSON.parse(head.frontmatter) : head.frontmatter) as Record<string, unknown> | null) ? 'marked' : 'unmarked';
}

/** #13533: whether any of `pages` is marked now. Text a phase writes from a marked page goes on pages that are marked too. */
export async function anyPageMarked(engine: Pick<BrainEngine, 'readStoredPageHead'>, pages: readonly PageRef[]): Promise<boolean> {
  for (const page of pages) if (await markerOf(engine, page) === 'marked') return true;
  return false;
}

/**
 * #13533: a write that may not set gate-owned markers (put_page, edit_page, remember) keeps the owner's `embed_skip` of
 * the page it replaces, and a page written from marked `origins` takes the marker over. The size gate's own `oversized`
 * marker is left to the gate.
 */
export async function keepEmbedSkip(engine: Pick<BrainEngine, 'readStoredPageHead'>, frontmatter: Record<string, unknown>,
  stored: Record<string, unknown> | null | undefined, origins: readonly PageRef[] = []): Promise<void> {
  if (isEmbedSkipped(frontmatter)) return;
  const kept = stored?.[EMBED_SKIP_KEY];
  if (isEmbedSkipped(stored) && (kept as { reason?: unknown } | null)?.reason !== 'oversized') { frontmatter[EMBED_SKIP_KEY] = kept; return; }
  if (await anyPageMarked(engine, origins)) frontmatter[EMBED_SKIP_KEY] = true;
}

/** Send text of `pages`: every page must exist without the marker. `missing: 'allow'` is for text that may name no page. */
export async function sendUnmarkedPages<T>(engine: Pick<BrainEngine, 'readStoredPageHead'>, pages: readonly PageRef[], send: () => Promise<T>,
  opts: { missing?: 'allow' } = {}): Promise<T> {
  const distinct = [...new Map(pages.map(page => [`${page.source_id}\0${page.slug}`, page])).values()];
  return sendIfUnmarked(async () => {
    for (const page of distinct) {
      const marker = await markerOf(engine, page);
      if (marker === 'marked' || marker === 'gone' && opts.missing !== 'allow') return false;
    }
    return true;
  }, send);
}
