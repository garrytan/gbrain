/**
 * `gbrain integrity auto`: a reference whose lookup or write failed is not finished.
 *
 * The resume ledger counted a failed page as done, so a run without X_API_BEARER_TOKEN (or with a revoked token, or
 * during a rate limit) made every later run skip those pages for good: it printed "Pages processed: 0" and exited 0.
 * On a managed brain the writer guard refuses the repair itself, so the command says so before it calls the provider,
 * and doctor does not offer it.
 *
 * Serial: sets environment variables and replaces globalThis.fetch.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { integrityEntry } from '../src/commands/doctor/checks/data-integrity.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { runIntegrity } from '../src/commands/integrity.ts';
import { integrityAutoHandler } from '../src/core/minions/handlers/integrity-auto.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { withEnv } from './helpers/with-env.ts';

const LINE = 'Alice tweeted about widget pricing.';
const realFetch = globalThis.fetch;
let home: string;
let database_path: string;

async function withBrain<T>(fn: (engine: PGLiteEngine) => Promise<T>): Promise<T> {
  const engine = new PGLiteEngine();
  await engine.connect({ database_path });
  try { return await fn(engine); } finally { await engine.disconnect(); }
}

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-integrity-auto-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  database_path = join(home, '.gbrain', 'brain.pglite');
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path, embedding_disabled: true }));
  await withBrain(async engine => {
    await engine.initSchema();
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: LINE, frontmatter: { x_handle: 'alice_example' } });
  });
}, 120_000);

afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(home, { recursive: true, force: true });
});

const env = (token?: string) => ({ GBRAIN_HOME: home, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined, X_API_BEARER_TOKEN: token });

async function auto(token?: string): Promise<string> {
  const lines: string[] = [];
  const log = console.log;
  const error = console.error;
  console.log = console.error = (...args: unknown[]) => { lines.push(args.join(' ')); };
  try { await withEnv(env(token), async () => { await runIntegrity(['auto', '--skip-urls']); }); } finally { console.log = log; console.error = error; }
  return lines.join('\n');
}

let calls = 0;
const answerWithTweet = () => {
  calls = 0;
  globalThis.fetch = (async () => { calls++; return new Response(JSON.stringify({ data: [{ id: '1234567890', text: LINE, created_at: '2026-03-02T10:00:00.000Z' }] }),
    { status: 200, headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
};

test('a page whose lookup failed is taken again once the lookup works', async () => {
  expect(await auto()).toContain('Pages processed: 1');
  answerWithTweet();
  const second = await auto('test-token');
  expect(second).toContain('Pages processed: 1'); // master: 0, the failed page counts as finished
  expect(second).toContain('Auto-repaired (≥0.8): 1');
  const rows = await withBrain(engine => engine.executeRaw<{ detail: string }>('SELECT detail FROM timeline_entries'));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.detail).toContain('1234567890');
  expect(await auto('test-token')).toContain('Pages processed: 0'); // control: a repaired page is finished
}, 180_000);

test('a managed brain is refused before any lookup, and no page is recorded', async () => {
  await withBrain(engine => engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1'));
  answerWithTweet();
  expect(await auto('test-token')).toContain('cannot save its repairs on this brain'); // master: "Resolver errors: 1"
  expect(calls).toBe(0); // master: one paid lookup whose result is thrown away
  expect(existsSync(join(home, '.gbrain', 'integrity-progress.jsonl'))).toBe(false); // master: the page counts as finished
}, 180_000);

test('doctor offers the repair only where the brain accepts it', async () => {
  const check = () => withBrain(async engine => {
    const [found] = await integrityEntry.run({ engine, args: [], progress: { heartbeat() {} } } as unknown as DoctorContext) as { status: string; message: string; remediation?: unknown[]; remediation_status?: string }[];
    return found!;
  });
  expect(await check()).toMatchObject({ status: 'warn', remediation_status: 'remediable', remediation: [{ job: 'integrity-auto' }] });
  await withBrain(engine => engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1'));
  const managed = await check();
  expect(managed).toMatchObject({ status: 'warn', remediation_status: 'human_only' });
  expect(managed.remediation).toBeUndefined();
  expect(managed.message).toContain('gbrain timeline-add');
}, 180_000);

test('the integrity-auto job fails when every lookup failed', async () => {
  await withEnv(env(), async () => {
    await expect(Promise.resolve(integrityAutoHandler({ data: {} } as never))).rejects.toThrow('x_handle_to_tweet'); // master: { ok: true }
  });
}, 180_000);
