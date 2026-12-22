/**
 * Jobs of one command under one approved total, on PGLite (#13350). Cases: test/helpers/group-spend-cases.ts.
 * Serial: the group retry delay is process-wide.
 */
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { groupSpendCases } from './helpers/group-spend-cases.ts';

groupSpendCases(async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  return { engine, close: () => engine.disconnect() };
});
