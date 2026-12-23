/** gbrain#13603: the exclusions in `extract-conversation-facts`: an excluded page is left out, counted and recorded, and the run goes on. */
import { withAISendCheck } from '../ai/invocation-guard.ts';
import type { MatchedMessage } from '../conversation-parser/types.ts';
import { runLlmFallback, type RunLlmFallbackOpts } from '../conversation-parser/llm-fallback.ts';
import { clearRecordedSkipSql } from '../engine-sql/derived-coverage.ts';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { PageHeldError } from './conversation-window-extract.ts';
import { recordFactsSkip } from './durable-coverage.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { pageSendCheck, type FactsSendCheck } from './exclusions.ts';

export { loadConversationExclusions } from '../cycle/conversation-exclusions.ts';
export { CHANGE_EXCLUSIONS } from '../cycle/transcript-discovery.ts';

interface PageRun {
  engine: BrainEngine;
  sourceId: string;
  dryRun: boolean;
  maySend: (page: Page) => FactsSendCheck;
  parsedInput: WeakMap<Page, string>;
  result: { pages_skipped_excluded?: number };
}

const PIPELINE = 'conversation_facts';

export function storedPageCheck(run: PageRun, page: Page): FactsSendCheck {
  return pageSendCheck(run.engine, run.sourceId, { slug: page.slug, type: page.type, title: page.title, frontmatter: page.frontmatter,
    texts: [...(isSegmentedPage(page) ? [] : [page.compiled_truth ?? '', page.timeline ?? '']), run.parsedInput.get(page) ?? ''],
    ...(isSegmentedPage(page) ? { unchanged: isSegmentedPage, revision: page.knowledge_revision } : {}) }); // its text is only in the stored page
}

/** Throws PageHeldError when the page may not be sent; an earlier skip record goes when it may. */
export async function admitPage(run: PageRun, page: Page, opts: { clearRecord?: boolean } = {}): Promise<void> {
  const decision = await run.maySend(page)();
  if (decision !== 'send') throw new PageHeldError(page.slug, decision);
  if (opts.clearRecord) await clearRecordedSkipSql(run.engine, Number(page.id), PIPELINE);
}

/** The parser's model fallback. It sends the page piece by piece, so the page is asked about before each piece; one held piece holds the page. */
export async function parseAdmittedPage(run: PageRun, page: Page, opts: RunLlmFallbackOpts): Promise<MatchedMessage[] | null> {
  await admitPage(run, page);
  return withAISendCheck(() => admitPage(run, page), () => runLlmFallback({ ...opts,
    propagateError: error => error instanceof PageHeldError || opts.propagateError?.(error) === true }));
}

/** Counts and records an excluded page; every other error stays an error. */
export async function skipExcludedPage(run: PageRun, error: unknown): Promise<{ newEndIso: null }> {
  if (!(error instanceof PageHeldError) || error.hold !== 'excluded_conversation') throw error;
  run.result.pages_skipped_excluded = (run.result.pages_skipped_excluded ?? 0) + 1;
  if (!run.dryRun) await recordFactsSkip(run.engine, run.sourceId, error.slug, error.hold, PIPELINE);
  return { newEndIso: null };
}

export async function withoutExcludedPages(run: PageRun, pages: Page[]): Promise<Page[]> {
  const kept: Page[] = [];
  for (const page of pages) {
    if (await run.maySend(page)() === 'excluded_conversation') await skipExcludedPage(run, new PageHeldError(page.slug, 'excluded_conversation'));
    else kept.push(page);
  }
  return kept;
}
