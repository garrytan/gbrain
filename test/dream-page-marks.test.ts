/**
 * The private mark on dream output: a reflection written from a conversation that isn't open to every reader is saved
 * private from its first write, a pattern is made from open reflections only, and open conversations stay open. Read
 * back through the remote dispatch as a reader without further rights, managed and unmanaged, on both engines.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { STDIO_MEMBER_KEY } from '../src/core/access/caller.ts';
import { configureGateway, resetGateway, __setChatTransportForTests } from '../src/core/ai/gateway.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';
import { freezeCorpusSessions } from './helpers/frozen-corpus.ts';
import { testBackends } from './helpers/test-backends.ts';

const backends = testBackends();
const engines: BrainEngine[] = [];
let dataDir: string;
let closePostgres: (() => Promise<void>) | undefined;
beforeAll(async () => {
  __setMaintenanceWriteWaitForTests(5_000);
  dataDir = mkdtempSync(join(tmpdir(), 'gbrain-dream-marks-db-'));
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({ database_path: dataDir });
    await engine.initSchema();
    engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine);
    closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  __setMaintenanceWriteWaitForTests(null);
  for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); }
  await closePostgres?.();
  resetGateway();
  rmSync(dataDir, { recursive: true, force: true });
});

const usage = { input_tokens: 100, output_tokens: 100, cache_read_tokens: 0, cache_creation_tokens: 0 };
const MARKS = [{ visibility: 'private' }, { access: 'private' }] as const;

interface Fixture { engine: BrainEngine; sourceId: string; root: string; corpus: string; managed: boolean }

async function fixture(managed: boolean, seed: (f: Fixture) => Promise<void>, run: (f: Fixture) => Promise<void>, settings: Record<string, string> = {}) {
  for (const engine of engines) {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-dream-marks-'));
    const f: Fixture = { engine, sourceId: `marks-${randomUUID().slice(0, 8)}`, root: join(dir, 'brain'), corpus: join(dir, 'corpus'), managed };
    for (const path of [f.root, f.corpus]) mkdirSync(path);
    const config = {
      'dream.synthesize.enabled': 'true', 'dream.synthesize.cooldown_hours': '0', 'dream.synthesize.min_chars': '100',
      'dream.synthesize.link_manifest': 'false', 'dream.synthesize.mode': 'oneshot', 'dream.synthesize.session_corpus_dir': f.corpus,
      'dream.synthesize.conversation_pages': 'true', 'models.dream.synthesize': 'anthropic:claude-sonnet-4-6',
      'models.dream.triage': 'anthropic:claude-sonnet-4-6', 'models.dream.patterns': 'anthropic:claude-sonnet-4-6',
      'dream.patterns.enabled': 'true', 'dream.patterns.min_evidence': '1', 'agent.use_gateway_loop': 'true', 'sync.write_through': 'true', ...settings,
    };
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home'), ANTHROPIC_API_KEY: 'sk-test-marks' }, async () => {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [f.sourceId, f.root]);
        await claimWorktree(engine, f.sourceId, f.root);
        for (const [key, value] of Object.entries(config)) await engine.setConfig(key, value);
        await putPage(f, 'people/example', '---\ntitle: Example\ntype: note\n---\nExample evidence.');
        await seed(f);
        if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await run(f);
      });
    } finally {
      __setChatTransportForTests(null);
      await disposePersistenceConsumer(engine);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw('DELETE FROM pages WHERE source_id=$1', [f.sourceId]);
      for (const key of [...Object.keys(settings), STDIO_MEMBER_KEY]) await engine.executeRaw('DELETE FROM config WHERE key=$1', [key]);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function putPage(f: Fixture, slug: string, content: string) {
  const revision = (await f.engine.readPageSnapshot(slug, { sourceId: f.sourceId }))?.revision;
  await submitPageMutation({ engine: f.engine, sourceId: f.sourceId, remote: false as const,
    config: { engine: f.engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {} } },
  { operation: 'put_page', params: { slug, content, request_id: randomUUID(), ...(revision ? { expected_revision: revision } : {}) } });
}

const talk = (word: string) => `We agreed that ${word} should survive every tool because reliable memories matter.\n\n${`Reply about ${word}: noted.\n\n`.repeat(15)}`;
const header = (extra: Record<string, unknown>) => `---\n${Object.entries(extra).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')}\n---\n`;
const chat = (f: Fixture, slug: string, word: string, extra: Record<string, unknown> = {}) =>
  putPage(f, slug, `${header({ title: 'Imported chat', type: 'conversation', ...extra })}${talk(word)}`);
/** The owner sets a label on a stored page and changes nothing else (`body` replaces its text). */
async function mark(f: Fixture, slug: string, label: Record<string, unknown>, body?: string) {
  const { page, tags } = (await f.engine.readPageSnapshot(slug, { sourceId: f.sourceId }))!;
  await putPage(f, slug, serializePageToMarkdown({ ...page, compiled_truth: body ?? page.compiled_truth, frontmatter: { ...page.frontmatter, ...label } }, tags));
}

/** Each child writes one reflection that names the conversation's own word (`zebra…`). */
function stubSynthesis(beforeWrite: (word: string) => Promise<void> = async () => {}) {
  __setChatTransportForTests(async opts => {
    const user = String(opts.messages?.[0]?.content ?? '');
    const word = /zebra[a-z]+/.exec(user.split('We agreed that').pop() ?? '')?.[0] ?? 'zebranone';
    const triage = (opts.system ?? '').startsWith('You triage a conversation transcript');
    const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(user)?.[1] ?? 'missing';
    if (!triage) await beforeWrite(word);
    const text = triage
      ? JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [{ quote: `We agreed that ${word}`, note: 'evidence' }], entities: ['Hidden Example'], reasons: ['durable insight'] })
      : JSON.stringify({ pages: [{ slug: `wiki/personal/reflections/session-${hash}`, title: 'Session', type: 'note',
        body: `A lasting thought about ${word} with [[people/example]].` }], skipped: false });
    return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage, model: opts.model!, providerId: 'anthropic' };
  });
}

const synthesize = (f: Fixture) => runPhaseSynthesize(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false });

async function outputs(f: Fixture, prefix = 'wiki/personal/reflections/'): Promise<Array<{ slug: string; body: string; visibility: string | null }>> {
  return f.engine.executeRaw(`SELECT slug, compiled_truth AS body, frontmatter->>'visibility' AS visibility FROM pages
    WHERE source_id=$1 AND slug LIKE $2 AND deleted_at IS NULL ORDER BY slug`, [f.sourceId, `${prefix}%`]);
}

/** Whether a remote reader without further rights gets `text` from any page (a refusal repeats the slug, so `text` is never part of one). */
async function othersRead(f: Fixture, text: string): Promise<boolean> {
  const read = async (op: string, args: Record<string, unknown>) => JSON.stringify(await dispatchToolCall(f.engine, op, args,
    { remote: true, transport: 'http', sourceId: f.sourceId, takesHoldersAllowList: ['world'] }).catch(error => String(error)));
  const slugs = (await f.engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [f.sourceId])).map(r => r.slug);
  const seen = await Promise.all([read('search', { query: 'lasting thought' }), ...slugs.flatMap(slug => [read('get_page', { slug }), read('get_chunks', { slug })])]);
  return seen.some(answer => answer.includes(text));
}

async function expectMark(f: Fixture, word: string, isPrivate: boolean) {
  const pages = (await outputs(f)).filter(p => p.body.includes(word));
  expect(pages.length).toBeGreaterThan(0);
  expect(pages.map(p => p.visibility === 'private')).toEqual(pages.map(() => isPrivate));
  expect(await othersRead(f, `lasting thought about ${word}`)).toBe(!isPrivate);
}

for (const managed of [false, true]) describe(managed ? 'managed' : 'unmanaged', () => {
  for (const label of MARKS) test(`a conversation page with ${JSON.stringify(label)}: its reflection is private, also after an edit; an open one's stays open`, async () => {
    await fixture(managed, async f => {
      await chat(f, 'conversations/closed', 'zebraclosed', label);
      await chat(f, 'conversations/open', 'zebraopen');
    }, async f => {
      const atWrite: Array<string | null> = [];
      stubSynthesis();
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebraclosed', true);
      await expectMark(f, 'zebraopen', false);
      const summary = await outputs(f, 'dream-cycle-summaries/');
      const closedSlug = (await outputs(f)).find(p => p.body.includes('zebraclosed'))!.slug;
      expect(summary.every(p => !p.body.includes(closedSlug))).toBe(true);
      await chat(f, 'conversations/closed', 'zebraedited', label);
      // Read each page as it is first stored: the mark is part of the write, not added after it.
      stubSynthesis(async () => { atWrite.push(...(await outputs(f)).filter(p => p.body.includes('zebraedited')).map(p => p.visibility)); });
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebraedited', true);
      expect(atWrite.every(v => v === 'private')).toBe(true);
    });
  }, 240_000);

  test('a conversation marked private while its reflection is written', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebraduring'), async f => {
      stubSynthesis(async () => { await mark(f, 'conversations/closed', { visibility: 'private' }); });
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebraduring', true);
    });
  }, 240_000);

  test('a run stopped after the child wrote: the next run keeps the page private and finishes it', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebrastopped', { visibility: 'private' }), async f => {
      stubSynthesis();
      const controller = new AbortController();
      const stopped = await runPhaseSynthesize(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, signal: controller.signal,
        yieldDuringPhase: async () => { if ((await outputs(f)).length) controller.abort(); } });
      expect(stopped.status).toBe('fail');
      await expectMark(f, 'zebrastopped', true);
      await disposePersistenceConsumer(f.engine);
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebrastopped', true);
    });
  }, 240_000);

  for (const pagesSetting of ['true', 'false']) test(`a transcript file, in either folder, that is marked private or belongs to a private conversation (conversation_pages ${pagesSetting})`, async () => {
    const session = randomUUID();
    await fixture(managed, async f => {
      await chat(f, 'conversations/by-session', 'zebrapage', { visibility: 'private', transcript_import: { harness: 'claude-code', session_id: session, version: 1, part: 1, of: 1 } });
      await chat(f, 'conversations/by-text', 'zebrasametext', { access: 'private' });
      writeFileSync(join(f.corpus, `${session}.txt`), `[user]\n${talk('zebrasession')}`);
      writeFileSync(join(f.corpus, 'same-text.txt'), `${header({ title: 'Copy' })}${talk('zebrasametext')}`);
      writeFileSync(join(f.corpus, 'own-header.txt'), `${header({ title: 'Own', visibility: 'private' })}${talk('zebraheader')}`);
      await chat(f, 'conversations/2026-09-20-planning-talk', 'zebrarendered', { visibility: 'private' });
      writeFileSync(join(f.corpus, '2026-09-20-planning-talk.txt'), `Exported.\n${talk('zebraname')}`);
      writeFileSync(join(f.corpus, 'loose-header.txt'), `---\ntitle: Call: part one: notes\nvisibility: private\n---\n${talk('zebraloose')}`);
      writeFileSync(join(f.corpus, 'plain.txt'), `${header({ title: 'Plain' })}${talk('zebraplain')}`);
      freezeCorpusSessions(f.corpus, f.sourceId);
      await putPage(f, 'meetings/sync', `${header({ title: 'Sync', type: 'meeting', visibility: 'private' })}The minutes of the sync.`);
      writeFileSync(join(f.root, 'meetings', 'sync.md'), `${header({ title: 'Sync' })}${talk('zebrameeting')}`);
      writeFileSync(join(f.root, 'meetings', 'marked-call.md'), `${header({ title: 'Call', access: 'private' })}${talk('zebracall')}`);
      await f.engine.setConfig('dream.synthesize.meeting_transcripts_dir', join(f.root, 'meetings'));
    }, async f => {
      stubSynthesis();
      expect((await synthesize(f)).status).toBe('ok');
      for (const word of ['zebrasession', 'zebrasametext', 'zebraheader', 'zebraloose', 'zebrameeting', 'zebracall', 'zebraname']) await expectMark(f, word, true);
      await expectMark(f, 'zebraplain', false);
    }, { 'dream.synthesize.conversation_pages': pagesSetting, 'dream.synthesize.meeting_transcripts_dir': '' });
  }, 240_000);

  test('an open conversation whose prompt also held a private page', async () => {
    await fixture(managed, async f => {
      await putPage(f, 'people/hidden-example', `${header({ title: 'Hidden Example', type: 'person', visibility: 'private' })}Hidden Example plans a move.`);
      await chat(f, 'conversations/open', 'zebracandidate');
    }, async f => {
      stubSynthesis();
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebracandidate', true);
    }, { 'dream.synthesize.link_manifest': 'true' });
  }, 240_000);

  test('a brain whose stdio connection acts for a member finishes private output', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebramember', { visibility: 'private' }), async f => {
      await f.engine.setConfig(STDIO_MEMBER_KEY, 'bob-example');
      stubSynthesis();
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebramember', true);
    });
  }, 240_000);

  test('patterns are made from open reflections; one marked private during the run makes its pattern private', async () => {
    const prompts: string[] = [];
    let during: () => Promise<void> = async () => {};
    await fixture(managed, async f => {
      await chat(f, 'conversations/closed', 'zebrasource', { access: 'private' });
      const reflection = (slug: string, word: string, extra: Record<string, unknown> = {}) =>
        putPage(f, `wiki/personal/reflections/${slug}`, `${header({ title: slug, type: 'note', ...extra })}A lasting thought about ${word}.`);
      await reflection('open', 'zebraopen');
      await reflection('visibility', 'zebravisibility', { visibility: 'private' });
      await reflection('access', 'zebraaccess', { access: 'private' });
      await reflection('older', 'zebraolder', { raw_source: `gbrain-page://${f.sourceId}/conversations/closed` });
    }, async f => {
      prompts.length = 0;
      during = async () => {};
      let written = '';
      __setChatTransportForTests(async opts => {
        const first = (opts.messages?.length ?? 0) === 1;
        if (first) { prompts.push(String(opts.messages?.[0]?.content ?? '')); await during(); }
        return { text: first ? '' : 'Saved.', blocks: first ? [{ type: 'tool-call', toolCallId: `w-${prompts.length}`, toolName: 'brain_put_page', input: {
          slug: `wiki/personal/patterns/${written}`, content: `---\ntitle: Theme\ntype: note\n---\nA lasting thought, theme ${written}, in [[wiki/personal/reflections/open]].` } }]
          : [{ type: 'text', text: 'Saved.' }], stopReason: first ? 'tool_calls' : 'end', usage, model: opts.model!, providerId: 'anthropic' };
      });
      const patterns = () => runPhasePatterns(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, once: true, cycleDate: '2026-10-07' });
      written = 'zebrafirst';
      expect((await patterns()).status).toBe('ok');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('zebraopen');
      for (const word of ['zebravisibility', 'zebraaccess', 'zebraolder']) expect(prompts[0]).not.toContain(word);
      expect((await outputs(f, 'wiki/personal/patterns/')).map(p => p.visibility)).toEqual([null]);
      expect(await othersRead(f, 'theme zebrafirst')).toBe(true);

      written = 'zebrasecond';
      await mark(f, 'wiki/personal/reflections/open', {}, 'A lasting thought about zebraopen, again.');
      during = () => mark(f, 'wiki/personal/reflections/open', { visibility: 'private' });
      expect((await patterns()).status).toBe('ok');
      expect((await outputs(f, 'wiki/personal/patterns/')).find(p => p.slug.endsWith('zebrasecond'))?.visibility).toBe('private');
      expect(await othersRead(f, 'theme zebrasecond')).toBe(false);
    });
  }, 240_000);
});
