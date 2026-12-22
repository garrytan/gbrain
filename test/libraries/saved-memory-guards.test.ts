/**
 * Archive text stays out of what gbrain saves outside a transcript: pages, takes, timeline entries and links the
 * assistant writes, facts taken from a saved page, and questions kept for replay. On PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../../src/core/ai/gateway.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { awaitPendingEvalCaptures, captureEvalCandidate } from '../../src/core/eval-capture.ts';
import { extractFactsFromTurnWithOutcome } from '../../src/core/facts/extract.ts';
import { insertLibraryRow } from '../../src/core/engine-sql/libraries.ts';
import { withoutLibraryText } from '../../src/core/libraries/envelope-markers.ts';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const CITATION = 'cit:v1:camp-news:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef';
const ARCHIVE_WORDS = 'Synthetic report of tents in the park.';
const EXCERPT = fenceLibraryExcerpt({ librarySlug: 'camp-news', citationId: CITATION, text: ARCHIVE_WORDS });
const OWN_NOTE = `The camps were in the park (${CITATION}).`;

const WRITES: Array<[string, (text: string) => Record<string, unknown>]> = [
  ['put_page', (t) => ({ slug: 'notes/one', content: `# One\n\n${t}` })],
  ['put_pages', (t) => ({ request_id: randomUUID(), pages: [{ slug: 'notes/two', content: `# Two\n\n${t}` }] })],
  ['capture', (t) => ({ slug: 'notes/three', content: t })],
  ['edit_page', (t) => ({ slug: 'notes/base', expected_revision: randomUUID(), request_id: randomUUID(), edits: [{ old_text: 'Start.', new_text: t }] })],
  ['append_page', (t) => ({ slug: 'notes/base', text: t, request_id: randomUUID() })],
  ['takes_add', (t) => ({ slug: 'notes/base', claim: t, kind: 'fact', holder: 'world' })],
  ['add_timeline_entry', (t) => ({ slug: 'notes/base', date: '2026-01-02', summary: 'Read about camps', detail: t })],
  ['add_link', (t) => ({ from: 'notes/base', to: 'notes/base', link_type: 'mentions', context: t })],
  ['upload_page_part', (t) => ({ upload_id: randomUUID(), part: 0, text: t, part_sha256: '0'.repeat(64) })],
];

for (const backend of testBackends()) {
  describe(`what the assistant saves (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
    }, 240_000);
    afterAll(async () => { await close?.(); });

    const call = async (op: string, params: Record<string, unknown>) => {
      const res = await dispatchToolCall(engine, op, params, { remote: false, sourceId: 'default' });
      return { failed: res.isError === true, text: res.content.map((c) => ('text' in c ? c.text : '')).join('\n') };
    };
    const candidate = (query: string) => captureEvalCandidate(engine, {
      tool_name: 'query', query, results: [], meta: { vector_enabled: false, detail_resolved: null, expansion_applied: false },
      latency_ms: 1, remote: false, expand_enabled: null, detail: null, job_id: null, subagent_id: null,
    });
    const savedQuestions = async () => (await engine.executeRaw<{ query: string }>('SELECT query FROM eval_candidates')).map((r) => r.query);

    test('with no library attached, a page may contain the excerpt format and questions are kept', async () => {
      expect((await call('put_page', { slug: 'notes/base', content: '# Base\n\nStart.\n' })).failed).toBe(false);
      expect((await call('put_page', { slug: 'notes/format', content: `# Format\n\n${EXCERPT}\n` })).failed).toBe(false);
      await candidate('Where were the refugee camps?');
      await awaitPendingEvalCaptures();
      expect(await savedQuestions()).toEqual(['Where were the refugee camps?']);
    });

    test('with one attached, every write that quotes it is refused and saves nothing', async () => {
      await insertLibraryRow(engine, { libraryId: 'lib-camp-news', librarySlug: 'camp-news', title: 'Camp news', backend: 'local', endpoint: null, region: null, bucket: null, prefix: '', localPath: '/synthetic', credentialRef: null, adapterId: 'newspaper-ocr-v1', manifestPath: null, metadataJson: {} });
      const before = await engine.executeRaw('SELECT slug, compiled_truth, timeline FROM pages ORDER BY slug');
      for (const [op, params] of WRITES) {
        const res = await call(op, params(EXCERPT));
        expect([op, res.failed, res.text.includes('library_promotion_forbidden')]).toEqual([op, true, true]);
        expect(res.text).not.toContain(ARCHIVE_WORDS);
      }
      expect(await engine.executeRaw('SELECT slug, compiled_truth, timeline FROM pages ORDER BY slug')).toEqual(before);
      expect(await engine.executeRaw('SELECT 1 FROM takes')).toEqual([]);
    });

    test('a disconnected library is still refused, a note in own words with its citation is saved', async () => {
      await engine.executeRaw("UPDATE libraries SET status = 'disconnected'");
      expect((await call('put_page', { slug: 'notes/four', content: EXCERPT })).text).toContain('library_promotion_forbidden');
      expect((await call('put_page', { slug: 'notes/four', content: `# Four\n\n${OWN_NOTE}\n` })).failed).toBe(false);
    });

    test('questions are no longer kept for replay once a library was attached', async () => {
      await candidate('Who ran the relief kitchen on Harrison Street?');
      await awaitPendingEvalCaptures();
      expect(await savedQuestions()).toEqual(['Where were the refugee camps?']);
      expect(await engine.executeRaw('SELECT 1 FROM eval_capture_failures')).toEqual([]);
    });
  });
}

describe('facts taken from saved text', () => {
  const seen: string[] = [];
  beforeAll(() => {
    resetGateway();
    configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'synthetic' } });
    __setChatTransportForTests(async (opts): Promise<ChatResult> => {
      seen.push(JSON.stringify(opts));
      const text = '{"facts":[]}';
      return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic' } as ChatResult;
    });
  });
  afterAll(() => {
    __setChatTransportForTests(null);
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { ...process.env } });
  });

  test('the model that extracts facts never sees an excerpt or a line that cites one', async () => {
    const outcome = await extractFactsFromTurnWithOutcome({ turnText: `Alice Example moved to Lisbon.\n\n${EXCERPT}\n\n${OWN_NOTE}\nShe likes window seats.`, source: 'test:libraries' });
    expect(outcome.ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('Alice Example moved to Lisbon.');
    expect(seen[0]).toContain('She likes window seats.');
    for (const gone of [ARCHIVE_WORDS, 'camp-news', 'camps were in the park']) expect(seen[0]).not.toContain(gone);
  });

  test('text that is only an excerpt is not sent at all', async () => {
    seen.length = 0;
    expect(await extractFactsFromTurnWithOutcome({ turnText: EXCERPT, source: 'test:libraries' })).toEqual({ ok: true, facts: [] });
    expect(seen).toEqual([]);
  });

  test('an excerpt with its own code fences, a cut-off one and an escaped one are all removed; other text is untouched', () => {
    const fenced = fenceLibraryExcerpt({ librarySlug: 'camp-news', citationId: CITATION, text: 'one\n```\ntwo\n```\nthree' });
    expect(withoutLibraryText(`before\n${fenced}\nafter`)).toBe('before\n\nafter');
    expect(withoutLibraryText(`before\n${JSON.stringify({ text: EXCERPT })}\nafter`)).toBe('before\nafter');
    expect(withoutLibraryText(`before\n${EXCERPT.slice(0, -4)}`)).not.toContain('tents');
    expect(withoutLibraryText(`before\r\n${EXCERPT.replaceAll('\n', '\r\n')}\r\nafter`)).toBe('before\r\n\r\nafter');
    expect(withoutLibraryText('```text\nplain\n```')).toBe('```text\nplain\n```');
  });
});
