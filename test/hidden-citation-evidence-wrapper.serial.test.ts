/** Regression: post-delivery citation filtering must preserve producer-shaped transcript wrappers. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withoutHiddenCitationHits } from '../src/core/search/evidence.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import type { SearchResult } from '../src/core/types.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';

const OWNER = 'wrapper-owner';
const HIDDEN = 'notes/wrapper-private-source';
const PARENT = 'conversations/wrapper-parent';
const SECRET = 'canary-wrapper-hidden-citation';
const PUBLIC = 'public wrapper code witness';
const DATE_HEADER = '[observed 2026-12-09] Wrapper parent\n';
const BODY = `${PUBLIC}\n\n\`\`\`ts\nconst publicEvidence = true;\n\`\`\``;

const json = (text: string): unknown => {
  const lines = text.trimEnd().split('\n');
  const notice = lines.findIndex(line => line.trimStart().startsWith('[gbrain'));
  return JSON.parse((notice === -1 ? lines : lines.slice(0, notice)).join('\n'));
};

async function remote(engine: BrainEngine, name: string, params: Record<string, unknown>): Promise<unknown> {
  const out = await dispatchToolCall(engine, name, params, { remote: true, transport: 'stdio', sourceId: 'default' });
  expect(out.isError).not.toBe(true);
  return json(out.content.map(part => part.text).join('\n'));
}

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let pageId: number;

  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({ engine: 'pglite' } as never);
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await addMember(engine, OWNER);
    await setOwner(engine, OWNER);
    __resetPrivateVisibilityCacheForTests();
    await engine.putPage(HIDDEN, {
      type: 'note', title: 'Private source', compiled_truth: 'private source', timeline: '', frontmatter: { readable_by: [OWNER] },
    }, { sourceId: 'default' });
    await engine.putPage(PARENT, {
      type: 'conversation', title: 'Wrapper parent',
      compiled_truth: `${BODY}\n\n- **2026-12-09** | ${HIDDEN} — ${SECRET}`,
      timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, PARENT, [{ chunk_index: 0, chunk_text: BODY, chunk_source: 'compiled_truth' }]);
    const [page] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [PARENT]);
    pageId = page!.id;
    await engine.setConfig('search.evidence_date_header', 'true');
  }, 180_000);

  afterAll(async () => { await close(); });

  test(`post-delivery transcript fences keep public evidence with a date header and nested code fence (${kind})`, async () => {
    // This is exactly the post-delivery shape recall and assemble_evidence pass
    // back into withoutHiddenCitationHits: date header outside producer fence,
    // and four ticks because the delivered body contains a three-tick code block.
    const delivered = `${DATE_HEADER}${BODY}`;
    const wrapped = fenceTranscriptText(delivered, PARENT, true);
    expect(wrapped).toContain('\n````text\n');
    const rows = [{ slug: PARENT, page_id: pageId, title: 'Wrapper parent', chunk_text: wrapped, score: 1 } as SearchResult];

    const remote = await withoutHiddenCitationHits({ engine, remote: true, applyRemoteReadPolicy: true } as never, undefined, rows);
    expect({ rows: remote.length, text: remote[0]?.chunk_text, leaked: JSON.stringify(remote).includes(SECRET) })
      .toEqual({ rows: 1, text: wrapped, leaked: false });

    const owner = await withoutHiddenCitationHits({ engine, remote: false } as never, undefined, rows);
    expect(owner).toEqual(rows);
    expect(owner[0]).toBe(rows[0]);
  }, 180_000);

  test(`assemble_evidence retains producer-shaped public transcript blocks (${kind})`, async () => {
    const [chunk] = await engine.getChunks(PARENT) as Array<{ id: number }>;
    const assembled = await remote(engine, 'assemble_evidence', {
      hits: [{ source_id: 'default', slug: PARENT, chunk_id: chunk!.id }], return_unit: 'page', token_budget: 2000,
    }) as { results: SearchResult[] };
    const matching = (rows: SearchResult[]) => rows.find(row => row.slug === PARENT)?.chunk_text ?? '';

    expect({
      assemble: matching(assembled.results),
      leaked: JSON.stringify(assembled).includes(SECRET),
    }).toEqual({
      assemble: expect.stringContaining(PUBLIC),
      leaked: false,
    });
  }, 180_000);
}
