/**
 * What a whole-page save does to the facts already filed on the page (src/core/facts/page-save-facts.ts):
 * an automatic fact goes with the text it was extracted from, and a fact someone added is retired only by a writer that
 * had it in front of it. PGLite; Postgres when DATABASE_URL is set.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { pathologicalArms } from './pathological/harness.ts';
import { FACTS_FENCE, managedSource } from './pathological/managed-fixture.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { fenceUnfencedFacts, planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { factTextGone } from '../src/core/facts/filed-facts.ts';

const SLUG = 'notes/daily-report-example';
const ROW = (n: number, claim: string, visibility = 'world') => `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium |  |  | report-example |  |`;
const PAGE = (body: string, rows?: string) => `---\ntitle: Daily report\ntype: note\n---\n# Daily report\n\nThis synthetic report is written again by a program every hour, always whole and from the latest numbers.\n\n${body}\n${rows === undefined ? '' : `\n${FACTS_FENCE(rows)}`}`;
const OWNER = 'The owner prefers the morning reading';

type Reply = Record<string, any>;
interface Brain { engine: BrainEngine; sourceId: string; file: string;
  op(name: string, params: Record<string, unknown>, remote?: boolean): Promise<Reply>;
  save(content: string, remote?: boolean): Promise<Reply>;
  extract(facts: string[]): Promise<void>;
  active(): Promise<string[]>; onPage(): Promise<string>; }

async function brain(databaseUrl: string | undefined, run: (b: Brain) => Promise<void>, visibility = 'world'): Promise<void> {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test' } } as never);
  let next: string[] = [];
  const vectors = new Map<string, number>();
  __setChatTransportForTests((async () => ({ text: JSON.stringify({ facts: next.map(fact => ({ fact, kind: 'fact', entity: SLUG, confidence: 0.9, notability: 'high' })) }), blocks: [], stopReason: 'end',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'test:stub', providerId: 'test' })) as never);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(text => { const e = Array(1536).fill(0); if (!vectors.has(text)) vectors.set(text, vectors.size); e[vectors.get(text)! % 1536] = 1; return e; }) })) as never);
  await managedSource(databaseUrl, async () => {}, async ({ engine, sourceId, root }) => {
    await engine.setConfig('facts.default_visibility', visibility);
    const clientId = `client-${sourceId}`;
    await engine.executeRaw(`INSERT INTO oauth_clients(client_id,client_secret_hash,client_name,scope,source_id) VALUES($1,'fixture-hash','example-client','read write',$2)`, [clientId, sourceId]);
    const base = { engine, config: { engine: engine.kind }, sourceId, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
    const ctx = (remote: boolean) => (remote ? { ...base, remote: true, transport: 'http', isCallable: () => true, auth: { token: 'fixture', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId } }
      : { ...base, remote: false }) as unknown as OperationContext;
    const op: Brain['op'] = async (name, params, remote = false) => await operationsByName[name]!.handler(ctx(remote), params) as Reply;
    await run({ engine, sourceId, file: join(root, `${SLUG}.md`), op,
      save: async (content, remote = false) => {
        const prior = await engine.readPageSnapshot(SLUG, { sourceId });
        const reply = await op('put_page', { slug: SLUG, content, request_id: randomUUID(), ...(prior ? { expected_revision: prior.revision } : {}) }, remote);
        expect(reply.state).toBe('committed');
        return reply;
      },
      extract: async facts => {
        next = facts;
        for (let i = 0; i < 100 && (await engine.executeRaw("SELECT 1 FROM persistence_effects WHERE kind='facts-backstop' AND state IN ('queued','running')")).length; i++) await Bun.sleep(50);
        const jobs = await engine.executeRaw<{ id: number; data: unknown }>("SELECT id, data FROM minion_jobs WHERE name='facts-absorb' AND status IN ('waiting','delayed') ORDER BY id");
        expect(jobs.length).toBeGreaterThan(0);
        for (const job of jobs) {
          const data = typeof job.data === 'string' ? JSON.parse(job.data) : job.data;
          await makeFactsAbsorbHandler(engine)({ id: job.id, data, signal: new AbortController().signal, updateProgress: async () => {}, log: async () => {} } as never);
          await engine.executeRaw("UPDATE minion_jobs SET status='completed', finished_at=now() WHERE id=$1", [job.id]);
        }
      },
      active: async () => (await engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL ORDER BY fact', [sourceId, SLUG])).map(row => row.fact),
      onPage: async () => (await engine.readPageSnapshot(SLUG, { sourceId }))!.page.compiled_truth,
    });
  });
}
const remember = (b: Brain, fact = OWNER, visibility = 'world') => b.op('remember', { fact, entity: SLUG, provenance: 'test', content_origin: 'user_said', visibility, request_id: randomUUID() });

afterEach(() => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); });

test('factTextGone: a changed number, a removed sentence, and text that stays', () => {
  const before = 'Steps today were 8,120. Sleep lasted 7.2 hours.\nThe trend is rising.';
  expect(factTextGone('Steps were 8120 today', before, 'Steps today were 9,400. Sleep lasted 7.2 hours.\nThe trend is rising.')).toBe(true);
  expect(factTextGone('Sleep lasted 7.2 hours', before, 'Steps today were 9,400. Sleep lasted 7.2 hours.\nThe trend is rising.')).toBe(false);
  expect(factTextGone('The trend is rising', before, 'Steps today were 8,120. Sleep lasted 7.2 hours.')).toBe(true);
  expect(factTextGone('Unrelated claim', before, 'Something else.')).toBe(false);
});

for (const { backend, databaseUrl } of pathologicalArms()) describe(`[${backend}] page saves and filed facts`, () => {
  for (const remote of [false, true]) {
    const who = remote ? 'remote' : 'local';
    test(`${who}: a page saved again without a table drops the automatic facts of the text it replaced and keeps the owner's`, async () => {
      await brain(databaseUrl, async b => {
        await b.save(PAGE('Steps today were 1000.\nThe trend is rising.'), remote);
        await b.extract(['Steps were 1000 today', 'The trend is rising']);
        await remember(b);
        for (const steps of [2000, 3000]) {
          await b.save(PAGE(`Steps today were ${steps}.\nThe trend is rising.`), remote);
          await b.extract([`Steps were ${steps} today`, 'The trend is rising']);
        }
        expect(await b.active()).toEqual(['Steps were 3000 today', OWNER, 'The trend is rising'].sort());
        const page = await b.onPage();
        expect(page).toContain(OWNER);
        expect(page).not.toMatch(/\| Steps were [12]000 today/);
      });
    }, 180_000);

    test(`${who}: a page saved with its own table keeps the owner's fact in it, on a stable row, and says so`, async () => {
      await brain(databaseUrl, async b => {
        const content = PAGE('Report text.', [ROW(1, 'Report row one'), ROW(2, 'Report row two')].join('\n'));
        await b.save(PAGE('Report text.'), remote);
        await remember(b);
        const reply = await b.save(content, remote);
        const [{ id }] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1', [OWNER]) as [{ id: number }];
        expect(reply.facts_kept.facts).toEqual([expect.objectContaining({ id: String(id), fact: OWNER })]);
        if (remote) expect(reply.facts_kept.facts[0].forget.mcp).toEqual({ tool: 'forget', arguments: { id: String(id), source_id: b.sourceId } });
        else expect(reply.facts_kept.facts[0].forget.argv).toEqual(['gbrain', 'forget', String(id), '--source', b.sourceId]);
        expect(JSON.stringify(reply)).not.toContain('_facts_kept');
        const saved = await b.onPage();
        expect(await b.active()).toEqual(['Report row one', 'Report row two', OWNER].sort());
        const again = await b.save(content, remote);
        expect(again.noop).toBe(true);
        expect(again.facts_kept.facts[0].fact).toBe(OWNER);
        expect(await b.onPage()).toBe(saved);
        const receipt = await b.op('get_write_request', { request_id: again.request_id }, remote);
        expect(receipt.facts_kept.facts[0].fact).toBe(OWNER);
        await b.save(PAGE('Report text changed.', ROW(1, 'Report row three')), remote);
        expect(await b.active()).toEqual(['Report row three', OWNER].sort());
      });
    }, 180_000);

    test(`${who}: put_pages names the kept fact per page`, async () => {
      await brain(databaseUrl, async b => {
        await b.save(PAGE('Report text.'), remote);
        await remember(b);
        const prior = await b.engine.readPageSnapshot(SLUG, { sourceId: b.sourceId });
        const reply = await b.op('put_pages', { request_id: randomUUID(), pages: [{ slug: SLUG, content: PAGE('Report text.', ROW(1, 'Report row one')), expected_revision: prior!.revision }] }, remote);
        expect(reply.state).toBe('committed');
        expect(reply.pages[0].facts_kept.facts[0].fact).toBe(OWNER);
        expect(await b.active()).toContain(OWNER);
      });
    }, 180_000);
  }

  test('remote: a private owner fact survives a save with its own table, and the reply gives neither its text nor its number', async () => {
    await brain(databaseUrl, async b => {
      await b.save(PAGE('Report text.'));
      await remember(b, OWNER, 'private');
      for (const rows of ['Report row one', 'Report row two']) {
        const reply = await b.save(PAGE('Report text.', ROW(1, rows)), true);
        expect(await b.active()).toEqual([rows, OWNER].sort());
        expect(reply.facts_kept.message).toBeString();
        expect(reply.facts_kept.facts).toBeUndefined();
        expect(JSON.stringify(reply)).not.toContain(OWNER);
        const receipt = await b.op('get_write_request', { request_id: reply.request_id }, true);
        expect(JSON.stringify(receipt)).not.toContain(OWNER);
        expect(receipt.facts_kept).toEqual(reply.facts_kept);
      }
    });
  }, 180_000);

  test('remote: private automatic facts of replaced text are not restored', async () => {
    await brain(databaseUrl, async b => {
      await b.save(PAGE('Steps today were 1000.'), true);
      await b.extract(['Steps were 1000 today']);
      await remember(b);
      await b.save(PAGE('Steps today were 2000.'), true);
      await b.extract(['Steps were 2000 today']);
      expect(await b.active()).toEqual(['Steps were 2000 today', OWNER].sort());
      await b.save(PAGE('Steps today were 3000.', ROW(1, 'Report row one')), true);
      expect(await b.active()).toEqual(['Report row one', OWNER].sort());
    }, 'private');
  }, 180_000);

  test("a fact written into the page's file stays when a program saves its own table", async () => {
    await brain(databaseUrl, async b => {
      await b.save(PAGE('Report text.', ROW(1, 'Report row one')));
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace(ROW(1, 'Report row one'), `${ROW(1, 'Report row one')}\n| 2 | ${OWNER} | fact | 1.0 | world | medium |  |  | by hand |  |`));
      await runImport(b.engine, [dirname(dirname(b.file)), '--source', b.sourceId, '--no-embed']);
      expect(await b.active()).toContain(OWNER);
      await b.save(PAGE('Report text.', ROW(1, 'Report row two')));
      expect(await b.active()).toEqual(['Report row two', OWNER].sort());
    });
  }, 180_000);

  test("an owner fact a table-less save left out of the file is no deletion when the file gets a new table", async () => {
    await brain(databaseUrl, async b => {
      await b.save(PAGE('Report text.'));
      await remember(b);
      await b.save(PAGE('Report text changed.'));
      expect(await b.onPage()).not.toContain(OWNER);
      writeFileSync(b.file, `${readFileSync(b.file, 'utf8').trimEnd()}\n\n${FACTS_FENCE(ROW(1, 'Written by hand'))}`);
      await runImport(b.engine, [dirname(dirname(b.file)), '--source', b.sourceId, '--no-embed']);
      expect(await b.active()).toEqual([OWNER, 'Written by hand']);
      await fenceUnfencedFacts(b.engine, await planUnfencedFacts(b.engine, { sourceId: b.sourceId }));
      expect(await b.onPage()).toContain(OWNER);
      writeFileSync(b.file, readFileSync(b.file, 'utf8').split('\n').filter(line => !line.includes(OWNER)).join('\n'));
      await runImport(b.engine, [dirname(dirname(b.file)), '--source', b.sourceId, '--no-embed']);
      expect(await b.active()).toEqual(['Written by hand']);
    });
  }, 180_000);

  test("a writer that read the page and deletes the owner's line withdraws it; so does an empty table", async () => {
    await brain(databaseUrl, async b => {
      await b.save(PAGE('Steps today were 1000.'));
      await b.extract(['Steps were 1000 today']);
      await remember(b);
      const read = await b.op('get_page', { slug: SLUG, include_content: true });
      const without = (read.content as string).split('\n').filter(line => !line.includes(OWNER)).join('\n');
      expect(without).not.toBe(read.content);
      const reply = await b.save(without);
      expect(reply.facts_kept).toBeUndefined();
      expect(await b.active()).toEqual(['Steps were 1000 today']);
      await remember(b, 'Second owner fact');
      await b.save(PAGE('Steps today were 1000.', ''));
      expect(await b.active()).toEqual([]);
    });
  }, 180_000);

  test('a fact the user stated that matched an automatic one is the owner\'s', async () => {
    await brain(databaseUrl, async b => {
      await b.save(PAGE('Steps today were 1000.'));
      await b.extract(['Steps were 1000 today']);
      await remember(b, 'Steps were 1000 today');
      await b.save(PAGE('Steps today were 2000.'));
      expect(await b.active()).toEqual(['Steps were 1000 today']);
    });
  }, 180_000);
});
