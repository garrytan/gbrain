/**
 * #12266: the serve IPC hook handlers (turn_context, context_pack) read config
 * from one request snapshot, as MCP and the CLI do (#6721).
 *
 * Fails when: a handler stops opening the snapshot, so a config key already
 * read in the request is read from the database again.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as ipcBinding from '../src/mcp/resolve-ipc-binding.ts';

let engine: PGLiteEngine;
const reads: string[] = [];

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const db = engine.db as unknown as { query: (sql: string, params?: unknown[], ...rest: unknown[]) => Promise<unknown> };
  const query = db.query.bind(db);
  db.query = (sql: string, params?: unknown[], ...rest: unknown[]) => {
    if (/\bFROM config\b/i.test(sql)) reads.push(`${sql.replace(/\s+/g, ' ').trim()} ${JSON.stringify(params ?? [])}`);
    return query(sql, params, ...rest);
  };
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

/** Largest number of times one identical config statement ran. */
function worstRepeat(): number {
  const counts = new Map<string, number>();
  for (const r of reads) counts.set(r, (counts.get(r) ?? 0) + 1);
  return Math.max(0, ...counts.values());
}

describe('serve IPC hook handlers take one config snapshot (#12266)', () => {
  test('turn_context and context_pack never read the same config key twice', async () => {
    // Namespace access keeps a missing export a failed assertion, not a module-link error.
    expect(typeof ipcBinding.makeHookIpcHandlers).toBe('function');
    const handlers = ipcBinding.makeHookIpcHandlers(engine, 'default', {}, 5000);
    const outcome: Record<string, { statements: number; worst: number }> = {};
    reads.length = 0;
    await handlers.turn_context!({
      kind: 'turn_context', protocol: 2, secret: 's', window: [{ role: 'user', text: 'hello there' }],
    } as never);
    outcome.turn_context = { statements: reads.length, worst: worstRepeat() };
    reads.length = 0;
    await handlers.context_pack!({
      kind: 'context_pack', protocol: 2, secret: 's', sessionId: 's1', trigger: 'session-start:startup',
    } as never, undefined as never);
    outcome.context_pack = { statements: reads.length, worst: worstRepeat() };
    expect(outcome.turn_context!.statements).toBeGreaterThan(0);
    expect(outcome.turn_context!.worst).toBe(1);
    expect(outcome.context_pack!.statements).toBeGreaterThan(0);
    expect(outcome.context_pack!.worst).toBe(1);
  }, 60_000);
});
