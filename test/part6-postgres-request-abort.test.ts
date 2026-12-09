/** Migrated diagnostics keep executeRaw's pre-send request cancellation check. */
import { expect, test } from 'bun:test';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { makeFakeSql } from './helpers/fake-postgres-sql.ts';

const calls = {
  readChatUsage: (e: PostgresEngine) => e.readChatUsage(30),
  listStaleSyncSourceIds: (e: PostgresEngine) => e.listStaleSyncSourceIds(),
  readSourceChunkerVersion: (e: PostgresEngine) => e.readSourceChunkerVersion('default'),
  listPageStatusByRef: (e: PostgresEngine) => e.listPageStatusByRef([{ source_id: 'default', slug: 'notes/a' }], { excludePrivate: false }),
  readPageReferenceDate: (e: PostgresEngine) => e.readPageReferenceDate('default', 'notes/a'),
  renameSource: (e: PostgresEngine) => e.renameSource('default', 'New name'),
  setSourceChunkerVersion: (e: PostgresEngine) => e.setSourceChunkerVersion('default', 'v1'),
  writeSourceUpstreamObservation: (e: PostgresEngine) => e.writeSourceUpstreamObservation('default', { commit: 'commit-1', checkedAt: '2026-12-09T00:00:00Z', behind: 0 }),
  advanceSourceCommit: (e: PostgresEngine) => e.advanceSourceCommit('default', 'commit-1'),
};

for (const [name, call] of Object.entries(calls)) {
  test(`${name} refuses cancelled requests without sending SQL`, async () => {
    const fake = makeFakeSql();
    const engine = new PostgresEngine();
    (engine as unknown as { _sql: unknown })._sql = fake.sql;
    const controller = new AbortController();
    controller.abort(new Error('diagnostic caller left'));
    const error = await withRequestSignal(controller.signal, () => Promise.resolve().then(async () => { await call(engine); }))
      .then(() => null, (error: unknown) => error);
    expect((error as Error | null)?.name).toBe('AbortError');
    expect(fake.statements()).toHaveLength(0);
  });
}
