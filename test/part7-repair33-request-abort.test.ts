/** Raw-to-typed repair calls retain the per-statement request cancellation boundary. */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SqlExecutor } from '../src/core/engine-sql/executor.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

const calls: Array<[keyof BrainEngine, (engine: BrainEngine) => Promise<unknown>]> = [
  ['replayPagePurges', e => e.replayPagePurges({ source_id: 'default', content_hashes: ['hash'], slug: 'notes/a', request: '00000000-0000-4000-8000-000000000001' })],
  ['restoreArchivedSource', e => e.restoreArchivedSource('default', false)],
  ['writeReasonPurgeTombstones', e => e.writeReasonPurgeTombstones('default', [{ commit_sha: 'a'.repeat(40), path: 'notes/a.md' }])],
  ['expireCapturedFacts', e => e.expireCapturedFacts({ sourceId: 'default', ids: [1], context: 'repair' })],
  ['insertImpactLogRow', e => e.insertImpactLogRow({ remediation_id: 'repair', metric_name: 'rows', metric_before: 1, metric_after: 2, job_id: null, source_id: 'default', brain_id: null, started_at: '2026-01-02T03:04:05.000Z', idempotency_key: null, applied_by: null, details: {} })],
  ['reattributeSessionFacts', e => e.reattributeSessionFacts({ sourceId: 'default', facts: [{ id: 1, note: 'fixture' }], separator: ' | ' })],
  ['rehomeEntityFacts', e => e.rehomeEntityFacts({ sourceId: 'default', from: 'people/a', to: 'people/b' })],
  ['replaceOpCheckpointAtVersion', e => e.replaceOpCheckpointAtVersion('op', 'fp', [{ v: 2 }], 1)],
  ['restoreOntologyFact', e => e.restoreOntologyFact({ id: 1, sourceId: 'default', rowNum: null, page: null, expiredAt: null })],
  ['retireSessionTakes', e => e.retireSessionTakes({ sourceId: 'default', take_ids: [1] })],
  ['deriveAccessReaders', e => e.deriveAccessReaders(1)],
  ['rewriteTimelineRow', e => e.rewriteTimelineRow({ id: 1, source: 'repair', summary: 'summary', detail: 'detail' })],
];

// Use each installed engine descriptor, with a recording executor in place of a database.
// This proves the actual wiring retains cancellation, rather than testing refuseAborted in isolation.
// Postgres sends these writes through `autocommitSql` (a read-only session default gets one read-write
// retry), so there the recorder replaces that executor and `engineSql` refuses any statement.
function engineOn(Engine: typeof PostgresEngine | typeof PGLiteEngine, recorder: SqlExecutor): BrainEngine {
  const engine = Object.create(Engine.prototype) as BrainEngine;
  if (Engine === PostgresEngine) {
    const refused = { executeRaw: async () => { throw new Error('Postgres repair writes must use autocommitSql'); } };
    Object.defineProperty(engine, 'engineSql', { value: refused as unknown as SqlExecutor });
    Object.defineProperty(engine, 'autocommitSql', { value: recorder });
  } else {
    Object.defineProperty(engine, 'engineSql', { value: recorder });
  }
  return engine;
}

for (const Engine of [PostgresEngine, PGLiteEngine]) {
  for (const [member, call] of calls) {
    test(`${Engine.name}.${member} sends one statement normally and none after cancellation`, async () => {
      let issued = 0;
      const engineSql = { executeRaw: async () => { issued++; return []; } } as unknown as SqlExecutor;
      const engine = engineOn(Engine, engineSql);
      await call(engine);
      expect(issued).toBe(1);
      issued = 0;
      const controller = new AbortController();
      controller.abort(new Error('client went away'));
      const error = await withRequestSignal(controller.signal, () => call(engine)).then(() => null, error => error);
      expect(error?.name).toBe('AbortError');
      expect(issued).toBe(0);
    });
  }

  test(`${Engine.name} refuses the next repair statement when cancellation follows the first`, async () => {
    const controller = new AbortController();
    const statements: string[] = [];
    const engineSql = { executeRaw: async (sql: string) => {
      statements.push(sql);
      controller.abort(new Error('client went away'));
      return [];
    } } as unknown as SqlExecutor;
    const engine = engineOn(Engine, engineSql);
    const error = await withRequestSignal(controller.signal, async () => {
      await engine.reattributeSessionFacts({ sourceId: 'default', facts: [{ id: 1, note: 'fixture' }], separator: ' | ' });
      await engine.retireSessionTakes({ sourceId: 'default', take_ids: [1] });
    }).then(() => null, error => error);
    expect(error?.name).toBe('AbortError');
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('UPDATE facts f');
  });
}
