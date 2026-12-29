/**
 * What a whole-page save does to the facts already filed on the page (src/core/facts/page-save-facts.ts):
 * an automatic fact goes with the text it was extracted from, and a fact someone added is retired only by a writer that
 * had it in front of it. PGLite; Postgres when DATABASE_URL is set.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runImport } from '../src/commands/import.ts';
import { pathologicalArms } from './pathological/harness.ts';
import { FACTS_FENCE, managedSource } from './pathological/managed-fixture.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { WriteRequest } from '../src/core/persistence/model.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { makeFactsAbsorbHandler } from '../src/core/minions/handlers/facts-absorb.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import { fenceUnfencedFacts, planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { factTextGone } from '../src/core/facts/filed-facts.ts';

const SLUG = 'notes/daily-report-example';
const ROW = (n: number, claim: string, visibility = 'world') => `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium |  |  | report-example |  |`;
const PAGE = (body: string, rows?: string) => `---\ntitle: Daily report\ntype: note\n---\n# Daily report\n\nThis synthetic report is written again by a program every hour, always whole and from the latest numbers.\n\n${body}\n${rows === undefined ? '' : `\n${FACTS_FENCE(rows)}`}`;
const OWNER = 'The owner prefers the morning reading';

type Reply = Record<string, any>;
interface Brain { engine: BrainEngine; sourceId: string; file: string;
  op(name: string, params: Record<string, unknown>, remote?: boolean, auth?: Record<string, unknown>): Promise<Reply>;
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
    const ctx = (remote: boolean, auth: Record<string, unknown>) => (remote ? { ...base, remote: true, transport: 'http', isCallable: () => true, auth: { token: 'fixture', clientId, principal: { kind: 'oauth_client', id: clientId }, scopes: ['read', 'write'], sourceId, ...auth } }
      : { ...base, remote: false }) as unknown as OperationContext;
    const op: Brain['op'] = async (name, params, remote = false, auth = {}) => await operationsByName[name]!.handler(ctx(remote, auth), params) as Reply;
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
  expect(factTextGone('Steps were 5000 today', before, 'Steps today were 9,400.')).toBe(false);
});

const PUMP = 'Alice Example keeps the north pump on the spare battery';
test('factTextGone: a new layout or a link around the same words removes nothing', () => {
  const near = 'Valve tests start at noon';
  for (const [before, after] of [
    [`${PUMP} until spring.`, 'Alice Example keeps the north pump\non the spare battery until spring.'],
    ['Alice Example keeps the north\r\npump on the spare battery.', 'Alice Example keeps the north pump on the\nspare battery.'],
    [`${PUMP}.`, `- ${PUMP}`], ['Until spring, says Bob,\n' + PUMP, `Until spring, says Bob, ${PUMP}.`], [`${PUMP}\n${near}`, `1. ${PUMP}\n2. ${near}`], [`* ${PUMP}\n* ${near}`, `${PUMP}\n${near}`],
    [`- ${PUMP}`, '  * Alice Example keeps the north pump\n    on the spare battery'], [`# Log\n\n${PUMP}`, `# Log\n${PUMP}`],
    [`${PUMP}.`, `> ${PUMP}.`], ['> Alice Example keeps the north pump\n> on the spare battery.', `${PUMP}.`],
    [`${PUMP}.`, `**${PUMP}.** ${near}.`], [`${PUMP}.`, '__Alice Example__ keeps the *north* `pump` on the _spare battery_.'],
    [`${PUMP}.`, '[[people/alice-example|Alice Example]] keeps the north pump on the spare battery.'],
    [`${PUMP}.`, '[[people/alice-example]] keeps the north pump on the spare battery.'],
    [`${PUMP}.`, '[Alice Example](../people/alice-example.md) keeps the [north pump](https://example.com/pump_(north)) on the spare battery.'],
    [`Owner: Alice Example\n${PUMP}\nPressure: 40`, `Owner: Alice Example\n${PUMP}\nPressure: 55`],
    ['Pump: north\nBattery: spare\nKeeper: Alice Example\nPressure: 40', 'Pump: north\nBattery: spare\nKeeper: Alice Example\nPressure: 55'],
  ] as const) for (const [from, to] of [[before, after], [after, before]] as const) expect({ from, to, gone: factTextGone(PUMP, from, to) }).toEqual({ from, to, gone: false });
});

test('factTextGone: changed text is gone however it is laid out', () => {
  for (const [fact, before, after] of [
    [PUMP, `${PUMP}.`, 'Alice Example keeps the north pump on the main battery.'],
    [PUMP, 'Alice Example keeps the north pump\non the spare battery.', 'Alice Example keeps the north pump\non the main battery.'],
    [PUMP, `${PUMP}.`, 'Alice Example no longer keeps the north pump\non the spare battery.'],
    [PUMP, `- ${PUMP}`, `- ~~${PUMP}~~`], [PUMP, `${PUMP}.`, `${PUMP}?`], [PUMP, `- [ ] ${PUMP}`, `- [x] ${PUMP}`], [PUMP, `- ${PUMP}\n- Valve tests start at noon`, '- Valve tests start at noon'],
    ['The balance is 5', 'The balance is 5 today.', 'The balance is -5 today.'], ['The hotel is rated ***', 'The hotel is rated ***', 'The hotel is rated *****'],
    ['Steps were 1000 today', '**Steps** today were\n1000.', 'Steps today were\n**2000**.'],
    [PUMP, `${PUMP}.`, '[[people/bob-example|Bob Example]] keeps the north pump on the spare battery.'],
  ] as const) expect({ before, after, gone: factTextGone(fact, before, after) }).toEqual({ before, after, gone: true });
});

test('factTextGone: a long page of unclosed marks and links is read in linear time', () => {
  const started = Date.now();
  for (const mark of ['*a ', '[a', '[[a|', '[a](b', '_', '`', '> ', '- ', ' ', '\n ', '#']) factTextGone(PUMP, `${PUMP}.\n${mark.repeat(200_000)}`, mark.repeat(200_000));
  expect(Date.now() - started).toBeLessThan(20_000);
}, 60_000);

for (const { backend, databaseUrl } of pathologicalArms()) describe(`[${backend}] page saves and filed facts`, () => {
  for (const [who, remote, visibility] of [['local', false, 'world'], ['remote', true, 'world'], ['remote, private facts', true, 'private']] as const) {
    test(`${who}: a save that only lays the same text out anew keeps its automatic facts`, async () => {
      await brain(databaseUrl, async b => {
        const facts = [PUMP, 'Valve tests start at noon', 'The harbor office opens on Monday'];
        await b.save(PAGE(`${facts[0]}.\n\n- ${facts[1]}\n- ${facts[2]}`), remote);
        await b.extract(facts);
        await b.save(PAGE(`[[people/alice-example|Alice Example]] keeps the north pump\non the spare battery.\n\n* **Valve tests** start at noon\n* ${facts[2]}`), remote);
        expect(await b.active()).toEqual([...facts].sort());
        await b.save(PAGE(`${facts[0]}.\n\n${facts[1]}.\nThe harbor office opens on Tuesday.`), remote);
        expect(await b.active()).toEqual([facts[0]!, facts[1]!].sort());
      }, visibility);
    }, 180_000);
  }

  test('remote: a save without a table retires no visible fact whose text stays when the page also holds a private one', async () => {
    await brain(databaseUrl, async b => {
      const report = (steps: number) => PAGE(`Steps today were ${steps}.\nThe trend is rising.`);
      const rows = async () => (await b.engine.executeRaw<{ id: number; row_num: number; fact: string }>('SELECT id, row_num, fact FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL ORDER BY id', [b.sourceId, SLUG])).map(row => ({ ...row, id: Number(row.id) }));
      await b.save(report(1000), true);
      await b.extract(['Steps were 1000 today', 'The trend is rising']);
      await remember(b, OWNER, 'private');
      const before = await rows();
      expect(before).toHaveLength(3);
      for (const facts of [before, before]) {
        const reply = await b.save(report(1000), true);
        expect(await rows()).toEqual(facts);
        expect(reply.facts_kept).toBeUndefined();
        expect(JSON.stringify(reply)).not.toContain(OWNER);
      }
      expect(await b.onPage()).toMatch(/\| The trend is rising \|/);
      await b.save(report(2000), true);
      expect(await rows()).toEqual(before.filter(row => row.fact !== 'Steps were 1000 today'));
      await b.save(report(2000));
      expect(await b.onPage()).not.toContain('## Facts');
      await b.save(report(3000), true);
      expect(await rows()).toEqual(before.filter(row => row.fact !== 'Steps were 1000 today'));
    });
  }, 180_000);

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
        const [{ id }] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY id', [OWNER]) as [{ id: number }];
        expect(reply.facts_kept.facts).toEqual([expect.objectContaining({ id: String(id), fact: OWNER })]);
        if (remote) expect(reply.facts_kept.facts[0].forget.mcp).toEqual({ tool: 'forget', arguments: { id: String(id), source_id: b.sourceId } });
        else expect(reply.facts_kept.facts[0].forget.argv).toEqual(['gbrain', 'forget', String(id), '--source', b.sourceId]);
        expect(JSON.stringify(reply)).not.toContain('factsKept');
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

  test('added facts survive every way a save can miss them', async () => {
    await brain(databaseUrl, async b => {
      const save = async (slug: string, body: string, remote = false, extra: Record<string, unknown> = {}, op = 'put_page') => {
        const prior = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        return b.op(op, { slug, content: body.startsWith('---') ? body : PAGE(body), request_id: randomUUID(), ...(prior ? { expected_revision: prior.revision } : {}), ...extra }, remote);
      };
      const add = async (slug: string, provenance = 'test', visibility = 'world', fact = OWNER) => Number((await b.op('remember', { fact, entity: slug, provenance, content_origin: 'user_said', visibility, request_id: randomUUID() })).id);
      const live = async (id: number) => (await b.engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [id]))[0]!.active;
      const text = async (slug: string) => { const { page } = (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId }))!; return `${page.compiled_truth}\n${page.timeline}`; };
      const keeps = async (slug: string, id: number) => { expect([slug, await live(id), (await text(slug)).includes(OWNER)]).toEqual([slug, true, true]); };

      // A row the parser only reads after the import normalized it is no empty table.
      for (const [slug, row, remote, op] of [['notes/percent', ROW(1, 'Report row').replace('1.0', '90%'), false, 'put_page'], ['notes/public', ROW(1, 'Report row', 'public'), true, 'put_page'], ['notes/captured', ROW(1, 'Report row').replace('1.0', '90%'), false, 'capture']] as const) {
        await save(slug, 'Text.');
        const id = await add(slug);
        await save(slug, PAGE('Text.', row), remote, {}, op);
        await keeps(slug, id);
      }
      // A table that cannot be rewritten without loss is refused, not published without the fact.
      await save('notes/prose', 'Text.');
      const prose = await add('notes/prose');
      await expect(save('notes/prose', PAGE('Text.', `${ROW(1, 'Report row')}\nA line of prose.`))).rejects.toThrow();
      await keeps('notes/prose', prose);
      // The same number and source with other words, and the same words from another source, are not the fact.
      await save('notes/number', 'Text.');
      const number = await add('notes/number', 'report-example');
      await save('notes/number', PAGE('Text.', ROW(1, 'Report row')));
      await keeps('notes/number', number);
      await save('notes/words', 'Text.');
      const said = await add('notes/words');
      await save('notes/words', PAGE('Text.', ROW(2, OWNER)));
      await save('notes/words', PAGE('Text.', ROW(2, 'Report row')));
      await keeps('notes/words', said);
      // A remote save without a table gets one from the hidden rows; the visible fact belongs in it too.
      await save('notes/hidden', PAGE('Text.', ROW(1, '~~Old private row~~', 'private')));
      const beside = await add('notes/hidden');
      await save('notes/hidden', 'Only prose.', true);
      await keeps('notes/hidden', beside);
      // An enforced member's put runs as a local one: its reply and receipt name nothing.
      await save('notes/member', 'Text.');
      const secret = await add('notes/member', 'test', 'private');
      const reply = await save('notes/member', PAGE('Text.', ROW(1, 'Report row')), false, { keep_hidden_rows: true });
      await keeps('notes/member', secret);
      for (const seen of [reply, await b.op('get_write_request', { request_id: reply.request_id })]) {
        expect(seen.facts_kept).toEqual({ message: expect.any(String) });
        expect(JSON.stringify(seen)).not.toContain(OWNER);
      }
      // A conversation extractor's label typed by a person does not make the fact an extractor's.
      await save('notes/label', 'Text.');
      const labelled = await add('notes/label', 'cli:extract-conversation-facts');
      await save('notes/label', PAGE('Text.', ROW(1, 'Report row')));
      await keeps('notes/label', labelled);
      // A large page keeps no inline history of its table; a shorter version saved over it still keeps the fact.
      await save('notes/large', `${'A long line of example text. '.repeat(45_000)}`);
      const large = await add('notes/large');
      await save('notes/large', 'Short text.', false, { allow_empty: true });
      await save('notes/large', PAGE('Short text.', ROW(1, 'Report row')));
      await keeps('notes/large', large);
      // A row typed into the file under the program's own label is still the person's.
      const file = join(dirname(b.file), 'typed.md');
      writeFileSync(file, PAGE('Text.', ROW(1, OWNER)));
      await runImport(b.engine, [dirname(dirname(b.file)), '--source', b.sourceId, '--no-embed']);
      await save('notes/typed', PAGE('Text.', ROW(2, 'Report row')));
      expect(await text('notes/typed')).toContain(OWNER);
    });
  }, 300_000);

  test("a fact saved before its page is the save's own once it stated it, until the user states it again", async () => {
    await brain(databaseUrl, async b => {
      const row = ROW(1, OWNER), told = () => b.op('remember', { fact: OWNER, entity: SLUG, provenance: 'report-example', visibility: 'world', request_id: randomUUID() });
      const first = await told();
      await b.save(PAGE('First.', row), true);
      expect(await b.active()).toEqual([OWNER]);
      expect(String((await told()).id)).toBe(String(first.id));
      expect((await b.save(PAGE('Second.', ROW(1, 'A program fact')), true)).facts_kept).toBeDefined();
      expect(await b.active()).toEqual(['A program fact', OWNER].sort());
    });
    await brain(databaseUrl, async b => {
      await b.op('remember', { fact: OWNER, entity: SLUG, provenance: 'report-example', visibility: 'world', request_id: randomUUID() });
      await b.save(PAGE('First.', ROW(1, OWNER)), true);
      expect((await b.save(PAGE('Second.', ROW(1, 'A program fact')), true)).facts_kept).toBeUndefined();
      expect(await b.active()).toEqual(['A program fact']);
    });
  }, 180_000);

  test('a struck copy, a changed cell or a used row number does not cost an added fact', async () => {
    await brain(databaseUrl, async b => {
      const root = dirname(dirname(b.file)), imported = () => runImport(b.engine, [root, '--source', b.sourceId, '--no-embed']);
      const save = async (slug: string, body: string) => {
        const prior = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        await b.op('put_page', { slug, content: body, request_id: randomUUID(), ...(prior ? { expected_revision: prior.revision } : {}) });
      };
      const add = async (slug: string, provenance = 'test') => Number((await b.op('remember', { fact: OWNER, entity: slug, provenance, content_origin: 'user_said', visibility: 'world', request_id: randomUUID() })).id);
      const live = async (id: number) => (await b.engine.executeRaw<{ active: boolean }>('SELECT expired_at IS NULL AS active FROM facts WHERE id=$1', [id]))[0]!.active;
      const typed = (slug: string, row: string) => { const file = join(root, `${slug}.md`); writeFileSync(file, `${readFileSync(file, 'utf8').trimEnd()}\n\n${FACTS_FENCE(row)}`); };

      // Another source's struck copy on the fact's row number: in a save, then in a file edit after a save without a table.
      await save('notes/struck', PAGE('Text.'));
      const struck = await add('notes/struck');
      await save('notes/struck', PAGE('Text.', ROW(1, `~~${OWNER}~~`)));
      expect(await live(struck)).toBe(true);
      await save('notes/struck-file', PAGE('Text.'));
      const inFile = await add('notes/struck-file');
      await save('notes/struck-file', PAGE('Other text.'));
      typed('notes/struck-file', ROW(2, `~~${OWNER}~~`));
      await imported();
      expect(await live(inFile)).toBe(true);
      // A save that states the fact and changes one of its cells does not make it the program's own.
      await save('notes/cell', PAGE('Text.'));
      const cell = await add('notes/cell', 'report-example');
      await save('notes/cell', PAGE('Text.', ROW(1, OWNER).replace('| fact |', '| preference |')));
      await save('notes/cell', PAGE('Text.', ROW(2, 'Report row')));
      expect(await live(cell)).toBe(true);
      writeFileSync(join(root, 'notes/typed-cell.md'), PAGE('Text.', ROW(1, OWNER)));
      await imported();
      const [{ id: typedCell }] = await b.engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_markdown_slug='notes/typed-cell'") as [{ id: number }];
      await save('notes/typed-cell', PAGE('Text.', ROW(1, OWNER).replace('| fact |', '| preference |')));
      await save('notes/typed-cell', PAGE('Text.', ROW(2, 'Report row')));
      expect(await live(typedCell)).toBe(true);
      // A remembered fact under the conversation extractor's label, left out by a file edit.
      await save('notes/label-file', PAGE('Text.'));
      const labelled = await add('notes/label-file', 'cli:extract-conversation-facts');
      await save('notes/label-file', (await b.engine.readPageSnapshot('notes/label-file', { sourceId: b.sourceId }))!.page.compiled_truth.replace('| fact |', '| preference |').replace(/^/, '---\ntitle: Daily report\ntype: note\n---\n'));
      await save('notes/label-file', PAGE('Other text.'));
      typed('notes/label-file', ROW(1, 'Written by hand'));
      await imported();
      expect(await live(labelled)).toBe(true);
      // The number a fact without an entity moves to is one no table of the page ever used.
      const slug = 'memory/unattributed', remember = async (fact: string) => Number((await b.op('remember', { fact, infer_entity: false, provenance: 'test', content_origin: 'user_said', visibility: 'world', request_id: randomUUID() })).id);
      await remember('Something else');
      await remember(OWNER);
      await save(slug, PAGE('Text.', ''));
      const again = await remember(OWNER);
      await save(slug, PAGE('Other text.'));
      typed(slug, ROW(1, 'Written by hand'));
      await imported();
      await runExtractFacts(b.engine, { slugs: [slug], sourceId: b.sourceId });
      expect(await live(again)).toBe(true);
    });
  }, 300_000);

  test('the reply names a kept fact only to a caller that may read it', async () => {
    await brain(databaseUrl, async b => {
      const token = `ghp_${'a1B2c3D4e5F6'.repeat(3)}`;
      const add = (slug: string, fact: string, visibility = 'world') => b.op('remember', { fact, entity: slug, provenance: 'test', content_origin: 'user_said', visibility, request_id: randomUUID() });
      const put = async (slug: string, n: number, auth?: Record<string, unknown>) => {
        const prior = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        return b.op('put_page', { slug, content: PAGE('Text.', ROW(1, `Report row ${n}`)), request_id: randomUUID(), expected_revision: prior!.revision }, true, auth);
      };
      const page = (slug: string) => b.op('put_page', { slug, content: PAGE('Text.'), request_id: randomUUID() });
      const general = (reply: Reply) => { expect(reply.facts_kept).toEqual({ message: expect.any(String) }); expect(JSON.stringify(reply)).not.toContain(OWNER); };
      await page('notes/readable'); await add('notes/readable', OWNER);
      expect((await put('notes/readable', 1)).facts_kept.facts[0].fact).toBe(OWNER);
      // A credential that may not read pages; a policy that cannot be read; a connection bound to nobody on a brain that serves several people.
      general(await put('notes/readable', 2, { allowedOperations: ['put_page'] }));
      const getConfig = b.engine.getConfig.bind(b.engine);
      const reply = await put('notes/readable', 3);
      b.engine.getConfig = async key => { if (key === 'trust.read_policy') throw new Error('unreadable'); return getConfig(key); };
      general(await b.op('get_write_request', { request_id: reply.request_id }, true));
      delete (b.engine as { getConfig?: unknown }).getConfig;
      await b.engine.setConfig('access.serves', 'several');
      await b.engine.setConfig('access.serves_since', '2020-01-01T00:00:00Z');
      await b.engine.setConfig('access.requester_scope_enforce', 'true');
      general(await put('notes/readable', 4));
      await b.engine.setConfig('access.serves', 'one');
      // A stored secret is redacted as in every other read.
      await page('notes/secret'); await add('notes/secret', `The example token is ${token}`);
      const secret = await put('notes/secret', 1);
      expect(secret.facts_kept.facts).toHaveLength(1);
      expect(JSON.stringify(secret)).not.toContain(token);
      // An older gbrain serves the stored outcome as it is, so it holds no id.
      await page('notes/private'); await add('notes/private', OWNER, 'private');
      const hidden = await put('notes/private', 1);
      general(hidden);
      expect(await b.engine.executeRaw(`SELECT outcome->'facts_kept' AS kept FROM persistence_requests WHERE outcome ? 'facts_kept' OR outcome ? '_facts_kept' GROUP BY 1`)).toEqual([{ kept: { message: expect.any(String) } }]);
    });
  }, 300_000);

  test('a confirmed or repeated program row, an old read and a less trusted writer', async () => {
    await brain(databaseUrl, async b => {
      const save = async (slug: string, body: string, extra: Record<string, unknown> = {}, remote = false) => {
        const prior = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        return b.op('put_page', { slug, content: body, request_id: randomUUID(), ...(prior && !extra.force ? { expected_revision: prior.revision } : {}), ...extra }, remote);
      };
      const add = (slug: string, fact = OWNER) => b.op('remember', { fact, entity: slug, provenance: 'test', content_origin: 'user_said', visibility: 'world', request_id: randomUUID() });
      const live = async (slug: string) => (await b.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY fact', [slug])).map(row => row.fact);
      // The program wrote the row; then someone remembered the same words, or the owner confirmed it.
      await save('notes/repeated', PAGE('Text.', ROW(1, OWNER)));
      await add('notes/repeated');
      await save('notes/repeated', PAGE('Text.', ROW(1, 'Report row')));
      expect(await live('notes/repeated')).toEqual(['Report row', OWNER]);
      await save('notes/confirmed', PAGE('Text.', ROW(1, OWNER)));
      const [{ id }] = await b.engine.executeRaw<{ id: number }>("SELECT id FROM facts WHERE source_markdown_slug='notes/confirmed'") as [{ id: number }];
      await b.engine.executeRaw(`UPDATE facts SET write_origin = COALESCE(write_origin,'{}'::jsonb) || '{"owner_decision":{"action":"confirm"}}'::jsonb WHERE id=$1`, [id]);
      await save('notes/confirmed', PAGE('Text.', ROW(1, 'Report row')));
      expect(await live('notes/confirmed')).toEqual(['Report row', OWNER]);
      // A forced save says its read may be old: the fact added since stays although the save states an earlier one.
      await save('notes/old-read', PAGE('Text.'));
      await add('notes/old-read', 'Earlier fact');
      await add('notes/old-read');
      await save('notes/old-read', PAGE('Text.', ROW(1, 'Earlier fact').replace('report-example', 'test')), { force: true });
      expect(await live('notes/old-read')).toEqual(['Earlier fact', OWNER]);
      // A table with nothing but prose in it is not an empty table.
      await save('notes/only-prose', PAGE('Text.'));
      await add('notes/only-prose');
      await expect(save('notes/only-prose', PAGE('Text.', 'A line of prose.'))).rejects.toThrow();
      expect(await live('notes/only-prose')).toEqual([OWNER]);
    });
  }, 300_000);

  // A less trusted save lowers the page and the facts taken from it, for good; what counts is the highest trust a fact had. A
  // private fact on the page makes the hidden-row merge give such a save a table, and the facts belong in it.
  for (const secret of [false, true]) {
    test(`a less trusted writer expires no more trusted fact taken from the text it replaces${secret ? ', beside a private fact' : ''}`, async () => {
      await brain(databaseUrl, async b => {
        const report = async (body: string) => expect((await b.op('put_page', { slug: SLUG, content: PAGE(body), content_origin: 'tool_output', request_id: randomUUID(),
          expected_revision: (await b.engine.readPageSnapshot(SLUG, { sourceId: b.sourceId }))!.revision }, true)).state).toBe('committed');
        const facts = async () => (await b.engine.executeRaw<{ fact: string; source_session: string; trust_tier: string }>(
          `SELECT fact, source_session, trust_tier FROM facts WHERE source_markdown_slug=$1 AND visibility='world' AND expired_at IS NULL ORDER BY fact`, [SLUG]))
          .map(row => { expect(row.source_session).toBe(`put_page:${SLUG}`); return `${row.trust_tier}: ${row.fact}`; });
        const [PULSE, SLEEP, STEPS] = ['Pulse was 60 today', 'Sleep was 7 hours today', 'Steps were 1000 today'];
        await b.save(PAGE('Steps today were 1000. Sleep today was 7 hours. Pulse today was 60.'));
        await b.extract([STEPS, SLEEP, PULSE]);
        if (secret) await b.op('remember', { fact: OWNER, entity: SLUG, provenance: 'test', content_origin: 'user_said', visibility: 'private', request_id: randomUUID() });
        expect(await facts()).toEqual([PULSE, SLEEP, STEPS].map(fact => `agent_written: ${fact}`));
        // The save that lowers them.
        await report('Steps today were 2000. Sleep today was 7 hours. Pulse today was 60.');
        expect(await facts()).toEqual([PULSE, SLEEP, STEPS].map(fact => `external_untrusted: ${fact}`));
        // A later save of the same writer, after the facts were extracted again.
        await b.extract(['Steps were 2000 today', SLEEP, PULSE]);
        await report('Steps today were 2000. Sleep today was 8 hours. Pulse today was 60.');
        expect(await facts()).toEqual([PULSE, SLEEP, STEPS, 'Steps were 2000 today'].map(fact => `external_untrusted: ${fact}`));
        // A fact that was never more trusted than the writer goes with its text.
        await report('Steps today were 3000. Sleep today was 8 hours. Pulse today was 60.');
        expect(await facts()).toEqual([PULSE, SLEEP, STEPS].map(fact => `external_untrusted: ${fact}`));
        expect((await b.active()).includes(OWNER)).toBe(secret);
        expect((await b.onPage()).includes(SLEEP)).toBe(secret);
      });
    }, 300_000);
  }

  for (const secret of [false, true]) {
    test(`an agent's guess ends no fact the user may have said, on the page or beside it${secret ? ', beside a private fact' : ''}`, async () => {
      await brain(databaseUrl, async b => {
        const save = async (body: string, origin?: string) => expect((await b.op('put_page', { slug: SLUG, content: PAGE(body), ...(origin ? { content_origin: origin } : {}), request_id: randomUUID(),
          expected_revision: (await b.engine.readPageSnapshot(SLUG, { sourceId: b.sourceId }))!.revision }, true)).state).toBe('committed');
        await b.save(PAGE('Steps today were 1000. Sleep today was 7 hours.'));
        await b.extract(['Steps were 1000 today', 'Sleep was 7 hours today']);
        if (secret) await b.op('remember', { fact: OWNER, entity: SLUG, provenance: 'test', content_origin: 'user_said', visibility: 'private', request_id: randomUUID() });
        const mine = secret ? [OWNER] : [];
        await save('Steps today were 2000. Sleep today was 7 hours.', 'inferred');
        expect((await b.active()).sort()).toEqual([...mine, 'Sleep was 7 hours today', 'Steps were 1000 today'].sort());
        if (secret) expect(await b.onPage()).toContain('Steps were 1000 today');
        await save('Steps today were 2000. Sleep today was 8 hours.');
        expect((await b.active()).sort()).toEqual([...mine, 'Steps were 1000 today'].sort());
      });
    }, 300_000);
  }

  test('a fact lowered twice keeps the highest trust it had', async () => {
    await brain(databaseUrl, async b => {
      const report = async (body: string, tier: string) => b.op('put_page', { slug: SLUG, content: PAGE(body).replace('type: note', `type: note\ntrust_tier: ${tier}`), request_id: randomUUID(),
        expected_revision: (await b.engine.readPageSnapshot(SLUG, { sourceId: b.sourceId }))!.revision });
      const tier = async () => (await b.engine.executeRaw<{ trust_tier: string }>('SELECT trust_tier FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL', [SLUG])).map(row => row.trust_tier);
      await b.save(PAGE('Steps today were 1000.'));
      await b.extract(['Steps were 1000 today']);
      expect(await tier()).toEqual(['agent_written']);
      await report('Steps today were 1000. One line more.', 'unknown');
      expect(await tier()).toEqual(['unknown']);
      await report('Steps today were 1000. Two lines more.', 'external_untrusted');
      expect(await tier()).toEqual(['external_untrusted']);
      await report('Steps today were 2000. Two lines more.', 'unknown');
      expect(await b.active()).toEqual(['Steps were 1000 today']);
    });
  }, 300_000);

  test('a program row someone stands behind is no proof that the program read the page', async () => {
    await brain(databaseUrl, async b => {
      const save = async (slug: string, body: string) => {
        const prior = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
        return b.op('put_page', { slug, content: body, request_id: randomUUID(), ...(prior ? { expected_revision: prior.revision } : {}) });
      };
      const add = (slug: string, fact: string) => b.op('remember', { fact, entity: slug, provenance: 'test', content_origin: 'user_said', visibility: 'world', request_id: randomUUID() });
      const live = async (slug: string) => (await b.engine.executeRaw<{ fact: string }>('SELECT fact FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY fact', [slug])).map(row => row.fact);
      // The owner confirmed the program's row, or remembered the same words; then a later fact was added.
      for (const how of ['confirmed', 'repeated']) {
        const slug = `notes/proof-${how}`;
        await save(slug, PAGE('Text.', ROW(1, 'Report row')));
        if (how === 'repeated') await add(slug, 'Report row');
        else await b.engine.executeRaw(`UPDATE facts SET write_origin = COALESCE(write_origin,'{}'::jsonb) || '{"owner_decision":{"action":"confirm"}}'::jsonb WHERE source_markdown_slug=$1`, [slug]);
        await add(slug, OWNER);
        expect((await save(slug, PAGE('Changed text.', ROW(1, 'Report row')))).facts_kept.facts[0].fact).toBe(OWNER);
        expect(await live(slug)).toEqual(['Report row', OWNER]);
      }
      // The same words from another source, struck, do not stand in for the remembered row.
      await save('notes/struck-source', PAGE('Text.', ROW(1, OWNER)));
      await add('notes/struck-source', OWNER);
      await save('notes/struck-source', PAGE('Text.', [ROW(1, 'Report row'), ROW(2, `~~${OWNER}~~`).replace('report-example', 'other-example')].join('\n')));
      expect(await live('notes/struck-source')).toEqual(['Report row', OWNER]);
      // The same words from another source on the fact's own row number: a public fact wins that row, a private one moves the copy.
      for (const visibility of ['world', 'private']) {
        const slug = `notes/same-row-${visibility}`;
        await save(slug, PAGE('Text.'));
        const { id } = await b.op('remember', { fact: OWNER, entity: slug, provenance: 'test', content_origin: 'user_said', visibility, request_id: randomUUID() });
        await save(slug, PAGE('Text.', ROW(1, OWNER)));
        const rows = (await b.engine.executeRaw<{ id: number; source: string; visibility: string }>('SELECT id, source, visibility FROM facts WHERE source_markdown_slug=$1 AND expired_at IS NULL ORDER BY row_num', [slug])).map(row => ({ ...row, id: Number(row.id) }));
        expect(rows[0]).toEqual({ id: Number(id), source: 'test', visibility });
        expect(rows.length).toBe(visibility === 'world' ? 1 : 2);
      }
      // A row typed into a file stays a person's after its receipt was compacted and the program changed one of its cells.
      writeFileSync(join(dirname(b.file), 'compacted.md'), PAGE('Text.', ROW(1, OWNER)));
      await runImport(b.engine, [dirname(dirname(b.file)), '--source', b.sourceId, '--no-embed']);
      const [made] = await b.engine.executeRaw<WriteRequest>("SELECT r.* FROM persistence_requests r JOIN facts f ON f.write_request_id=r.id WHERE f.source_markdown_slug='notes/compacted'");
      await b.engine.executeRaw("UPDATE persistence_effects SET state='committed' WHERE request_id=$1::uuid", [made!.id]);
      await b.engine.executeRaw("UPDATE persistence_requests SET intent=NULL, compacted=true WHERE id=$1::uuid", [made!.id]);
      await save('notes/compacted', PAGE('Text.', ROW(1, OWNER).replace('| fact |', '| preference |')));
      await save('notes/compacted', PAGE('Text.', ROW(2, 'Report row')));
      expect(await live('notes/compacted')).toEqual(['Report row', OWNER]);
    });
  }, 300_000);

  test('a remote writer cannot find out a private fact by stating it', async () => {
    await brain(databaseUrl, async b => {
      for (const n of [1, 3]) for (const table of [true, false]) {
       const answers: unknown[] = [];
       for (const [i, row] of [ROW(n, 'Another claim'), ROW(n, OWNER), ROW(n, OWNER).replace('report-example', 'test')].entries()) {
        const slug = `notes/guess-${n}-${i}-${table}`;
        await b.op('put_page', { slug, content: PAGE('Text.'), request_id: randomUUID() });
        const { id } = await b.op('remember', { fact: OWNER, entity: slug, provenance: 'test', content_origin: 'user_said', visibility: 'private', request_id: randomUUID() });
        if (!table) await b.op('put_page', { slug, content: PAGE('Text again.'), request_id: randomUUID(), expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId }))!.revision });
        const reply = await b.op('put_page', { slug, content: PAGE('Text.', row), request_id: randomUUID(), expected_revision: (await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId }))!.revision }, true);
        expect(await b.engine.executeRaw('SELECT visibility, expired_at FROM facts WHERE id=$1', [Number(id)])).toEqual([{ visibility: 'private', expired_at: null }]);
        const read = await b.op('get_page', { slug, include_content: true }, true);
        answers.push({ state: reply.state, kept: reply.facts_kept, rows: (read.content as string).split('\n').filter(line => line.startsWith('| ')).map(line => line.split('|')[1]!.trim()), keys: Object.keys(reply).sort() });
       }
       for (const answer of answers) expect(answer).toEqual(answers[0]);
       expect(answers[0]).toMatchObject({ state: 'committed', rows: ['#', n === 1 ? '2' : '3'] });
      }
    });
  }, 300_000);

  test('a restatement held for the owner is dropped only while the confirmed fact it restates stays', async () => {
    const mine = ROW(2, OWNER, 'private');
    for (const [confirmed, sent, active, force] of [[true, mine, 1], [true, mine, 2, true], [false, mine, 2], [true, '', 2], [true, mine.replace('| fact |', '| preference |'), 2], [true, mine.replace(OWNER, `~~${OWNER}~~`), 1]] as Array<[boolean, string, number, boolean?]>) await brain(databaseUrl, async b => {
      await b.save(PAGE('Text.', `${ROW(1, 'Program value 1')}\n${ROW(2, OWNER, 'private')}`));
      const trust = (tier: 'user_confirmed' | 'operator_curated') => b.engine.transaction(tx => withCoordinatedWrite(tx, [b.sourceId], () => withTrustPromotion(tx, 'user_confirmed', async () => tx.setRowTrustTier('facts', Number((await tx.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 ORDER BY id', [OWNER]))[0]!.id), tier, JSON.stringify({ tier }))), TEST_WRITE_ATTRIBUTION));
      await trust('user_confirmed');
      await b.op('remember', { fact: OWNER, entity: SLUG, provenance: 'chat', visibility: 'world', request_id: randomUUID() }, true);
      expect((await b.engine.executeRaw('SELECT visibility FROM facts WHERE fact=$1 AND expired_at IS NULL ORDER BY row_num', [OWNER]))).toEqual([{ visibility: 'private' }, { visibility: 'private' }]);
      expect(await b.onPage()).toContain(`| 3 | ${OWNER} | fact | 1.0 | world |`);
      if (!confirmed) await trust('operator_curated');
      const reply = await b.op('put_page', { slug: SLUG, request_id: randomUUID(), ...(force ? { force } : { expected_revision: (await b.engine.readPageSnapshot(SLUG, { sourceId: b.sourceId }))!.revision }), content: PAGE('Text.', `${ROW(1, 'Program value 2')}${sent && `\n${sent}`}`) });
      expect(reply.state).toBe('committed');
      const dropped = confirmed && sent === mine && !force;
      expect((await b.onPage()).includes('| 3 |')).toBe(!dropped);
      expect(Boolean(reply.facts_kept)).toBe(!dropped);
      expect(await b.active()).toEqual(['Program value 2', ...Array(active).fill(OWNER)].sort());
      await b.save(PAGE('Text.', ROW(1, 'Program value 3')));
      expect(await b.active()).toContain(OWNER);
    });
  }, 300_000);

  test('an automatic fact a person corrected in a synced file outlives its text', async () => {
    await brain(databaseUrl, async b => {
      const root = dirname(dirname(b.file)), git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=dev@example.com', ...args], { stdio: 'pipe' });
      await b.save(PAGE('Steps today were 1000.'));
      await b.extract(['Steps were 1000 today']);
      git('init', '-q'); git('add', '.'); git('commit', '-qm', 'start');
      await performManagedSync(b.engine, { sourceId: b.sourceId, noPull: true, noEmbed: true });
      writeFileSync(b.file, readFileSync(b.file, 'utf8').replace(/(1000 today \| )fact/, '$1preference'));
      git('commit', '-qam', 'correct the kind');
      await performManagedSync(b.engine, { sourceId: b.sourceId, noPull: true, noEmbed: true });
      expect(await b.engine.executeRaw('SELECT kind FROM facts WHERE expired_at IS NULL')).toEqual([{ kind: 'preference' }]);
      await b.save(PAGE('Steps today were 2000.'));
      expect(await b.active()).toEqual(['Steps were 1000 today']);
    });
  }, 180_000);

  test('a fact without an entity that a file edit left out survives the nightly facts pass', async () => {
    await brain(databaseUrl, async b => {
      const slug = 'memory/unattributed';
      const id = Number((await b.op('remember', { fact: OWNER, infer_entity: false, provenance: 'test', content_origin: 'user_said', visibility: 'world', request_id: randomUUID() })).id);
      const prior = await b.engine.readPageSnapshot(slug, { sourceId: b.sourceId });
      await b.op('put_page', { slug, content: PAGE('Text.'), request_id: randomUUID(), expected_revision: prior!.revision });
      const file = join(dirname(dirname(b.file)), `${slug}.md`);
      writeFileSync(file, `${readFileSync(file, 'utf8').trimEnd()}\n\n${FACTS_FENCE(ROW(1, 'Written by hand'))}`);
      await runImport(b.engine, [dirname(dirname(b.file)), '--source', b.sourceId, '--no-embed']);
      await runExtractFacts(b.engine, { slugs: [slug], sourceId: b.sourceId });
      expect(await b.engine.executeRaw('SELECT expired_at FROM facts WHERE id=$1', [id])).toEqual([{ expired_at: null }]);
    });
  }, 180_000);
});
