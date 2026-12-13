/**
 * TODOS.md P1 "A held sync lock reaches agents as internal_error": a sync lock another process holds
 * reaches agents as the retryable `sync_in_progress` code (reason `sync_lock_held`) with the holder's
 * age, its lease and a bounded retry-after, instead of "server-side failure, report it".
 *
 * The end-to-end case holds a real lock row in PGLite and calls the real `sync_brain` op through MCP
 * dispatch; the rest pin the normaliser rows for the other surfaces and the cases it must not widen.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'fs';
import { execSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { tryAcquireDbLock, withRefreshingLock, syncLockId, LockUnavailableError } from '../src/core/db-lock.ts';
import { SyncLockBusyError } from '../src/core/sync-lock.ts';
import { toAgentError, cliRenderContext } from '../src/core/agent-output.ts';
import { dispatchToolCall, dispatchRenderContext, type DispatchOpts } from '../src/mcp/dispatch.ts';
import { withEnv, emptyHome } from './helpers/with-env.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-sync-lock-held-'));
  execSync('git init -q && git -c user.name=lab -c user.email=lab@example.invalid commit -q --allow-empty -m init', { cwd: dir, stdio: 'pipe' });
  writeFileSync(join(dir, 'note.md'), '---\ntitle: Note\ntype: note\n---\nBody.\n');
  return dir;
}

const httpCtx = (over: Partial<Parameters<typeof toAgentError>[1]> = {}) => ({
  transport: 'http' as const, op: 'sync_brain', mutating: true, idempotent: false, outcome: 'unknown' as const,
  render: dispatchRenderContext({ transport: 'http', remote: true } as DispatchOpts), ...over,
});

describe('a held sync lock reaches agents as sync_in_progress', () => {
  test('sync_brain with the source lock held: retryable sync_in_progress, wait, the holder in why', async () => {
    await withEnv({ GBRAIN_HOME: emptyHome() }, async () => {
      const repo = makeGitRepo();
      const held = await tryAcquireDbLock(engine, syncLockId('default'));
      expect(held).not.toBeNull();
      const r = await dispatchToolCall(engine, 'sync_brain', { repo }, { remote: false, transport: 'stdio', sourceId: 'default' } as DispatchOpts);
      expect(r.isError).toBe(true);
      const env = JSON.parse((r.content[0] as { text: string }).text);
      expect(env.code).toBe('sync_in_progress');
      expect(env.reason).toBe('sync_lock_held');
      expect(env.retryable).toBe(true);
      expect(env.not_admitted).toBe(true);
      const retryAfter = Number(/^retry_after_ms=(\d+)$/.exec(env.detail)?.[1]);
      expect(retryAfter).toBeGreaterThanOrEqual(1_000);
      expect(retryAfter).toBeLessThanOrEqual(30_000);
      expect(env.why).toContain('held the lock for');
      expect(env.why).toContain('lease lapses at');
      expect(env.fix.next).toBe('wait');
      expect(env.suggestion).not.toContain('report it');
    });
  }, 60_000);

  test('the refused acquire carries who holds the lock', async () => {
    const lockId = syncLockId('holder-read');
    expect(await tryAcquireDbLock(engine, lockId)).not.toBeNull();
    const err = await withRefreshingLock(engine, lockId, async () => 'ran').then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(LockUnavailableError);
    const holder = (err as LockUnavailableError & { holder?: { pid: number; age_ms: number; expires_at: string } }).holder;
    expect(holder?.pid).toBe(process.pid);
    expect(holder?.age_ms).toBeGreaterThanOrEqual(0);
    expect(Date.parse(holder?.expires_at ?? '')).toBeGreaterThan(Date.now());
  });

  test('over HTTP the message leaves out the holder host; the CLI keeps the full text', () => {
    const holder = { pid: 4242, host: 'build-host.example.invalid', age_ms: 5_000, expires_at: new Date(Date.now() + 60_000).toISOString() };
    const cliText = 'Another sync is in progress (lock gbrain-sync:wiki held by pid 4242 on build-host.example.invalid, 5s ago).';
    const busy = new (SyncLockBusyError as unknown as new (m: string, k: string, h: unknown) => Error)(cliText, syncLockId('wiki'), holder);
    const http = toAgentError(busy, httpCtx());
    expect(http.code).toBe('sync_in_progress');
    expect(JSON.stringify(http)).not.toContain('build-host');
    const cli = toAgentError(busy, { transport: 'cli', command: 'sync', render: cliRenderContext() });
    expect(cli.code).toBe('sync_in_progress');
    expect(cli.message).toContain('build-host.example.invalid');
  });

  test('a bare sync-lock refusal inside a non-idempotent write says to look before resubmitting', () => {
    const env = toAgentError(new LockUnavailableError(syncLockId('wiki')), httpCtx({ op: 'some_write' }));
    expect(env.code).toBe('sync_in_progress');
    expect(env.retryable).toBe(false);
    expect(env.suggestion).toContain('before resubmitting');
  });

  test('a lock of another kind keeps its own handling', () => {
    const env = toAgentError(new LockUnavailableError('company-brain:wiki'), httpCtx({ idempotent: true }));
    expect(env.code).not.toBe('sync_in_progress');
  });
});
