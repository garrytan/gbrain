/**
 * #9011: on a managed Google source, a Gmail thread whose page publication is still pending must not write open_loops
 * or checkpoint grace holds before that publication commits. Preserves pipelined admission (#9681) while deferring
 * loop derivation until the write receipt commits.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { operations } from '../src/core/operations.ts';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { CONNECTOR_WAIT_BUDGET_MS, connectorWaitBudget } from '../src/core/persistence/connector-sync.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import {
  createConnectorFixture,
  googleConfig,
  json,
  options,
  settleConnectorWrites,
  sourceCheckpoint,
  withGoogleAccount,
} from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
beforeAll(setup, 120_000);
afterAll(teardown);

const config = { ...googleConfig, g_services: 'gmail', g_history_days: 30 };

function gmailFetcher(sentAt: number) {
  const tid = '17ff00000000b911';
  return withGoogleAccount(async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: config.g_account, historyId: '5000' });
    if (u.pathname.endsWith('/users/me/messages')) {
      const q = u.searchParams.get('q') ?? '';
      const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
      const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity) * 1000;
      const messages = sentAt >= after && sentAt < before ? [{ id: '18ff00000000b911', threadId: tid }] : [];
      return json({ messages });
    }
    if (u.pathname.endsWith('/users/me/history')) return json({ historyId: '5000', history: [] });
    if (u.pathname.endsWith(`/users/me/threads/${tid}`)) {
      return json({
        id: tid,
        messages: [{
          id: '18ff00000000b911',
          threadId: tid,
          labelIds: ['INBOX'],
          internalDate: String(sentAt),
          payload: {
            mimeType: 'text/plain',
            headers: [
              { name: 'From', value: 'Alice Example <alice-example@example.invalid>' },
              { name: 'To', value: config.g_account },
              { name: 'Subject', value: 'Contract question' },
            ],
            body: { data: Buffer.from('Could you confirm the acme-example contract terms?').toString('base64url') },
          },
        }],
      });
    }
    throw new Error(`Unexpected Google fixture route: ${url}`);
  }, config.g_account);
}

for (const { refuse, grace } of [
  { refuse: true, grace: false },
  { refuse: false, grace: false },
  { refuse: true, grace: true },
]) {
  test(`#9011: pending Gmail publication derives ${grace ? 'no grace hold' : 'no open loop'} before ${refuse ? 'purge refusal' : 'committed recovery'}`, async () => withEnv(env, async () => {
    const fetcher = gmailFetcher(Date.now() - (grace ? 3_600_000 : 3 * 86_400_000));
    for (const engine of engines) {
      const f = await boundSource(engine, config);
      const cfg = parseGoogleSourceConfig(config, f.dir);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let reached = 0;
      let publicationId: string | undefined;
      const loopRows = () => engine.executeRaw('SELECT summary, evidence FROM open_loops WHERE source_id=$1', [f.id]);
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:preparing') return;
        const [row] = await engine.executeRaw<{ kind: string }>(
          "SELECT intent->>'kind' AS kind FROM persistence_requests WHERE id=$1::uuid",
          [detail.writeId],
        );
        if (row?.kind !== 'connector_v2_import') return;
        reached++;
        publicationId = detail.writeId;
        await gate;
        if (refuse) throw new OperationError('purged_content', 'Synthetic late publication purge refusal.', 'Keep the content purged.');
      });
      connectorWaitBudget.ms = 1_000;
      let observed: unknown[] = [];
      let checkpoint: unknown;
      let result;
      try {
        result = await runGoogleSync(engine, f.id, cfg, options, fetcher);
        observed = await loopRows();
        checkpoint = await sourceCheckpoint(engine, f.id);
      } finally {
        release();
        connectorWaitBudget.ms = CONNECTOR_WAIT_BUDGET_MS;
        await settleConnectorWrites(engine, f.id).catch(() => {});
        await disposePersistenceConsumer(engine);
        installFaultHook(undefined);
      }
      expect(reached).toBeGreaterThan(0);
      expect(result?.status).toBe('partial');
      expect(observed).toEqual([]);
      expect(JSON.stringify(checkpoint)).not.toContain('acme-example contract');
      const rows = await engine.executeRaw<{ state: string; error_code: string | null }>(
        'SELECT state, error_code FROM persistence_requests WHERE id=$1::uuid',
        [publicationId],
      );
      expect(rows).toEqual([{ state: refuse ? 'failed' : 'committed', error_code: refuse ? 'purged_content' : null }]);
      expect(await loopRows()).toEqual([]);
      if (!refuse) {
        // Resumed sync after the pending page committed detects its obligation once and stays idempotent.
        const resumed = await runGoogleSync(engine, f.id, cfg, options, fetcher);
        expect(resumed.failedFiles ?? 0).toBe(0);
        expect((await loopRows()).length).toBe(1);
        await runGoogleSync(engine, f.id, cfg, options, fetcher);
        expect((await loopRows()).length).toBe(1);
      }
    }
  }), 180_000);
}

test('#9011: pending Gmail write that commits before staged checkpoint publish derives its loop before cursor advances', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const cfg = parseGoogleSourceConfig(config, f.dir);
    const sentAt = Date.now() - 48 * 3_600_000;
    const fetcher = gmailFetcher(sentAt);
    const loopRows = () => engine.executeRaw<{ id: number; status: string }>(
      "SELECT id, status FROM open_loops WHERE source_id=$1 ORDER BY id",
      [f.id],
    );
    let released = false;
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:preparing' || released) return;
      const [row] = await engine.executeRaw<{ kind: string }>(
        "SELECT intent->>'kind' AS kind FROM persistence_requests WHERE id=$1::uuid",
        [detail.writeId],
      );
      if (row?.kind !== 'connector_v2_import') return;
      released = true;
      // Delay past ITEM_WAIT_MS so importMarkdown returns pending=true,
      // then commit before saveGoogleState/publishStaged finishes.
      await new Promise((r) => setTimeout(r, 5_300));
    });
    try {
      const result = await runGoogleSync(engine, f.id, cfg, options, fetcher);
      expect(result.status).not.toBe('partial');
      expect((await loopRows()).length).toBe(1);
    } finally {
      await settleConnectorWrites(engine, f.id).catch(() => {});
      await disposePersistenceConsumer(engine);
      installFaultHook(undefined);
    }
  }
}), 180_000);

test('#9011: purged page after pending commit does not re-insert open_loops during deferred flush', async () => withEnv(env, async () => {
  const t1 = '17ff00000000b911';
  const t2 = '17ff00000000b913';
  const sent1 = Date.now() - 48 * 3_600_000;
  const sent2 = Date.now() - 50 * 3_600_000;
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const cfg = parseGoogleSourceConfig(config, f.dir);
    const loopRows = () => engine.executeRaw<{ thread_id: string | null }>(
      'SELECT thread_id FROM open_loops WHERE source_id=$1 ORDER BY id',
      [f.id],
    );
    let t1WriteId: string | undefined;
    let t1Slug: string | undefined;
    let purgedT1 = false;
    const deleteOp = operations.find(o => o.name === 'delete_page')!;
    const fetcher = withGoogleAccount(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
      if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: config.g_account, historyId: '5000' });
      if (u.pathname.endsWith('/users/me/messages')) {
        const q = u.searchParams.get('q') ?? '';
        const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
        const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity) * 1000;
        const messages = [
          ...(sent1 >= after && sent1 < before ? [{ id: '18ff00000000b911', threadId: t1 }] : []),
          ...(sent2 >= after && sent2 < before ? [{ id: '18ff00000000b913', threadId: t2 }] : []),
        ];
        return json({ messages });
      }
      if (u.pathname.endsWith('/users/me/history')) return json({ historyId: '5000', history: [] });
      if (u.pathname.endsWith('/users/me/threads/' + t2) && t1WriteId && t1Slug && !purgedT1) {
        // Wait for t1's deferred write to commit, then purge t1 via real delete_page BEFORE flushPendingLoopDerivations runs.
        for (let i = 0; i < 100; i++) {
          const [st] = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE id=$1::uuid', [t1WriteId]);
          if (st?.state === 'committed') break;
          await new Promise((r) => setTimeout(r, 50));
        }
        const snap = await engine.readPageSnapshot(t1Slug, { sourceId: f.id, includeDeleted: true });
        expect(snap?.revision).toBeDefined();
        await deleteOp.handler({ engine, sourceId: f.id, remote: false } as never, {
          slug: t1Slug, source_id: f.id, purge: true, expected_revision: snap!.revision, request_id: randomUUID(),
        });
        purgedT1 = true;
      }
      for (const [tid, mid, ts, subj] of [[t1, '18ff00000000b911', sent1, 'Purged thread'], [t2, '18ff00000000b913', sent2, 'Live thread']] as const) {
        if (u.pathname.endsWith('/users/me/threads/' + tid)) {
          return json({
            id: tid,
            messages: [{
              id: mid, threadId: tid, labelIds: ['INBOX'], internalDate: String(ts),
              payload: {
                mimeType: 'text/plain',
                headers: [
                  { name: 'From', value: 'Alice Example <alice-example@example.invalid>' },
                  { name: 'To', value: config.g_account },
                  { name: 'Subject', value: subj },
                ],
                body: { data: Buffer.from('Could you confirm the acme-example schedule?').toString('base64url') },
              },
            }],
          });
        }
      }
      throw new Error('Unexpected Google fixture route: ' + url);
    }, config.g_account);
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:preparing') return;
      const [row] = await engine.executeRaw<{ kind: string; slug: string }>(
        "SELECT intent->>'kind' AS kind, slug FROM persistence_requests WHERE id=$1::uuid",
        [detail.writeId],
      );
      if (row?.kind !== 'connector_v2_import') return;
      if (row.slug.includes('purged-thread') && !t1WriteId) {
        t1WriteId = detail.writeId;
        t1Slug = row.slug;
        // Hold t1 past ITEM_WAIT_MS so processThread defers loop derivation to pendingLoopDerivations, then let it commit.
        await new Promise((r) => setTimeout(r, 5_300));
      }
    });
    try {
      const result = await runGoogleSync(engine, f.id, cfg, options, fetcher);
      expect(purgedT1).toBe(true);
      expect(result.status).not.toBe('partial');
      expect(await loopRows()).toEqual([{ thread_id: t2 }]);
    } finally {
      await settleConnectorWrites(engine, f.id).catch(() => {});
      await disposePersistenceConsumer(engine);
      installFaultHook(undefined);
    }
  }
}), 180_000);

test('#9011: deferred staged flush propagates loop_withheld_senders to live and later checkpoint states', async () => withEnv(env, async () => {
  const t1 = '17ff00000000b912';
  const t2 = '17ff00000000b914';
  const sent1 = Date.now() - 2 * 86_400_000;
  const sent2 = Date.now() - 20 * 86_400_000;
  for (const engine of engines) {
    const f = await boundSource(engine, config);
    const cfg = parseGoogleSourceConfig(config, f.dir);
    let stalled = false;
    let t1WriteId: string | undefined;
    connectorWaitBudget.ms = 1_500;
    const fetcher = withGoogleAccount(async (url: string) => {
      const u = new URL(url);
      if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
      if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: config.g_account, historyId: '5000' });
      if (u.pathname.endsWith('/users/me/messages')) {
        const q = u.searchParams.get('q') ?? '';
        const after = Number(/after:(\d+)/.exec(q)?.[1] ?? 0) * 1000;
        const before = Number(/before:(\d+)/.exec(q)?.[1] ?? Infinity) * 1000;
        const messages = [
          ...(sent1 >= after && sent1 < before ? [{ id: '18ff00000000b912', threadId: t1 }] : []),
          ...(sent2 >= after && sent2 < before ? [{ id: '18ff00000000b914', threadId: t2 }] : []),
        ];
        return json({ messages });
      }
      if (u.pathname.endsWith('/users/me/history')) return json({ historyId: '5000', history: [] });
      if (u.pathname.endsWith('/users/me/threads/' + t1)) {
        return json({
          id: t1,
          messages: [{
            id: '18ff00000000b912', threadId: t1, labelIds: ['INBOX'], internalDate: String(sent1),
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'Digest Bot <digest@acme-example.invalid>' },
                { name: 'To', value: config.g_account },
                { name: 'Subject', value: 'Weekly digest' },
                { name: 'Precedence', value: 'bulk' },
              ],
              body: { data: Buffer.from('Could you confirm receipt of the weekly digest?').toString('base64url') },
            },
          }],
        });
      }
      if (u.pathname.endsWith('/users/me/threads/' + t2)) {
        if (t1WriteId) {
          for (let i = 0; i < 100; i++) {
            const [st] = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE id=$1::uuid', [t1WriteId]);
            if (st?.state === 'committed') break;
            await new Promise((r) => setTimeout(r, 50));
          }
        }
        return json({
          id: t2,
          messages: [{
            id: '18ff00000000b914', threadId: t2, labelIds: ['INBOX'], internalDate: String(sent2),
            payload: {
              mimeType: 'text/plain',
              headers: [
                { name: 'From', value: 'Alice Example <alice-example@example.invalid>' },
                { name: 'To', value: config.g_account },
                { name: 'Subject', value: 'Later window note' },
              ],
              body: { data: Buffer.from('Sharing an update for the archive.').toString('base64url') },
            },
          }],
        });
      }
      throw new Error('Unexpected Google fixture route: ' + url);
    }, config.g_account);
    installFaultHook(async (point, detail) => {
      if (point !== 'consumer:preparing' || stalled) return;
      const [row] = await engine.executeRaw<{ kind: string; slug: string }>(
        "SELECT intent->>'kind' AS kind, slug FROM persistence_requests WHERE id=$1::uuid",
        [detail.writeId],
      );
      if (row?.kind !== 'connector_v2_import' || !row.slug.includes('weekly-digest')) return;
      stalled = true;
      t1WriteId = detail.writeId;
      // Stall t1 past the wait budget so window 1 stages its checkpoint, then t1 commits before window 2 finishes.
      await new Promise((r) => setTimeout(r, 2_000));
    });
    try {
      await runGoogleSync(engine, f.id, cfg, options, fetcher);
      await settleConnectorWrites(engine, f.id);
      expect(stalled).toBe(true);
      const cp = await sourceCheckpoint(engine, f.id);
      expect(JSON.stringify(cp)).toContain('digest@acme-example.invalid');
    } finally {
      connectorWaitBudget.ms = CONNECTOR_WAIT_BUDGET_MS;
      await settleConnectorWrites(engine, f.id).catch(() => {});
      await disposePersistenceConsumer(engine);
      installFaultHook(undefined);
    }
  }
}), 180_000);
