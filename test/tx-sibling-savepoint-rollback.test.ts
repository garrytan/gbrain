/**
 * PGLite: a write sent beside an open nested transaction is undone when that nested transaction rolls back
 * (test/helpers/tx-sibling-savepoint.ts). Postgres twin: test/e2e/tx-sibling-savepoint-rollback.test.ts.
 * Red today on purpose: it pins a data loss the TS engine has with or without shadow mode.
 */
import { afterAll, beforeAll, beforeEach, describe, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { deleteAfterSiblingFinishedIsKept, outerConfigDeleteSurvivesSiblingRollback, outerPageDeleteSurvivesSiblingRollback } from './helpers/tx-sibling-savepoint.ts';

let engine: PGLiteEngine;
describe('a delete beside a nested transaction that rolls back (PGLite)', () => {
  beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); });
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); });
  test('an acknowledged config delete stays deleted', async () => { await outerConfigDeleteSurvivesSiblingRollback(engine); }, 30_000);
  test('an acknowledged page delete stays deleted', async () => { await outerPageDeleteSurvivesSiblingRollback(engine); }, 30_000);
  test('control: a delete after the nested transaction finished is kept', async () => { await deleteAfterSiblingFinishedIsKept(engine); }, 30_000);
});
