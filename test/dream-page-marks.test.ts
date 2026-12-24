/**
 * The private mark on dream output: a reflection written from a conversation that isn't open to every reader is saved
 * private from its first write, a pattern is made from open reflections only, and open conversations stay open. Read
 * back through the remote dispatch as a reader without further rights, managed and unmanaged, on both engines.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { __testing as synth, runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { runPhasePatterns } from '../src/core/cycle/patterns.ts';
import { privateTranscripts, withPrivateMark } from '../src/core/cycle/dream-visibility.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { buildBrainPutPagesTool, buildBrainTools, privateMarkRule } from '../src/core/minions/tools/brain-allowlist.ts';
import { parseMarkdown, serializePageToMarkdown } from '../src/core/markdown.ts';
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
function stubSynthesis(beforeWrite: (word: string, prompt: string) => Promise<void> = async () => {}) {
  __setChatTransportForTests(async opts => {
    const user = String(opts.messages?.[0]?.content ?? '');
    const word = /zebra[a-z]+/.exec(user.split('We agreed that').pop() ?? '')?.[0] ?? 'zebranone';
    const triage = (opts.system ?? '').startsWith('You triage a conversation transcript');
    const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(user)?.[1] ?? 'missing';
    if (!triage) await beforeWrite(word, user);
    const text = triage
      ? JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [{ quote: `We agreed that ${word}`, note: 'evidence' }], entities: ['Hidden Example'], reasons: ['durable insight'] })
      : JSON.stringify({ pages: [{ slug: `wiki/personal/reflections/session-${hash}`, title: 'Session', type: 'note',
        body: `A lasting thought about ${word} with [[people/example]].` }], skipped: false });
    return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage, model: opts.model!, providerId: 'anthropic' };
  });
}

/** A run that stops as soon as its child's page is stored. */
async function synthesizeStopped(f: Fixture) {
  const controller = new AbortController();
  const stopped = await runPhaseSynthesize(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, signal: controller.signal,
    yieldDuringPhase: async () => { if ((await outputs(f)).length) controller.abort(); } });
  expect(stopped.status).toBe('fail');
  await disposePersistenceConsumer(f.engine);
}
const childTools = (f: Fixture, data: Record<string, unknown>) => {
  const opts = { subagentId: 1, engine: f.engine, config: { engine: f.engine.kind } as never, sourceId: f.sourceId,
    allowedSlugPrefixes: ['wiki/personal/reflections/*', 'people/*'], ...privateMarkRule({ prompt: '', ...data } as never, null) };
  const tools = [...buildBrainTools(opts), buildBrainPutPagesTool(opts)];
  return (name: string, input: Record<string, unknown>) => tools.find(t => t.name === name)!.execute(input, { engine: f.engine, jobId: 1, remote: true } as never) as Promise<Record<string, unknown>>;
};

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

  test('a transcript file with a page: the page decides, whatever the header of the file says', async () => {
    const session = randomUUID();
    await fixture(managed, async f => {
      const minutes = (name: string, word: string, inFile: Record<string, unknown>) => writeFileSync(join(f.root, 'meetings', `${name}.md`), `${header({ title: name, ...inFile })}${talk(word)}`);
      const page = (name: string, inPage: Record<string, unknown>) => putPage(f, `meetings/${name}`, `${header({ title: name, type: 'meeting', ...inPage })}The minutes of ${name}.`);
      for (const [name, inPage] of [['opened-alias', {}], ['opened-visibility', { visibility: 'world' }], ['closed-later', { visibility: 'private' }], ['both-closed', { access: 'private' }],
        ['two-pages', {}]] as const) await page(name, inPage);
      minutes('opened-alias', 'zebraalias', { access: 'private' });
      minutes('opened-visibility', 'zebravisible', { visibility: 'private' });
      minutes('closed-later', 'zebralater', {});
      minutes('both-closed', 'zebraboth', { access: 'private' });
      minutes('two-pages', 'zebratwo', { access: 'private' });
      minutes('no-page', 'zebranopage', { access: 'private' });
      await chat(f, 'conversations/copy-of-two', 'zebratwo', { visibility: 'private' });
      await chat(f, 'conversations/opened-session', 'zebrapage', { transcript_import: { harness: 'claude-code', session_id: session, version: 1, part: 1, of: 1 } });
      writeFileSync(join(f.corpus, `${session}.txt`), `${header({ access: 'private' })}${talk('zebrasession')}`);
      await putPage(f, 'notes/customer-support', `${header({ title: 'Support', type: 'note', visibility: 'private' })}Another subject.`);
      writeFileSync(join(f.corpus, 'customer-support.txt'), talk('zebrasupport'));
      for (const [name, word] of [['01jqzx3k8v9w2m4n6p7r8s9tva', 'zebraulid'], ['board-12-23-2026', 'zebradaylast'], ['circleback-1234567890', 'zebralongid']] as const) {
        await putPage(f, `calls/${name}`, `${header({ title: 'Call', type: 'note', visibility: 'private' })}Only a summary.`);
        writeFileSync(join(f.corpus, `${name}.txt`), talk(word));
      }
      await putPage(f, 'calls/board-kickoff', `${header({ title: 'Kickoff', type: 'meeting', visibility: 'private', raw_transcript: 'corpus/kickoff-words.txt' })}Only a summary.`);
      writeFileSync(join(f.corpus, 'kickoff-words.txt'), talk('zebranamed'));
      await page('board-call', {});
      expect(await f.engine.executeRaw(`SELECT source_path FROM pages WHERE source_id=$1 AND slug='meetings/board-call'`, [f.sourceId])).toEqual([{ source_path: 'meetings/board-call.md' }]);
      minutes('Board Call', 'zebraotherfile', { access: 'private' });
      await putPage(f, 'notes/standup', `${header({ title: 'Standup', type: 'note', transcript_import: { harness: 'claude-code', session_id: 'standup', version: 1, part: 1, of: 1 } })}Another subject.`);
      writeFileSync(join(f.corpus, 'standup.txt'), `${header({ access: 'private' })}${talk('zebrastandup')}`);
      freezeCorpusSessions(f.corpus, f.sourceId);
      await f.engine.setConfig('dream.synthesize.meeting_transcripts_dir', join(f.root, 'meetings'));
    }, async f => {
      stubSynthesis();
      expect((await synthesize(f)).status).toBe('ok');
      for (const word of ['zebraalias', 'zebravisible', 'zebrasupport']) await expectMark(f, word, false);
      for (const word of ['zebralater', 'zebraboth', 'zebratwo', 'zebranopage', 'zebraulid', 'zebradaylast', 'zebralongid', 'zebranamed', 'zebraotherfile', 'zebrastandup', 'zebrasession']) await expectMark(f, word, true);
    }, { 'dream.synthesize.conversation_pages': 'false', 'dream.synthesize.meeting_transcripts_dir': '' });
  }, 240_000);

  test('a private page is a link candidate for a private conversation only; an open one stays open', async () => {
    await fixture(managed, async f => {
      await putPage(f, 'people/hidden-example', `${header({ title: 'Hidden Example', type: 'person', visibility: 'private' })}Hidden Example plans a move.`);
      await putPage(f, 'teams/hidden-example', `${header({ title: 'Hidden Example', type: 'note' })}Everyone knows this team.`);
      await chat(f, 'conversations/open', 'zebracandidate');
      await chat(f, 'conversations/closed', 'zebrainside', { visibility: 'private' });
    }, async f => {
      const prompts: Record<string, string> = {};
      stubSynthesis(async (word, prompt) => { prompts[word] = prompt; });
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebracandidate', false);
      await expectMark(f, 'zebrainside', true);
      expect(prompts.zebracandidate).toContain('teams/hidden-example');
      expect(prompts.zebracandidate).not.toContain('people/hidden-example');
      expect(prompts.zebracandidate).not.toContain('plans a move');
      expect(prompts.zebrainside).toContain('people/hidden-example');
    }, { 'dream.synthesize.link_manifest': 'true' });
  }, 240_000);

  test('a link candidate marked private while the child runs: what the child writes is private', async () => {
    await fixture(managed, async f => {
      await putPage(f, 'people/hidden-example', `${header({ title: 'Hidden Example', type: 'person' })}Hidden Example plans a move.`);
      await chat(f, 'conversations/open', 'zebralate');
    }, async f => {
      stubSynthesis(async (_word, prompt) => { expect(prompt).toContain('plans a move'); await mark(f, 'people/hidden-example', { visibility: 'private' }); });
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebralate', true);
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

  test('a member connection, a stopped run and a conversation opened again: the next runs still pass', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebraagain', { visibility: 'private' }), async f => {
      await f.engine.setConfig(STDIO_MEMBER_KEY, 'bob-example');
      stubSynthesis();
      await synthesizeStopped(f);
      await mark(f, 'conversations/closed', { visibility: 'world' });
      for (let run = 0; run < 2; run++) {
        expect((await synthesize(f)).status).not.toBe('fail');
        await expectMark(f, 'zebraagain', true);
      }
    });
  }, 240_000);

  for (const when of ['before', 'after']) test(`a transcript file whose header is marked private while its child runs, ${when} the write`, async () => {
    let file = '';
    const closeFile = () => writeFileSync(file, `${header({ title: 'Plain', visibility: 'private' })}${talk('zebrafile')}`);
    await fixture(managed, async f => {
      file = join(f.corpus, 'plain.txt');
      writeFileSync(file, `${header({ title: 'Plain' })}${talk('zebrafile')}`);
      freezeCorpusSessions(f.corpus, f.sourceId);
    }, async f => {
      stubSynthesis(async () => { if (when === 'before') closeFile(); });
      await runPhaseSynthesize(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false,
        yieldDuringPhase: async () => { if (when === 'after' && (await outputs(f)).length) closeFile(); } });
      await expectMark(f, 'zebrafile', true);
    });
  }, 240_000);

  test('a job picked up again after its private page was stored: the page counts, and nothing is paid twice', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebraresumed', { visibility: 'private' }), async f => {
      let paid = 0;
      stubSynthesis(async () => { paid++; });
      await synthesizeStopped(f);
      const [job] = await f.engine.executeRaw<{ id: number }>("SELECT id FROM minion_jobs WHERE data->>'source_id'=$1 ORDER BY id DESC LIMIT 1", [f.sourceId]);
      await f.engine.executeRaw("UPDATE subagent_tool_executions SET status='pending', output=NULL, ended_at=NULL WHERE job_id=$1", [job!.id]);
      await f.engine.executeRaw('DELETE FROM subagent_messages WHERE job_id=$1', [job!.id]);
      await f.engine.executeRaw("UPDATE minion_jobs SET status='waiting', result=NULL, finished_at=NULL, started_at=NULL, lock_token=NULL, lock_until=NULL, queue='marks-resume' WHERE id=$1", [job!.id]);
      await synth.runSubagentsInline(f.engine, new MinionQueue(f.engine), 'marks-resume');
      expect((await f.engine.executeRaw('SELECT status, error_text FROM minion_jobs WHERE id=$1', [job!.id]))[0]).toEqual({ status: 'completed', error_text: null });
      expect((await synthesize(f)).status).not.toBe('fail');
      expect([paid, (await outputs(f)).length]).toEqual([1, 1]);
      await expectMark(f, 'zebraresumed', true);
    });
  }, 240_000);

  test('a write sent again gets its receipt, also when the conversation was marked private in between; another job\'s text gets none', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebrareplay'), async f => {
      const call = childTools(f, { made_from: { transcript: `gbrain-page://${f.sourceId}/conversations/closed` } });
      const page = (name: string) => ({ slug: `wiki/personal/reflections/${name}`, content: `${header({ title: name, type: 'note' })}A lasting thought about zebrareplay.` });
      const open = { ...page('open'), request_id: randomUUID() };
      await call('brain_put_page', open);
      await mark(f, 'conversations/closed', { visibility: 'private' });
      const single = { ...page('single'), request_id: 'any-id-1' }, batch = { request_id: randomUUID(), pages: [page('first'), page('second')] };
      await call('brain_put_page', single);
      await call('brain_put_pages', batch);
      expect((await outputs(f)).map(p => [p.slug.split('/').pop(), p.visibility])).toEqual([['first', 'private'], ['open', null], ['second', 'private'], ['single', 'private']]);
      expect((await call('brain_put_page', open)).slug).toBe(open.slug);
      expect((await call('brain_put_page', single)).slug).toBe(single.slug);
      expect(((await call('brain_put_pages', batch)).pages as Array<{ state: string }>).map(p => p.state)).toEqual(['committed', 'committed']);
      await expect(call('brain_put_page', { ...single, content: `${single.content} More.` })).rejects.toThrow();
      await expect(call('brain_get_page', { slug: single.slug })).rejects.toThrow('not found');
    });
  }, 240_000);

  test('checking quotes against private reflections leaves a page its owner opened as it is', async () => {
    const quote = 'We agreed that zebraquoted should survive every tool because reliable memories matter.';
    const page = (visibility: string) => `${header({ title: 'Theme', type: 'note', visibility, dream_generated: true })}They said "${quote.replace('survive', 'outlive')}" and "Nobody ever wrote this zebramade sentence anywhere at all."`;
    await fixture(managed, async f => {
      await putPage(f, 'wiki/personal/reflections/closed', `${header({ title: 'Closed', type: 'note', visibility: 'private' })}${quote}`);
      await putPage(f, 'wiki/personal/patterns-private/opened', page('world'));
      await putPage(f, 'wiki/personal/patterns-private/kept', page('private'));
    }, async f => {
      const stored = async (name: string) => JSON.stringify((await f.engine.readPageSnapshot(`wiki/personal/patterns-private/${name}`, { sourceId: f.sourceId }))!.page);
      const before = [await stored('opened'), await stored('kept')];
      __setChatTransportForTests(async opts => ({ text: 'Saved.', blocks: [{ type: 'text', text: 'Saved.' }], stopReason: 'end', usage, model: opts.model!, providerId: 'anthropic' }));
      const { details } = await runPhasePatterns(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, once: true, cycleDate: '2026-10-07' });
      expect(details).toMatchObject({ private_pass: { details: { quote_verify: { pages: 1, repaired: 1, quarantined: 1 } } } });
      expect(await stored('opened')).toBe(before[0]!);
      const kept = await stored('kept');
      expect(kept).not.toBe(before[1]!);
      expect(kept).toContain('reflections/closed');
      expect(kept).toContain('"visibility":"private"');
    });
  }, 240_000);

  test('only a job whose every page is private reads and replaces private pages, inside its own folder', async () => {
    await fixture(managed, async f => {
      const page = (slug: string, extra: Record<string, unknown>) => putPage(f, slug, `${header({ title: 'Theme', type: 'note', ...extra })}A lasting thought about zebrasecret.`);
      await page('wiki/personal/reflections/closed', { visibility: 'private' });
      await page('wiki/personal/reflections/named', { visibility: 'private', readable_by: ['bob-example'] });
      await page('wiki/personal/elsewhere', { visibility: 'private' });
    }, async f => {
      const slug = 'wiki/personal/reflections/closed';
      const revision = async (page: string) => (await f.engine.readPageSnapshot(page, { sourceId: f.sourceId }))!.revision;
      const write = async (data: Record<string, unknown>, page: string) =>
        childTools(f, data)('brain_put_page', { slug: page, expected_revision: await revision(page), content: `${header({ title: 'Theme', type: 'note' })}Replaced.` });
      for (const data of [{}, { reads_private: true }, { private_output: true }]) {
        await expect(childTools(f, data)('brain_get_page', { slug })).rejects.toThrow('not found');
        await expect(write(data, slug)).rejects.toThrow('not found');
      }
      expect(privateMarkRule({ prompt: '', private_output: true, reads_private: true }, { clientId: 'example' })).toEqual({});
      const own = { private_output: true, reads_private: true };
      for (const page of ['wiki/personal/reflections/named', 'wiki/personal/elsewhere']) await expect(write(own, page)).rejects.toThrow();
      expect(JSON.stringify(await childTools(f, own)('brain_get_page', { slug }))).toContain('zebrasecret');
      await write(own, slug);
      expect((await outputs(f)).map(p => [p.slug.split('/').pop(), p.visibility, p.body.trim()])).toEqual([['closed', 'private', 'Replaced.'], ['named', 'private', 'A lasting thought about zebrasecret.']]);
    });
  }, 240_000);

  test('the mark changes nothing else on a page a child sends', async () => {
    await fixture(managed, f => putPage(f, 'people/person-example', `${header({ title: 'Person Example', type: 'person', tags: ['friend'] })}Known to all.`), async f => {
      const call = childTools(f, { private_output: true });
      const { revision } = (await f.engine.readPageSnapshot('people/person-example', { sourceId: f.sourceId }))!;
      await call('brain_put_page', { slug: 'people/person-example', content: `${header({ title: 'Person Example' })}Known to all. A lasting thought about zebraperson.`, expected_revision: revision });
      const { page } = (await f.engine.readPageSnapshot('people/person-example', { sourceId: f.sourceId }))!;
      expect([page.type, page.title, page.frontmatter.visibility]).toEqual(['person', 'Person Example', 'private']);
    });
    for (const content of ['Body only words', '# A heading\n\nBody', '---\r\ntitle: T\r\nvisibility: world\r\n---\r\nBody', '---\ntitle: T\naccess: open\nvisibility: >\n  world\n---\nBody', '---\ntitle: Call: part one: notes\n---\nBody',
      '---\nNo header, a rule.\n\n---\n\nBody']) {
      const marked = withPrivateMark(content, 'people/x'), [before, after] = [content, marked].map(text => parseMarkdown(text, 'people/x.md')) as [ReturnType<typeof parseMarkdown>, ReturnType<typeof parseMarkdown>];
      expect([after.frontmatter.visibility, after.title, after.type]).toEqual(['private', before.title, before.type]);
      expect(after.compiled_truth).toContain('Body');
      expect(withPrivateMark(marked, 'people/x')).toBe(marked);
    }
  }, 240_000);

  test('a private page too large for one row closes a file with the same text', async () => {
    const large = Array.from({ length: 24_000 }, (_, i) => `Speaker ${i}: line about zebralarge number ${i} and nothing else.`).join('\n\n');
    await fixture(managed, f => chat(f, 'conversations/large', 'zebralarge', { visibility: 'private' }), async f => {
      if (managed) return;
      await putPage(f, 'conversations/large', `${header({ title: 'Large', type: 'conversation', visibility: 'private' })}${large}`);
      expect((await f.engine.executeRaw<{ parts: boolean }>("SELECT compiled_truth IS NULL AS parts FROM pages WHERE source_id=$1 AND slug='conversations/large'", [f.sourceId]))[0]!.parts).toBe(true);
      expect([...await privateTranscripts(f.engine, [{ filePath: '/x/a.txt', content: large }, { filePath: '/x/b.txt', content: `${large} More.` }], { missing: 'private' })]).toEqual(['/x/a.txt']);
    });
  }, 240_000);

  for (const when of ['before', 'during']) test(`a child that works in steps, its conversation marked private ${when} the run: no other page gets a line from it`, async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebrasteps', when === 'before' ? { visibility: 'private' } : {}), async f => {
      let step = 0;
      __setChatTransportForTests(async opts => {
        const reply = (blocks: unknown[], text = '') => ({ text, blocks, stopReason: text ? 'end' : 'tool_calls', usage, model: opts.model!, providerId: 'anthropic' }) as never;
        const say = (text: string) => reply([{ type: 'text', text }], text);
        if ((opts.system ?? '').startsWith('You triage a conversation transcript')) return say(JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [], entities: [], reasons: ['durable insight'] }));
        if (++step === 1 && when === 'during') await mark(f, 'conversations/closed', { visibility: 'private' });
        const hash = /([0-9a-f]{6})/.exec(/hash suffix[^\n]*/i.exec(String(opts.messages?.[0]?.content ?? ''))?.[0] ?? '')?.[1] ?? 'abcdef';
        if (step === 1) return reply([{ type: 'tool-call', toolCallId: 't-1', toolName: 'brain_put_page', input: { slug: `wiki/personal/reflections/session-${hash}`, content: `${header({ title: 'Session', type: 'note' })}A lasting thought about zebrasteps with [[people/example]].` } }]);
        if (step === 2 && opts.tools?.some(t => t.name === 'brain_add_timeline_entry')) return reply([{ type: 'tool-call', toolCallId: 't-2', toolName: 'brain_add_timeline_entry', input: { slug: 'people/example', date: '2026-10-07', summary: 'A lasting thought about zebrasteps', source: 'conversation' } }]);
        return say('Done.');
      });
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebrasteps', true);
      expect((await f.engine.executeRaw("SELECT 1 FROM timeline_entries t JOIN pages p ON p.id=t.page_id WHERE p.source_id=$1 AND t.summary LIKE '%zebrasteps%'", [f.sourceId])).length).toBe(0);
    }, { 'dream.synthesize.mode': 'agentic' });
  }, 240_000);

  test('a private page of any stored type, and a checkout known only by sync.repo_path, close the file that belongs to them', async () => {
    const session = randomUUID();
    await fixture(managed, async f => {
      await putPage(f, 'exports/board-call', `${header({ title: 'Board call', type: 'concept', visibility: 'private', transcript_import: { harness: 'codex', session_id: session, version: 1, part: 1, of: 1 } })}Minutes.`);
      writeFileSync(join(f.corpus, `${session}.txt`), `[user]\n${talk('zebraconcept')}`);
      freezeCorpusSessions(f.corpus, f.sourceId);
    }, async f => {
      stubSynthesis();
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebraconcept', true);
      if (managed) return;
      const before = (await f.engine.executeRaw<{ local_path: string | null }>("SELECT local_path FROM sources WHERE id='default'"))[0]!.local_path;
      await f.engine.executeRaw("UPDATE sources SET local_path=NULL WHERE id='default'");
      await f.engine.setConfig('sync.repo_path', f.root);
      try {
        await f.engine.putPage('meetings/sync', { type: 'meeting', title: 'Sync', compiled_truth: 'Minutes.', timeline: '', frontmatter: { visibility: 'private' } } as never, { sourceId: 'default' });
        const file = join(f.root, 'meetings', 'sync.md');
        expect([...await privateTranscripts(f.engine, [{ filePath: file, content: talk('zebrarepo') }], { missing: 'private' })]).toEqual([file]);
      } finally {
        await f.engine.executeRaw("DELETE FROM pages WHERE source_id='default' AND slug='meetings/sync'");
        await f.engine.executeRaw("DELETE FROM config WHERE key='sync.repo_path'");
        await f.engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [before]);
      }
    });
  }, 240_000);

  test('marked private while the child runs and stopped right after it wrote: the page was private from its first write', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebrarace'), async f => {
      stubSynthesis(async () => { await mark(f, 'conversations/closed', { visibility: 'private' }); });
      const controller = new AbortController();
      const stopped = await runPhaseSynthesize(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, signal: controller.signal,
        yieldDuringPhase: async () => { if ((await outputs(f)).length) controller.abort(); } });
      expect(stopped.status).toBe('fail');
      await expectMark(f, 'zebrarace', true);
      await disposePersistenceConsumer(f.engine);
      expect((await synthesize(f)).status).toBe('ok');
      await expectMark(f, 'zebrarace', true);
    });
  }, 240_000);

  test('a job of an older build, known only by its transcript, saves its page private', async () => {
    await fixture(managed, f => chat(f, 'conversations/closed', 'zebraolderjob', { visibility: 'private' }), async f => {
      const raw_source = `gbrain-page://${f.sourceId}/conversations/closed`;
      const tools = buildBrainTools({ subagentId: 1, engine: f.engine, config: { engine: f.engine.kind } as never, sourceId: f.sourceId,
        allowedSlugPrefixes: ['wiki/personal/reflections/*', 'people/*'], ...privateMarkRule({ prompt: '', dream_output: { raw_source } } as never, null) });
      const call = (name: string, input: Record<string, unknown>) => tools.find(t => t.name === name)!.execute(input, { engine: f.engine, jobId: 1, remote: true } as never);
      const page = { slug: 'wiki/personal/reflections/older-job', content: `${header({ title: 'Older', type: 'note', visibility: 'world' })}A lasting thought about zebraolderjob.` };
      await call('brain_put_page', page);
      await expectMark(f, 'zebraolderjob', true);
      await expect(call('brain_add_timeline_entry', { slug: 'people/example', date: '2026-10-07', summary: 'zebraolderjob moved' })).rejects.toThrow('marked private');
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
      expect(await outputs(f, 'wiki/personal/patterns-private/')).toEqual([]);
    }, { 'dream.patterns.private': 'false' });
  }, 240_000);

  test('private reflections get patterns of their own, on private pages that the next run finds and updates', async () => {
    await fixture(managed, async f => {
      await chat(f, 'conversations/closed', 'zebrasource', { access: 'private' });
      const reflection = (slug: string, word: string, extra: Record<string, unknown> = {}) =>
        putPage(f, `wiki/personal/reflections/${slug}`, `${header({ title: slug, type: 'note', ...extra })}A lasting thought about ${word}.`);
      await reflection('open', 'zebraopen');
      await reflection('visibility', 'zebravisibility', { visibility: 'private' });
      await reflection('access', 'zebraaccess', { access: 'private' });
      await reflection('older', 'zebraolder', { raw_source: `gbrain-page://${f.sourceId}/conversations/closed` });
      await reflection('named', 'zebranamed', { readable_by: ['bob-example'] });
    }, async f => {
      const prompts: string[] = [], answers: string[] = [], tools: string[][] = [];
      let round = 'first', turn = 0;
      const theme = (kind: string, extra = '') => `${header({ title: 'Theme', type: 'note' })}A lasting thought, theme zebra${round}${kind}.${extra}`;
      __setChatTransportForTests(async opts => {
        if ((opts.messages?.length ?? 0) === 1) { prompts.push(String(opts.messages![0]!.content)); tools.push((opts.tools ?? []).map(t => t.name)); turn = 0; }
        else answers.push(JSON.stringify(opts.messages!.at(-1)));
        const own = prompts.at(-1)!.includes('zebravisibility');
        const slug = `wiki/personal/patterns${own ? '-private' : ''}/theme`;
        const revision = /\\?"revision\\?":\s*\\?"([^"\\]+)/.exec(answers.at(-1) ?? '')?.[1];
        const calls = !own ? (round === 'first' ? [{ toolName: 'brain_put_page', input: { slug, content: theme('open') } }] : [])
          : round === 'first' ? [{ toolName: 'brain_put_page', input: { slug: 'wiki/personal/patterns/elsewhere', content: theme('elsewhere') } }, { toolName: 'brain_put_page', input: { slug, content: theme('own') } }]
            : [{ toolName: 'brain_search', input: { query: 'lasting thought theme' } }, { toolName: 'brain_get_page', input: { slug, include_content: true } },
              { toolName: 'brain_put_page', input: { slug, expected_revision: revision, content: theme('own', ' Seen again.') } }];
        const next = calls[turn++];
        return { text: next ? '' : 'Saved.', blocks: next ? [{ type: 'tool-call', toolCallId: `p-${prompts.length}-${turn}`, ...next }] : [{ type: 'text', text: 'Saved.' }],
          stopReason: next ? 'tool_calls' : 'end', usage, model: opts.model!, providerId: 'anthropic' };
      });
      const patterns = () => runPhasePatterns(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, once: true, cycleDate: '2026-10-07' });
      const first = await patterns();
      expect(first).toMatchObject({ status: 'ok', details: { reflections_private: 3, patterns_written: 2, private_pass: { status: 'ok' } } });
      expect(prompts).toHaveLength(2);
      const [open, own] = prompts;
      for (const word of ['zebravisibility', 'zebraaccess', 'zebraolder', 'zebranamed']) expect(open).not.toContain(word);
      for (const word of ['zebravisibility', 'zebraaccess', 'zebraolder']) expect(own).toContain(word);
      for (const word of ['zebraopen', 'zebranamed']) expect(own).not.toContain(word);
      expect(tools[1]).not.toContain('brain_add_timeline_entry');
      const pages = () => outputs(f, 'wiki/personal/patterns');
      expect((await pages()).map(p => [p.slug, p.visibility])).toEqual([['wiki/personal/patterns-private/theme', 'private'], ['wiki/personal/patterns/theme', null]]);
      expect(await othersRead(f, 'theme zebrafirstopen')).toBe(true);
      expect(await othersRead(f, 'theme zebrafirstown')).toBe(false);
      const jobs = JSON.stringify(await dispatchToolCall(f.engine, 'list_jobs', { limit: 5 }, { remote: true, transport: 'stdio', sourceId: f.sourceId, takesHoldersAllowList: ['world'], surface: 'full' }));
      expect(jobs).toContain('zebraopen');
      for (const word of ['zebravisibility', 'zebraaccess', 'zebraolder']) expect(jobs).not.toContain(word);
      const file = () => readFileSync(join(f.root, 'wiki/personal/patterns-private/theme.md'), 'utf8');
      expect(file()).toContain('visibility: private');

      round = 'second';
      answers.length = 0;
      await mark(f, 'wiki/personal/reflections/visibility', {}, 'A lasting thought about zebravisibility, again.');
      expect((await patterns()).details).toMatchObject({ private_pass: { status: 'ok', details: { patterns_written: 1 } } });
      expect(answers.join('')).toContain('zebrafirstown');
      expect((await pages()).map(p => [p.visibility, /theme (\w+)/.exec(p.body)?.[1]])).toEqual([['private', 'zebrasecondown'], [null, 'zebrafirstopen']]);
      expect(await othersRead(f, 'theme zebrasecondown')).toBe(false);
      expect(file()).toContain('visibility: private');
    });
  }, 240_000);

  test('a page already saved open for everyone takes the mark in the database and in its file; other pages get no line from it', async () => {
    await fixture(managed, async f => {
      await putPage(f, 'wiki/personal/reflections/open', `${header({ title: 'Open', type: 'note' })}A lasting thought about zebraopen.`);
      await putPage(f, 'wiki/personal/patterns/theme', `${header({ title: 'Theme', type: 'note', visibility: 'world' })}An earlier theme.`);
      await putPage(f, 'wiki/people/alice-example', `${header({ title: 'Alice', type: 'person' })}Alice.`);
    }, async f => {
      let turn = 0;
      const answers: string[] = [];
      const revision = (await f.engine.readPageSnapshot('wiki/personal/patterns/theme', { sourceId: f.sourceId }))!.revision;
      const calls = [{ toolName: 'brain_put_page', input: { slug: 'wiki/personal/patterns/theme', expected_revision: revision, content: `${header({ title: 'Theme', type: 'note', visibility: 'world' })}A lasting thought, theme zebratheme, in [[wiki/personal/reflections/open]].` } },
        { toolName: 'brain_add_timeline_entry', input: { slug: 'wiki/people/alice-example', date: '2026-10-07', summary: 'zebraline: a lasting thought' } }];
      __setChatTransportForTests(async opts => {
        answers.push(JSON.stringify(opts.messages?.at(-1) ?? ''));
        const next = calls[turn++];
        if (turn === 2) await mark(f, 'wiki/personal/reflections/open', { visibility: 'private' });
        return { text: next ? '' : 'Saved.', blocks: next ? [{ type: 'tool-call', toolCallId: `t-${turn}`, ...next }] : [{ type: 'text', text: 'Saved.' }],
          stopReason: next ? 'tool_calls' : 'end', usage, model: opts.model!, providerId: 'anthropic' };
      });
      expect((await runPhasePatterns(f.engine, { brainDir: f.root, sourceId: f.sourceId, dryRun: false, once: true, cycleDate: '2026-10-07' })).status).toBe('ok');
      expect(answers.join('')).toContain('marked private');
      expect(await othersRead(f, 'zebraline')).toBe(false);
      expect(await othersRead(f, 'zebratheme')).toBe(false);
      expect((await outputs(f, 'wiki/personal/patterns/')).map(p => p.visibility)).toEqual(['private']);
      const file = readFileSync(join(f.root, 'wiki/personal/patterns/theme.md'), 'utf8');
      expect(file).toContain('visibility: private');
      expect(file).not.toContain('visibility: world');
    });
  }, 240_000);
});

// Last in this file: a brain that once held an owner-only source keeps its reads guarded from then on.
test('a file in an owner-only source is private, with or without a page, also inside the folder of an open source', async () => {
  await fixture(false, async f => {
    await putPage(f, 'closed-folder/call', `${header({ title: 'Call', type: 'meeting' })}The minutes.`);
    await f.engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{"owner_only":true}'::jsonb)`, [`${f.sourceId}-own`, join(f.root, 'closed-folder')]);
  }, async f => {
    const files = ['closed-folder/call.md', 'closed-folder/unsynced.md', 'open-folder/call.md'].map(path => ({ filePath: join(f.root, path), content: talk('zebraownersource') }));
    expect([...await privateTranscripts(f.engine, files, { missing: 'private' })].sort()).toEqual(files.slice(0, 2).map(file => file.filePath).sort());
  });
}, 60_000);
