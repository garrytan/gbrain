import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as caller from '../src/core/facts/conversation-publication.ts';

const scenario = process.argv[2] ?? 'narrow';
const engine = new PGLiteEngine();
const calls: Record<string, unknown[][]> = {};
try {
  await engine.connect({});
  await engine.initSchema();
  const slug = 'conversations/caller-output';
  await engine.putPage(slug, { type: 'conversation', title: 'Caller output', compiled_truth: 'Synthetic conversation body.', timeline: '', frontmatter: {} });
  if (scenario === 'narrow') await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, visibility, source, source_markdown_slug)
    VALUES ('default', 'Alice Example is planning a surprise party', 'fact', 'world', 'cli:extract-conversation-facts:v1', $1)`, [slug]);
  if (scenario === 'outcome') await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, visibility, source, source_markdown_slug)
    VALUES ('default', 'EXTRACTION_COMPLETE', 'fact', 'private', 'cli:extract-conversation-facts:terminal:v2', $1),
           ('default', 'Outcome control', 'fact', 'private', 'cli:extract-conversation-facts:v1', $1)`, [slug]);
  if (scenario === 'move') await engine.executeRaw(`INSERT INTO facts (source_id, fact, kind, visibility, source, source_markdown_slug, source_window)
    VALUES ('default', 'Move control', 'fact', 'private', 'cli:extract-conversation-facts:v1', $1, '{"occurrence_id":1,"window_ordinal":1,"window_text_sha":"old"}')`, [slug]);
  const intercepted = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ['deleteConversationOutcomeRows', 'moveConversationSourceWindows', 'narrowConversationExpiredCopies', 'stampConversationSourceWindows'] as const) {
    const original = intercepted[name].bind(engine);
    intercepted[name] = async (...args: unknown[]) => { (calls[name] ??= []).push(args); return original(...args); };
  }
  const rows = scenario === 'outcome' ? [{ fact: 'EXTRACTION_COMPLETE', kind: 'fact', entity_slug: null, context: null, valid_from: null, valid_until: null,
    source: 'cli:extract-conversation-facts:terminal:v2', source_session: null, confidence: 1, notability: 'low', embedding: null, embedding_model: null }] : [{
    fact: scenario === 'move' ? 'Move control' : 'Alice Example is planning a surprise party', kind: 'fact', entity_slug: null, context: null, valid_from: null, valid_until: null,
    source: 'cli:extract-conversation-facts:v1', source_session: null, confidence: 1, notability: 'medium', embedding: null, embedding_model: null, visibility: 'private',
  }];
  const opts = scenario === 'move' ? { scope: 'window' as const, segments: { windows: [{ occurrence_id: 2, window_ordinal: 1, window_text_sha: 'new' }], moves: [{ from: '1:1:old', to: { occurrence_id: 2, window_ordinal: 1, window_text_sha: 'new' } }], replace: [], live: null } } :
    scenario === 'stamp' ? { scope: 'window' as const, segments: { windows: [{ occurrence_id: 2, window_ordinal: 1, window_text_sha: 'new' }], moves: [], replace: [], live: null } } : { scope: scenario === 'outcome' ? 'window' as const : 'full' as const };
  const output = await caller.publishConversationFacts(engine as never, 'default', slug, rows as never, opts as never);
  console.log(`PART7_PUBLICATION_CAPTURE:${JSON.stringify({ output, calls })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await engine.disconnect().catch(() => {}); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
