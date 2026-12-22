/**
 * #12355: a grade can be stored only in the database (unmanaged `grade_takes` writes it that way), so the page's takes
 * section doesn't show it. A row-targeting takes write must refuse that take as it refuses one graded on the page.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationError } from '../src/core/ops/contract.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const CLAIM = 'acme-example ships by June';
const WRITES: Array<[operation: string, params: Record<string, unknown>]> = [
  ['takes_update', { weight: 0.1 }],
  ['takes_update', { since: '2025-01' }],
  ['takes_update', { source: 'another source' }],
  ['takes_supersede', { claim: 'acme-example ships by July' }],
  ['takes_remove', {}],
  ['takes_resolve', { quality: 'incorrect' }],
];

for (const backend of testBackends()) describe(`a take graded only in the database (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let repo: string;
  let writers: { cli: LocalRegistration; stdio: LocalRegistration };

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    writers = { cli: await registerLocalWriter(engine, 'cli'), stdio: await registerLocalWriter(engine, 'stdio') };
    repo = mkdtempSync(join(tmpdir(), 'gbrain-graded-takes-'));
    await engine.setConfig('sync.repo_path', repo);
    await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repo]);
    await claimWorktree(engine, 'default', repo);
  }, 120_000);
  afterEach(() => { installFaultHook(undefined); });
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    await close();
    rmSync(repo, { recursive: true, force: true });
  });

  async function call(operation: string, params: Record<string, unknown>, remote = false) {
    if (operation === 'takes_remove' && !remote) return withVerifiedLocalRegistration(engine, writers.cli, () => operationsByName[operation]!.handler({ engine,
      config: { engine: backend, embedding_disabled: true } as never, remote: false, sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } },
    { request_id: randomUUID(), ...params })).then(body => ({ isError: false, body: body as Record<string, unknown> }),
      (error: OperationError) => ({ isError: true, body: { error: error.code, message: error.message, suggestion: error.suggestion } as Record<string, unknown> }));
    const result = await withVerifiedLocalRegistration(engine, remote ? writers.stdio : writers.cli, () => dispatchToolCall(engine, operation,
      { request_id: randomUUID(), ...params }, { config: { engine: backend, embedding_disabled: true } as never, sourceId: 'default',
        ...(remote ? { remote: true, transport: 'stdio' as const, takesHoldersAllowList: ['world'] } : { remote: false as const }) }));
    return { isError: result.isError ?? false, body: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
  }

  async function pageWithTake(row = `| 1 | ${CLAIM} | bet | world | 0.8 | 2026-01 | meeting |`): Promise<{ slug: string; pageId: number }> {
    const slug = `notes/${randomUUID()}`;
    const text = ['Note.', '', '## Takes', '', TAKES_FENCE_BEGIN, '| # | claim | kind | who | weight | since | source |', '|---|---|---|---|---|---|---|', row, TAKES_FENCE_END].join('\n');
    const page = await engine.putPage(slug, { type: 'note', title: 'Note', compiled_truth: text }, { sourceId: 'default' });
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const file = join(repo, `${slug}.md`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, serializePageToMarkdown(snapshot.page, snapshot.tags), 'utf8');
    await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: CLAIM, kind: 'bet', holder: 'world', weight: 0.8, since_date: '2026-01', source: 'meeting' }]);
    return { slug, pageId: page.id };
  }
  const grade = (pageId: number) => engine.resolveTake(pageId, 1, { quality: 'correct', resolvedBy: 'gbrain:grade_takes' });
  const state = async (slug: string, pageId: number) => ({
    takes: await engine.executeRaw(`SELECT row_num, claim, weight, since_date, source, active, superseded_by, resolved_quality, resolved_by FROM takes WHERE page_id = $1 ORDER BY row_num`, [pageId]),
    text: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.compiled_truth,
  });

  for (const remote of [false, true]) for (const [operation, params] of WRITES) {
    test(`${operation} ${Object.keys(params).join()} is refused (${remote ? 'remote' : 'local'})`, async () => {
      const { slug, pageId } = await pageWithTake();
      await grade(pageId);
      const before = await state(slug, pageId);
      const { isError, body } = await call(operation, { slug, row_num: 1, ...params }, remote);
      expect(isError).toBe(true);
      expect(body.error).toBe('invalid_params');
      expect(body.message).toContain('Resolved takes are immutable');
      expect(body.message).toContain('the page does not show. Add a new view as its own take with takes_add.');
      expect(await state(slug, pageId)).toEqual(before);
    }, 60_000);
  }

  test('a grade saved while the write is being prepared still stops it', async () => {
    const { slug, pageId } = await pageWithTake();
    let graded = false;
    installFaultHook(async point => {
      if (point !== 'consumer:prepared' || graded) return;
      graded = true;
      await grade(pageId);
    });
    const { isError, body } = await call('takes_update', { slug, row_num: 1, weight: 0.1 });
    expect(graded).toBe(true);
    expect([isError, body.error]).toEqual([true, 'invalid_params']);
    expect((await state(slug, pageId)).takes).toMatchObject([{ weight: expect.closeTo(0.8), resolved_quality: 'correct' }]);
  }, 60_000);

  test.skipIf(backend !== 'postgres')('a grade another connection commits while the write is being published still stops it', async () => {
    const { slug, pageId } = await pageWithTake();
    const waiting = () => engine.executeRaw(`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    let write: ReturnType<typeof call>;
    await engine.transaction(async tx => {
      await tx.resolveTake(pageId, 1, { quality: 'correct', resolvedBy: 'gbrain:grade_takes' });
      write = call('takes_update', { slug, row_num: 1, weight: 0.1 });
      const deadline = Date.now() + 20_000;
      while (!(await waiting()).length) {
        if (Date.now() > deadline) throw new Error('the write never waited for the grade');
        await Bun.sleep(20);
      }
    });
    const { isError, body } = await write!;
    expect([isError, body.error]).toEqual([true, 'invalid_params']);
    expect((await state(slug, pageId)).takes).toMatchObject([{ weight: expect.closeTo(0.8), resolved_quality: 'correct' }]);
  }, 60_000);

  test('an ungraded take can still be updated', async () => {
    const { slug, pageId } = await pageWithTake();
    expect((await call('takes_update', { slug, row_num: 1, weight: 0.3 })).isError).toBe(false);
    expect((await state(slug, pageId)).takes).toMatchObject([{ claim: CLAIM, weight: expect.closeTo(0.3), resolved_quality: null }]);
  }, 60_000);

  test('a graded take whose claim the page rewrote keeps its claim, weight and grade', async () => {
    const { slug, pageId } = await pageWithTake();
    await grade(pageId);
    await engine.executeRaw('UPDATE takes SET claim = $2 WHERE page_id = $1', [pageId, 'the claim that was graded']);
    const before = await state(slug, pageId);
    const { isError, body } = await call('takes_update', { slug, row_num: 1, weight: 0.3 });
    expect([isError, body.error]).toEqual([true, 'invalid_params']);
    expect(body.message).toContain('row #1 no longer says what was graded: add the new claim as its own take');
    expect(await state(slug, pageId)).toEqual(before);
  }, 60_000);

  for (const [operation, params] of [['takes_update', { row_num: 2, weight: 0.3 }], ['takes_add', { claim: 'acme-example hires a CFO', kind: 'bet', holder: 'world' }]] as const) {
    test(`${operation} on another row leaves a graded take alone when it also tidies that take's row on the page`, async () => {
      const { slug, pageId } = await pageWithTake('| 1 | a rewritten claim | prediction | world | 0.1 | 2026-01 | meeting |\n| 2 | acme-example opens an office | bet | world | 0.6 | 2026-01 | meeting |');
      await engine.addTakesBatch([{ page_id: pageId, row_num: 2, claim: 'acme-example opens an office', kind: 'bet', holder: 'world', weight: 0.6, since_date: '2026-01', source: 'meeting' }]);
      await grade(pageId);
      const [graded] = (await state(slug, pageId)).takes;
      expect((await call(operation, { slug, ...params })).isError).toBe(false);
      const after = await state(slug, pageId);
      expect(after.takes[0]).toEqual(graded);
      expect(after.text).toContain('a rewritten claim | bet |');
      expect(after.takes).toHaveLength(operation === 'takes_add' ? 3 : 2);
    }, 60_000);
  }

  test('a take the page shows as graded without a date is refused too', async () => {
    const { slug, pageId } = await pageWithTake();
    const { page } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    await engine.putPage(slug, { type: 'note', title: 'Note', compiled_truth: page.compiled_truth!.replace('since | source |', 'since | source | quality |').replace('|---|---|---|---|---|---|---|', '|---|---|---|---|---|---|---|---|')
      .replace('| meeting |', '| meeting | correct |') }, { sourceId: 'default' });
    const { page: shown, tags } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    writeFileSync(join(repo, `${slug}.md`), serializePageToMarkdown(shown, tags), 'utf8');
    const { isError, body } = await call('takes_update', { slug, row_num: 1, weight: 0.1 });
    expect([isError, body.error]).toEqual([true, 'invalid_params']);
    expect((await state(slug, pageId)).takes).toMatchObject([{ weight: expect.closeTo(0.8) }]);
  }, 60_000);

  test('a take that replaced the one being removed is kept', async () => {
    const { slug, pageId } = await pageWithTake();
    let replaced = false;
    installFaultHook(async point => {
      if (point !== 'consumer:prepared' || replaced) return;
      replaced = true;
      await engine.executeRaw('UPDATE takes SET claim = $2 WHERE page_id = $1', [pageId, 'another take']);
    });
    const { isError } = await call('takes_remove', { slug, row_num: 1 });
    expect([replaced, isError]).toEqual([true, true]);
    expect((await state(slug, pageId)).takes).toMatchObject([{ claim: 'another take' }]);
  }, 60_000);
});
