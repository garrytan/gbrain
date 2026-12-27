/**
 * An excerpt the user asked to keep (`remember` with `promote_from_library: true`) is their own fact from then on:
 * conversations that find it keep their replies, its page can be written back, and it stays after the library is gone.
 * Read, kept and found over a token, on PGLite and Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { hasLibraryQuoteFence } from '../../src/core/libraries/envelope-markers.ts';
import { LIBRARY_REPLY_WITHHELD } from '../../src/core/libraries/session-mark.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { parseTranscript } from '../../src/core/transcripts/claude-code-jsonl.ts';
import { hashToken } from '../../src/core/utils.ts';
import { createLibraryPromptGate } from '../../src/libraries/openclaw-library-gate.ts';
import { attachLibraryHost, disconnectLibraryHost, grantLibraryHost, indexLibraryHost } from '../../src/libraries/runtime.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const LIBRARY = 'camp-news';
const PAGE = 'people/alice-example';
const WORDS = 'Alice Example opened the first relief kitchen in the park.';
const MORE_WORDS = 'The ropewalk on the pier burned for two days.';
const REPLY = 'Your dentist appointment is on Friday.';
const CITATION_RE = /citation=(cit:v1:[^\s\]]+)/;
const record = (id: string, text: string) => JSON.stringify({ doc_id: id, article_title: `Report ${id}`, section: 'City', revision_id: `r-${id}`, revision_timestamp: '1906-04-19T12:00:00Z', text });

for (const backend of testBackends()) {
  describe(`a library excerpt the user asked to keep (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<unknown>;
    let home: string;
    let auth: AuthInfo;

    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
      home = mkdtempSync(join(tmpdir(), 'gb-kept-excerpt-'));
      const archive = join(home, 'archive');
      mkdirSync(archive);
      writeFileSync(join(archive, 'news.jsonl'), `${record('one', WORDS)}\n${record('two', MORE_WORDS)}\n`);
      await attachLibraryHost(engine, { librarySlug: LIBRARY, title: 'Camp news', adapterId: 'wiki-revision-v1', backend: 'local', bucketUri: archive, configuredBackupBucket: null, gbrainHome: home });
      await indexLibraryHost(engine, { librarySlug: LIBRARY, gbrainHome: home });
      const [row] = await engine.executeRaw<{ id: string }>("INSERT INTO access_tokens (name, token_hash, scopes) VALUES ('agent', $1, ARRAY['read','write']::text[]) RETURNING id::text AS id", [hashToken('synthetic-agent')]);
      await grantLibraryHost(engine, LIBRARY, `client:${row!.id}`);
      auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: (fn) => engine.transaction((tx) => fn(sqlQueryForEngine(tx))) }).verifyAccessToken('synthetic-agent') as unknown as AuthInfo;
      expect((await call('put_page', { slug: PAGE, content: '# Alice Example\n\nA cook.\n' })).failed).toBe(false);
    }, 240_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); });

    const call = async (op: string, params: Record<string, unknown>) => {
      const res = await withEnv({ GBRAIN_HOME: home }, () => dispatchToolCall(engine, op, params, { remote: true, transport: 'http', sourceId: 'default', auth } as Parameters<typeof dispatchToolCall>[3]));
      return { failed: res.isError === true, text: res.content.map((c) => ('text' in c ? c.text : '')).join('\n') };
    };
    const freshExcerpt = async (query: string): Promise<string> => {
      const { text } = await call('query', { query, libraries: [LIBRARY] });
      const found = /\[gbrain-library-quote [^\]]*\]\n(`{3,})text\n[\s\S]*?\n\1/.exec(text)?.[0];
      expect(found).toContain('reader=connection');
      return found!;
    };
    /** What the archive keeps of the assistant's words after `tool` returned `result`. */
    const archivedReplies = (tool: string, result: string): string[] => {
      const at = (i: number) => ({ sessionId: 'synthetic', entrypoint: 'cli', cwd: '/synthetic', isSidechain: false, timestamp: `2026-01-02T03:04:0${i}.000Z` });
      const path = join(home, 'session.jsonl');
      writeFileSync(path, [
        { ...at(0), type: 'user', message: { role: 'user', content: 'What do we know about her?' } },
        { ...at(1), type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: `mcp__gbrain__${tool}`, input: {} }] } },
        { ...at(2), type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: result }] }] } },
        { ...at(3), type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: REPLY }] } },
      ].map((l) => JSON.stringify(l)).join('\n'));
      return parseTranscript(path).turns.filter((t) => t.role === 'assistant' && !t.text.startsWith('[tool: ')).map((t) => t.text);
    };
    /** What OpenClaw sends to the model of the same conversation once nobody can read the library. */
    const promptAfterLoss = async (tool: string, result: string): Promise<string> => {
      const gate = createLibraryPromptGate({ readSlugs: async () => Object.assign(new Set<string>(), { access: {} }), dir: () => mkdtempSync(join(home, 'gate-')) });
      return JSON.stringify(await gate('synthetic', [[
        { role: 'user', content: 'What do we know about her?', timestamp: 1 },
        { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: `gbrain__${tool}`, arguments: {} }], timestamp: 2 },
        { role: 'toolResult', toolCallId: 't1', toolName: `gbrain__${tool}`, content: [{ type: 'text', text: result }], timestamp: 3 },
        { role: 'assistant', content: [{ type: 'text', text: REPLY }], timestamp: 4 },
      ]]));
    };

    test('needs the yes, for one fact and in a list, and keeps its words and a citation that opens', async () => {
      const one = { fact: await freshExcerpt('relief kitchen park'), entity: PAGE, provenance: 'the user asked to keep it' };
      const two = { ...one, fact: await freshExcerpt('ropewalk pier') };
      expect((await call('remember', one)).text).toContain('library_promotion_forbidden');
      expect((await call('remember', { ...one, promote_from_library: true, provenance: ' ' })).failed).toBe(true);
      expect((await call('remember', { items: [two] })).text).toContain('library_promotion_forbidden');
      expect(await engine.executeRaw('SELECT 1 FROM facts')).toEqual([]);

      expect(await call('remember', { ...one, promote_from_library: true })).toMatchObject({ failed: false });
      expect(await call('remember', { items: [{ ...two, promote_from_library: true }] })).toMatchObject({ failed: false });
      const kept = (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts ORDER BY id')).map((r) => r.fact);
      expect(kept).toHaveLength(2);
      for (const [i, words] of ['relief', 'ropewalk'].entries()) {
        expect(kept[i]).toContain(words);
        const citation = CITATION_RE.exec(kept[i]!)?.[1];
        const opened = await call('library_cite', { citation_id: citation });
        expect(opened).toMatchObject({ failed: false });
        expect(opened.text).toContain(words);
      }
    });

    test('a provenance that quotes the excerpt is kept the same way', async () => {
      const quoted = await freshExcerpt('ropewalk pier');
      const fact = { fact: 'Alice Example asked about the ropewalk.', entity: PAGE, provenance: `she read: ${quoted}` };
      expect((await call('remember', fact)).text).toContain('library_promotion_forbidden');
      expect(await call('remember', { ...fact, promote_from_library: true })).toMatchObject({ failed: false });
      expect((await engine.executeRaw<{ row: string }>("SELECT to_jsonb(f)::text AS row FROM facts f")).filter((r) => hasLibraryQuoteFence(r.row))).toEqual([]);
    });

    test('an excerpt nobody agreed to keep is refused in a page, ends what is archived and leaves OpenClaw with the access', async () => {
      const fresh = await freshExcerpt('relief kitchen park');
      expect((await call('put_page', { slug: 'notes/pasted', content: `# Pasted\n\n${fresh}\n` })).text).toContain('library_promotion_forbidden');
      expect(archivedReplies('query', fresh)).toEqual([LIBRARY_REPLY_WITHHELD]);
      const prompt = await promptAfterLoss('query', fresh);
      expect(prompt).not.toContain('kitchen');
      expect(prompt).not.toContain(REPLY);
    });

    for (const state of ['attached', 'disconnected'] as const) {
      test(`with the library ${state}, conversations that find it keep their replies`, async () => {
        if (state === 'disconnected') await disconnectLibraryHost(engine, LIBRARY, { gbrainHome: home });
        for (const [tool, params] of [['recall', { entity: PAGE, include_libraries: false }], ['search', { query: 'Alice Example ropewalk', include_libraries: false }]] as const) {
          const { text } = await call(tool, params);
          expect(text).toContain('ropewalk');
          expect(archivedReplies(tool, text)).toEqual([REPLY]);
          const prompt = await promptAfterLoss(tool, text);
          expect(prompt).toContain('ropewalk');
          expect(prompt).toContain(REPLY);
        }
      });

      test(`with the library ${state}, its page can be written back whole`, async () => {
        const page = JSON.parse((await call('get_page', { slug: PAGE })).text) as { compiled_truth: string; revision: string };
        const line = `She called while it was ${state}.`;
        expect(await call('put_page', { slug: PAGE, expected_revision: page.revision, content: `${page.compiled_truth}\n\n${line}\n` })).toMatchObject({ failed: false });
        const now = (await engine.getPage(PAGE, { sourceId: 'default' }))!.compiled_truth;
        for (const text of ['relief', 'ropewalk', line]) expect(now).toContain(text);
      });
    }
  });
}
