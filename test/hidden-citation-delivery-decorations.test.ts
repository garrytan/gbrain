/**
 * Regression coverage for delivery decorations (code-chunk headers, date headers, cut markers) in the evidence filter.
 *
 * visibleChunkTextFor used to demand that a row's delivered text be a contiguous
 * substring of the page's canonical visible body. That is false for three
 * producer-known decorations the canonical body never carries, and each made a
 * fully public row's readable evidence come back empty once the page carried one
 * hidden citation (the mixed page bypasses the clean fast path):
 *   - a generated code-chunk header (`[TypeScript] fixture.ts:1-1 symbol`) the
 *     code chunker prepends to stored chunk text;
 *   - the delivery date header (`[observed 2026-12-01]`) block headers add;
 *   - the omission/cut markers (`[…]`) a delivery window puts between payloads.
 * The fix strips exactly those producer-known wrappers, validates the
 * underlying payload against the visible canon, and delivers only that verified
 * payload: a wrapper's shape has free-text room (a header tail, a bracketed
 * prefix) that could hold hidden text. It keeps failing closed for genuine
 * citation continuations.
 * It also invalidates a changed row's stale delivery metadata the way
 * redactDelivered does.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { countEvidenceTokens } from '../src/core/search/evidence-delivery.ts';
import { withoutHiddenCitationHits } from '../src/core/search/evidence.ts';
import type { SearchResult } from '../src/core/types.ts';

const OWNER = 'decoration-owner';
const HIDDEN = 'notes/decoration-private-source';
const MIXED = 'notes/decoration-mixed-parent';
const CLEAN = 'notes/decoration-clean-parent';
const SECRET = 'canary-decoration-hidden-detail';
const DETAIL = 'canary-decoration-hidden-more';

const OBSERVED_HEADER = '[observed 2026-12-01]';
const CODE_HEADER = '[TypeScript] fixture.ts:1-1 publicCode';
const OMISSION = '\u2026';
const DATE_DECORATED = `${OBSERVED_HEADER}\npublic alpha`;
const OMISSION_DECORATED = `public alpha\n\n[${OMISSION}]\n\npublic beta`;
const CODE_DECORATED = `${CODE_HEADER}\n\nconst publicCode = true;`;
const CITATION = `- **2026-12-01** | ${HIDDEN} — ${SECRET}\n  ${DETAIL}`;

type Context = { engine: BrainEngine; remote: boolean; applyRemoteReadPolicy?: boolean };
const remote = (engine: BrainEngine): Context => ({ engine, remote: true, applyRemoteReadPolicy: true });

for (const kind of testBackends()) {
  let engine: BrainEngine;
  let close: () => Promise<void>;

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
      type: 'note', title: 'Decoration private source', compiled_truth: 'private decoration source', timeline: '', frontmatter: { readable_by: [OWNER] },
    }, { sourceId: 'default' });
    // The mixed page carries one hidden citation, so the filter cannot take the
    // clean fast path and must judge every row against the visible canon.
    await engine.putPage(MIXED, {
      type: 'note', title: 'Decoration mixed parent',
      compiled_truth: `# Decoration mixed parent\n\npublic alpha\n\npublic beta\n\n\`\`\`ts\nconst publicCode = true;\n\`\`\`\n\n${CITATION}`,
      timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, MIXED, [
      { chunk_index: 0, chunk_text: DATE_DECORATED, chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: OMISSION_DECORATED, chunk_source: 'compiled_truth' },
      { chunk_index: 2, chunk_text: CODE_DECORATED, chunk_source: 'compiled_truth' },
      { chunk_index: 3, chunk_text: `public alpha\n\n${SECRET} ${DETAIL}`, chunk_source: 'compiled_truth' },
      { chunk_index: 4, chunk_text: `public alpha\n\n${CITATION}`, chunk_source: 'compiled_truth' },
    ]);
    // Same decorations on a page whose every citation is readable: bytes unchanged.
    await engine.putPage(CLEAN, {
      type: 'note', title: 'Decoration clean parent',
      compiled_truth: '# Decoration clean parent\n\npublic alpha\n\npublic beta\n\n```ts\nconst publicCode = true;\n```',
      timeline: '', frontmatter: {},
    }, { sourceId: 'default' });
    await installFixtureChunks(engine, CLEAN, [
      { chunk_index: 0, chunk_text: DATE_DECORATED, chunk_source: 'compiled_truth' },
      { chunk_index: 1, chunk_text: OMISSION_DECORATED, chunk_source: 'compiled_truth' },
      { chunk_index: 2, chunk_text: CODE_DECORATED, chunk_source: 'compiled_truth' },
    ]);
  }, 180_000);

  afterAll(async () => { await close(); });

  const row = (pageId: number, chunkText: string, extra: Partial<SearchResult> = {}) =>
    [{ slug: 'notes/decoration-row', page_id: pageId, title: 'Decoration parent', chunk_text: chunkText, score: 1, ...extra } as SearchResult];
  const pageId = async (slug: string) =>
    (await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug=$1', [slug]))[0]!.id;

  test(`producer-decorated public rows stay readable on a mixed page (${kind})`, async () => {
    const id = await pageId(MIXED);
    const [first, second, third, continuation, bullet] = [DATE_DECORATED, OMISSION_DECORATED, CODE_DECORATED, `public alpha\n\n${SECRET} ${DETAIL}`, `public alpha\n\n${CITATION}`]
      .map(text => row(id, text)[0]!);

    const out = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, [first, second, third, continuation, bullet]);
    expect({ texts: out.map(r => r.chunk_text), leak: JSON.stringify(out).includes(SECRET) }).toEqual({
      texts: ['public alpha', 'public alpha\n\npublic beta', 'const publicCode = true;', '', 'public alpha\n'],
      leak: false,
    });
  }, 180_000);

  test(`free text inside a decoration's shape is never delivered unverified (${kind})`, async () => {
    const id = await pageId(MIXED);
    // A line that only looks like a producer header can carry the hidden citation's text: the date header's tail
    // after its bracket, or any bracketed prefix in the code-header shape. Only the verified payload is delivered.
    const texts = [`[observed 2026-12-01] ${SECRET}\npublic alpha`, `[note] ${SECRET} ${DETAIL}\n\npublic alpha`];
    const out = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, texts.map(text => row(id, text)[0]!));
    expect({ texts: out.map(r => r.chunk_text), leak: JSON.stringify(out).includes(SECRET) || JSON.stringify(out).includes(DETAIL) })
      .toEqual({ texts: ['public alpha', 'public alpha'], leak: false });
  }, 180_000);

  test(`full-visibility decorated bytes are unchanged (${kind})`, async () => {
    const id = await pageId(CLEAN);
    const rows = [...row(id, DATE_DECORATED), ...row(id, OMISSION_DECORATED), ...row(id, CODE_DECORATED)];
    const out = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, rows);
    expect(out).toEqual(rows);
    expect(out[0]).toBe(rows[0]);
  }, 180_000);

  test(`changed rows lose their stale delivery metadata (${kind})`, async () => {
    const id = await pageId(MIXED);
    const changed = row(id, `public alpha\n\n${CITATION}`, {
      line_start: 3,
      line_end: 9,
      delivered: { unit: 'chunk', chunk_ids: [11], match_spans: [{ chunk_id: 11, start: 0, end: 20 }], tokens: 99, truncated: false, reason: 'not_conversation' },
    })[0]!;
    const untouched = row(id, 'public beta', {
      line_start: 1,
      line_end: 2,
      delivered: { unit: 'chunk', chunk_ids: [12], match_spans: [{ chunk_id: 12, start: 21, end: 33 }], tokens: 7, truncated: false, reason: 'not_conversation' },
    })[0]!;

    const out = await withoutHiddenCitationHits(remote(engine) as never, { match: 'hybrid' }, [changed, untouched]);
    expect(out).toHaveLength(2);
    const [kept, same] = out as [SearchResult, SearchResult];
    // The row whose text the filter changed: spans gone (its chunks explicitly
    // unmapped), the top-level line range gone, tokens recounted over the final text.
    expect(kept.chunk_text).toBe('public alpha\n');
    expect(kept.delivered!.match_spans).toEqual([]);
    expect(kept.delivered!.unmapped_chunk_ids).toEqual([11]);
    expect(kept.delivered!.tokens).toBe(countEvidenceTokens('public alpha\n'));
    expect(kept.line_start).toBeUndefined();
    expect(kept.line_end).toBeUndefined();
    // The row whose bytes survived untouched keeps its metadata exactly.
    expect(same.chunk_text).toBe('public beta');
    expect(same.delivered!.match_spans).toEqual([{ chunk_id: 12, start: 21, end: 33 }]);
    expect(same.delivered!.tokens).toBe(7);
    expect(same.line_start).toBe(1);
    expect(same.line_end).toBe(2);
    expect(JSON.stringify(out).includes(SECRET)).toBe(false);
  }, 180_000);
}
