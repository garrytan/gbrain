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
import { withCoordinatedWrite, withTrustPromotion } from '../src/core/persistence/context.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter, withVerifiedLocalRegistration, type LocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../src/core/takes-fence.ts';
import { decideTrustProposal } from '../src/core/trust/decide.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import postgres from '#postgres';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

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
  /** Its own connection: the writes under test may hold every connection of the engine's pool while they wait for this look. */
  let lookout: ReturnType<typeof postgres> | undefined;
  let repo: string;
  let writers: { cli: LocalRegistration; stdio: LocalRegistration };

  beforeAll(async () => {
    if (backend === 'postgres') {
      const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
      ({ engine, close } = isolated);
      lookout = postgres(isolated.databaseUrl, { max: 1, prepare: false });
    } else {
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
    await lookout?.end();
    await close();
    rmSync(repo, { recursive: true, force: true });
  });

  /** A write that takes over 5 s on a busy machine answers `write_pending`; asking again with the same request ID gives its result. */
  async function call(operation: string, params: Record<string, unknown>, remote = false) {
    const request = { request_id: randomUUID(), ...params };
    for (;;) {
      const answer = await callOnce(operation, request, remote);
      if (answer.body.error !== 'write_pending') return answer;
      await Bun.sleep(100);
    }
  }
  async function callOnce(operation: string, params: Record<string, unknown>, remote: boolean) {
    if (operation === 'takes_remove' && !remote) return withVerifiedLocalRegistration(engine, writers.cli, () => operationsByName[operation]!.handler({ engine,
      config: { engine: backend, embedding_disabled: true } as never, remote: false, sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } },
    params)).then(body => ({ isError: false, body: body as Record<string, unknown> }),
      (error: OperationError) => ({ isError: true, body: { error: error.code, message: error.message, suggestion: error.suggestion } as Record<string, unknown> }));
    const result = await withVerifiedLocalRegistration(engine, remote ? writers.stdio : writers.cli, () => dispatchToolCall(engine, operation,
      params, { config: { engine: backend, embedding_disabled: true } as never, sourceId: 'default',
        ...(remote ? { remote: true, transport: 'stdio' as const, takesHoldersAllowList: ['world'] } : { remote: false as const }) }));
    return { isError: result.isError ?? false, body: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
  }

  async function pageWithTake(row = `| 1 | ${CLAIM} | bet | world | 0.8 | 2026-01 | meeting |`, header = '| # | claim | kind | who | weight | since | source |'): Promise<{ slug: string; pageId: number }> {
    const slug = `notes/${randomUUID()}`;
    const text = ['Note.', '', '## Takes', '', TAKES_FENCE_BEGIN, header, '|---|---|---|---|---|---|---|', row, TAKES_FENCE_END].join('\n');
    const page = await engine.putPage(slug, { type: 'note', title: 'Note', compiled_truth: text }, { sourceId: 'default' });
    const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
    const file = join(repo, `${slug}.md`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, serializePageToMarkdown(snapshot.page, snapshot.tags), 'utf8');
    await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: CLAIM, kind: 'bet', holder: 'world', weight: 0.8, since_date: '2026-01', source: 'meeting' }]);
    return { slug, pageId: page.id };
  }
  // What a remote caller hears: nothing about a grade, because it may not be allowed to read the stored take.
  const notFromHere = (slug: string) => `Take #1 on ${slug} can't be changed or removed from here. Nothing was written.`;
  const needsRepair = (slug: string) => `The takes section of ${slug} needs a repair on the brain host before this change. Nothing was written.`;
  const grade = (pageId: number) => engine.resolveTake(pageId, 1, { quality: 'correct', resolvedBy: 'gbrain:grade_takes' });
  async function untilLockWait(failure: string) {
    const deadline = Date.now() + 20_000;
    while (!(await lookout!`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).length) {
      if (Date.now() > deadline) throw new Error(failure);
      await Bun.sleep(20);
    }
  }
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
      if (remote) expect(body.message).toBe(notFromHere(slug));
      else expect(body.message).toContain('Resolved takes are immutable. Take #1');
      if (!remote) expect(body.message).toContain('the page does not show. Add a new view as its own take with takes_add.');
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
    let write: ReturnType<typeof call>;
    await engine.transaction(async tx => {
      await tx.resolveTake(pageId, 1, { quality: 'correct', resolvedBy: 'gbrain:grade_takes' });
      write = call('takes_update', { slug, row_num: 1, weight: 0.1 });
      await untilLockWait('the write never waited for the grade');
    });
    const { isError, body } = await write!;
    expect([isError, body.error]).toEqual([true, 'invalid_params']);
    expect((await state(slug, pageId)).takes).toMatchObject([{ weight: expect.closeTo(0.8), resolved_quality: 'correct' }]);
  }, 60_000);

  test.skipIf(backend !== 'postgres')('a grade saved after the owner resolved the take does not replace the owner\'s', async () => {
    const { slug, pageId } = await pageWithTake();
    let late: Promise<unknown> | undefined;
    installFaultHook(async point => {
      if (point !== 'publication:before_commit' || late) return;
      late = grade(pageId).then(() => 'saved', (error: Error) => error.message);
      await untilLockWait('the late grade never waited for the resolution');
    });
    expect((await call('takes_resolve', { slug, row_num: 1, quality: 'incorrect' })).isError).toBe(false);
    expect(await late).toContain('already resolved');
    expect((await state(slug, pageId)).takes).toMatchObject([{ resolved_quality: 'incorrect' }]);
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

  const TIDIED = 'acme-example opens an office';
  for (const remote of [false, true]) for (const [operation, params] of [['takes_update', { row_num: 2, weight: 0.3 }], ['takes_add', { claim: 'acme-example hires a CFO', kind: 'bet', holder: 'world' }]] as const) {
    const where = `${operation} on another row (${remote ? 'remote' : 'local'})`;
    async function pageWithUntidyRow(claim: string, weight = 0.8, untidy: 'graded row' | 'columns' | 'other row' = 'graded row') {
      const weightLast = untidy === 'columns';
      const row = (n: number, text: string, kind: string, w: number, source: string) => `| ${[n, text, kind, 'world', ...(weightLast ? ['2026-01', source, w] : [w, '2026-01', source])].join(' | ')} |`;
      const { slug, pageId } = await pageWithTake(`${row(1, claim, untidy === 'graded row' ? 'prediction' : 'bet', weight, 'edited')}\n${row(2, TIDIED, untidy === 'other row' ? 'prediction' : 'bet', 0.6, 'meeting')}`,
        weightLast ? '| # | claim | kind | who | since | source | weight |' : undefined);
      await engine.addTakesBatch([{ page_id: pageId, row_num: 2, claim: TIDIED, kind: 'bet', holder: 'world', weight: 0.6, since_date: '2026-01', source: 'meeting' }]);
      await engine.executeRaw("UPDATE takes SET kind = 'fact' WHERE page_id = $1 AND row_num = 1", [pageId]);
      await grade(pageId);
      return { slug, pageId };
    }

    test(`${where} tidies a graded take's row on the page and leaves the stored take alone`, async () => {
      const { slug, pageId } = await pageWithUntidyRow(CLAIM);
      const [graded] = (await state(slug, pageId)).takes;
      expect((await call(operation, { slug, ...params }, remote)).isError).toBe(false);
      const after = await state(slug, pageId);
      expect(after.text).toContain(`${CLAIM} | bet |`);
      expect(after.takes[0]).toEqual(graded);
      expect(after.takes).toHaveLength(operation === 'takes_add' ? 3 : 2);
    }, 60_000);

    test.each([
      ['another claim', 'a rewritten claim', 0.8, 'graded row'],
      ['another probability', CLAIM, 0.2, 'graded row'],
      ['another claim in a table with its columns out of order', 'a rewritten claim', 0.8, 'columns'],
      ['another claim and only another row needs tidying', 'a rewritten claim', 0.8, 'other row'],
    ] as const)(`${where} is refused when a graded take's row states %s`, async (_, claim, weight, untidy) => {
      const { slug, pageId } = await pageWithUntidyRow(claim, weight, untidy);
      const before = await state(slug, pageId);
      const { isError, body } = await call(operation, { slug, ...params }, remote);
      expect([isError, body.error]).toEqual([true, 'invalid_params']);
      if (remote) expect(body.message).toBe(needsRepair(slug));
      else expect(body.message).toContain(`Take #1 on ${slug} has a grade stored in the database, and its row on the page no longer says what was graded.`);
      expect(await state(slug, pageId)).toEqual(before);
    }, 60_000);
  }

  for (const hiddenBy of ['its holder', 'what it was made from']) for (const [what, [operation, params], pageHolder, message] of [
    ['adding a take next to it', ['takes_add', { claim: 'acme-example hires a CFO', kind: 'bet', holder: 'world' }], hiddenBy === 'its holder' ? 'brain' : 'world', needsRepair],
    ['updating the row whose number it has', ['takes_update', { row_num: 1, weight: 0.3 }], 'world', notFromHere],
  ] as const) test(`a remote caller who may not read a graded take because of ${hiddenBy} doesn't learn about it by ${what}`, async () => {
    const { slug, pageId } = await pageWithTake(`| 1 | a private bet, reworded | prediction | ${pageHolder} | 0.8 | 2026-01 | edited |`);
    await engine.executeRaw("UPDATE takes SET claim = 'a private bet', holder = $2 WHERE page_id = $1", [pageId, hiddenBy === 'its holder' ? 'brain' : 'world']);
    if (hiddenBy === 'what it was made from') await engine.executeRaw("INSERT INTO owner_only_marks (row_table, row_id) SELECT 'takes', id::text FROM takes WHERE page_id = $1", [pageId]);
    await grade(pageId);
    const before = await state(slug, pageId);
    const { isError, body } = await call(operation, { slug, ...params }, true);
    expect([isError, body.error, body.message]).toEqual([true, 'invalid_params', message(slug)]);
    expect(JSON.stringify(body)).not.toMatch(/grade|private bet/i);
    expect(await state(slug, pageId)).toEqual(before);
  }, 60_000);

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

  test('an owner who confirms the removal of a take that has since been graded removes it', async () => {
    const { slug, pageId } = await pageWithTake();
    await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => withTrustPromotion(tx, 'user_confirmed',
      () => tx.executeRaw("UPDATE takes SET trust_tier = 'user_confirmed' WHERE page_id = $1", [pageId])), TEST_WRITE_ATTRIBUTION));
    expect((await call('takes_remove', { slug, row_num: 1 }, true)).body.error).toBe('forget_requires_owner');
    await grade(pageId);
    const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT p.id FROM trust_proposals p JOIN takes t ON t.id = p.target_id WHERE p.target_table = 'takes' AND t.page_id = $1", [pageId]);
    const decided = await withVerifiedLocalRegistration(engine, writers.cli, () => decideTrustProposal(engine, Number(id), 'accept', { confirmation: { via: 'tty' as const } }));
    expect(decided).toMatchObject({ status: 'accepted' });
    expect((await state(slug, pageId)).takes).toEqual([]);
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
