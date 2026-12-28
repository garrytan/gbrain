import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as caller from '../src/core/cycle/extract-facts.ts';
const scenario = process.argv[2] ?? 'detach-update';
const e = new PGLiteEngine();
const slug = 'people/fence-caller';
const calls: Record<string, unknown[][]> = {};
const header = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
const fence = (rows: string[]) => `## Facts\n\n<!--- gbrain:facts:begin -->\n${header}\n${rows.join('\n')}\n<!--- gbrain:facts:end -->`;
try {
  await e.connect({}); await e.initSchema();
  const body = scenario === 'detach-update' ? fence([
    '| 2 | Old claim | fact | 1.0 | private | medium | 2026-01-01 |  | caller |  |',
    '| 3 | Match claim | fact | 1.0 | private | high | 2026-01-01 |  | caller | updated |',
  ]) : scenario === 'supersede' ? fence([
    '| 1 | ~~Prior claim~~ | fact | 1.0 | private | medium | 2026-01-01 |  | caller | superseded by #2 |',
    '| 2 | Successor claim | fact | 1.0 | private | medium | 2026-01-01 |  | caller |  |',
  ]) : scenario === 'expire-in-place' ? fence(['| 2 | Stale absent fence claim | fact | 1.0 | private | medium | 2026-01-01 |  | newer-caller |  |']) : fence(['| 2 | Fresh claim | fact | 1.0 | private | medium | 2026-01-01 |  | caller |  |']);
  const p = await e.putPage(slug, { type: 'person', title: 'Fence Caller', compiled_truth: body, timeline: '', frontmatter: {} });
  if (scenario === 'detach-update') await e.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, kind, visibility, row_num, source_markdown_slug)
    VALUES ('default', $1, 'Old claim', 'caller', 'fact', 'private', 1, $1), ('default', $1, 'Match claim', 'caller', 'fact', 'world', 3, $1)`, [slug]);
  else if (scenario === 'supersede') await e.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, kind, visibility, row_num, source_markdown_slug, expired_at)
    VALUES ('default', $1, 'Prior claim', 'caller', 'fact', 'private', 1, $1, now()), ('default', $1, 'Successor claim', 'caller', 'fact', 'private', 2, $1, NULL)`, [slug]);
  else await e.executeRaw(`INSERT INTO facts (source_id, entity_slug, fact, source, kind, visibility, row_num, source_markdown_slug, embedding, embedding_model)
    VALUES ('default', $1, 'Stale absent fence claim', 'caller', 'fact', 'private', 1, $1, ARRAY_FILL(1.0::real, ARRAY[1024])::halfvec, 'synthetic')`, [slug]);
  const request = { id: 'r', request_id: 'r', operation: 'submit_job', source_id: 'default', source_incarnation: 'inc', slug, page_id: p.id,
    principal_kind: 'local_cli', principal_id: 'writer', authority: { version: 1, principal: { kind: 'local_cli', id: 'writer' }, remote: false, sourceId: 'default', sourceIncarnation: 'inc', scopes: ['write'], operations: null, slugPrefixes: null },
    intent: { page_id: p.id, expected_revision: null, embeddings: [] } } as never;
  const intercepted = e as unknown as Record<string, (...args: unknown[]) => unknown>;
  intercepted.readLocalWriterRow = async () => ({ lane: 'cli', revoked_at: null, grant_ceiling: { sourceIds: ['*'], scopes: ['write'], operations: null, slugPrefixes: null } });
  for (const name of ['expireAndDetachFact', 'expireFactInPlace', 'updateFenceFactCells', 'setFactSupersededBy'] as const) {
    const original = intercepted[name].bind(e);
    intercepted[name] = async (...args: unknown[]) => { (calls[name] ??= []).push(args); return original(...args); };
  }
  const output = await (await caller.prepareFenceFactsReconcile(e as never, request, { engine: 'pglite', embedding_disabled: true } as never)).apply(e as never);
  console.log(`PART7_FENCE_CAPTURE:${JSON.stringify({ output, calls })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { await e.disconnect().catch(() => {}); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
