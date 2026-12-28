/** SQL facade cancellation must preserve executeRaw's per-statement refusal boundary. */
import { expect, test } from 'bun:test';
import { Part7FactsSqlMembers } from '../src/core/engine-sql/part7-facts-facade.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

function facade(executeRaw: (text: string, params?: unknown[]) => Promise<unknown[]>) {
  const value = Object.create(Part7FactsSqlMembers.prototype) as Part7FactsSqlMembers;
  Object.defineProperty(value, 'engineSql', { value: {
    dialect: 'postgres', capabilities: { maxBindParamsPerStatement: 65_533, transactionAdvisoryLocks: true, probesEmbeddingCast: true }, executeRaw,
  } });
  return value;
}

function aborted(): AbortSignal {
  const controller = new AbortController();
  controller.abort(new Error('client went away'));
  return controller.signal;
}

test('facts SQL facade rejects pre-abort before any statement reaches the executor', async () => {
  const statements: string[] = [];
  const engine = facade(async text => { statements.push(text); return []; });
  const error = await withRequestSignal(aborted(), async () => engine.clearConversationPageFacts('src', 'notes/a'))
    .then(() => null, error => error);
  expect((error as Error | null)?.name).toBe('AbortError');
  expect(statements).toEqual([]);
});

test('facts SQL facade refuses the second clear statement when the request aborts between statements', async () => {
  const controller = new AbortController();
  const statements: string[] = [];
  const engine = facade(async text => {
    statements.push(text);
    controller.abort(new Error('client went away'));
    return [];
  });
  const error = await withRequestSignal(controller.signal, async () => engine.clearConversationPageFacts('src', 'notes/a'))
    .then(() => null, error => error);
  expect((error as Error | null)?.name).toBe('AbortError');
  expect(statements).toHaveLength(1);
  expect(statements[0]).toContain('UPDATE facts f SET dimension=NULL');
});
