import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { publishSegmentedPage, segmentText } from './helpers/page-body-fixtures.ts';
import * as caller from '../src/core/facts/conversation-incremental.ts';
const engine = new PGLiteEngine(); const calls: unknown[][] = [];
const result = { pages_considered: 0, pages_processed: 0, pages_skipped: 0, pages_skipped_insufficient_turns: 0, pages_marked_non_extractable: 0, pages_failed: 0, segments_processed: 0, facts_extracted: 0, facts_inserted: 0, orphan_facts_cleaned: 0, fallback_slugify_count: 0, resolution_errors: 0, failed_pages: [] as Array<{ slug: string; error: string }> };
try {
  await engine.connect({}); await engine.initSchema();
  const slug = 'conversations/lock-caller';
  const published = await publishSegmentedPage(engine, slug, [segmentText('No transcript messages exist in this synthetic segment.\n')]);
  const page = await engine.getPage(slug, { sourceId: 'default' }); if (!page) throw new Error('missing fixture page');
  Object.assign(engine, {
    lockPageById: async (...args: unknown[]) => { calls.push(args); },
  });
  const output = await caller.processSegmentedConversationPage({ engine, sourceId: 'default', result, dryRun: false, sleepMs: 0, segmentLimit: 0, factVisibility: 'world' } as never, page as never, { gapMinutes: null, grammar: null });
  console.log(`PART7_LOCK_CAPTURE:${JSON.stringify({ output, result, calls, pageId: published.pageId })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await engine.disconnect().catch(() => {}); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
