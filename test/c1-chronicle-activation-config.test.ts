/**
 * The first automatic chronicle decision activates the automatic path (chronicle/ledger.ts recordChronicleDecision):
 * it sets `chronicle.activated_at` once, through the engine member `insertConfigIfAbsent`.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: the activation write on every engine. On PGLite and Postgres the statement the engine runs keeps its
 *    exact text and parameters; on a Rust brain the write is served instead of refused at a raw statement.
 * 2. Fails when: the activation SQL text or its parameters change on PGLite or Postgres, it runs twice, or the Rust
 *    engine refuses the activation (engine_capability_missing at executeRaw) or does not store the key.
 * 3. Existing coverage: test/chronicle-auto-decision.test.ts checks that the key is set on PGLite and Postgres, not the
 *    statement, and never runs on a Rust brain.
 * 4. Seams: an executeRaw recorder on the SQL engines (it records and calls through).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { recordChronicleDecision } from '../src/core/chronicle/ledger.ts';
import type { WriteAuthority, WriteRequest } from '../src/core/persistence/model.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openRustBrain, removeBrainDir, rustArmAddonPath, type RustBrainDir } from './engine-parity/rust-arm.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { existsSync } from 'node:fs';

const HAVE_ADDON = detectAddonTarget() !== null && existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist; run bun run rust:build`);
}

/** The activation statement as master runs it (ledger.ts), spelled out so a change to its text fails here. */
const ACTIVATION_SQL = 'INSERT INTO config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING';
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const today = new Date().toISOString().slice(0, 10);
const MEETING = { type: 'meeting', title: 'Sync', compiled_truth: 'Alice and Bob reviewed the launch plan and agreed on the next steps. '.repeat(3),
  timeline: '', frontmatter: { date: today } };
const authority: WriteAuthority = { version: 1, principal: { kind: 'local_cli', id: 'x' } as never, remote: false, sourceId: 'default',
  sourceIncarnation: 'i', scopes: ['write'], operations: null, slugPrefixes: null };

/** One automatic decision on `slug`, as a coordinated put_page records it; returns the receipt hint it wrote. */
async function decide(engine: BrainEngine, slug: string): Promise<unknown> {
  const snapshot = await engine.readPageSnapshot(slug, { sourceId: 'default' });
  const outcome: Record<string, unknown> = {};
  const row = { id: crypto.randomUUID(), source_id: 'default', slug, authority, principal_kind: 'local_cli', principal_id: 'x', operation: 'put_page' };
  await recordChronicleDecision(engine, row as unknown as WriteRequest, snapshot, outcome);
  return outcome.chronicle_backstop;
}

const SQL_ARMS = ['PGLite', ...(process.env.DATABASE_URL ? ['Postgres'] : [])] as const;

for (const arm of SQL_ARMS) describe(`${arm}: the activation statement`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (arm === 'Postgres') { ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!)); return; }
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    engine = pglite;
    close = () => pglite.disconnect();
  }, 120_000);
  afterAll(async () => { await close?.(); });

  test('the first decision runs the activation insert once, with master\'s text and parameters; the next runs none', async () => {
    await engine.putPage('meetings/first', MEETING);
    await engine.putPage('meetings/second', MEETING);
    const calls: Array<[string, unknown[] | undefined]> = [];
    const raw = engine.executeRaw.bind(engine);
    (engine as { executeRaw: BrainEngine['executeRaw'] }).executeRaw = (async (sql: string, params?: unknown[]) => {
      calls.push([sql, params]);
      return raw(sql, params as never);
    }) as BrainEngine['executeRaw'];
    try {
      expect(await decide(engine, 'meetings/first')).toMatchObject({ pending: 'next_cycle' });
      const first = calls.filter(([sql]) => /INSERT INTO config\b/.test(sql));
      expect(first.map(([sql, params]) => [sql, params?.[0], ISO.test(String(params?.[1])), params?.length])).toEqual([[ACTIVATION_SQL, 'chronicle.activated_at', true, 2]]);
      calls.length = 0;
      expect(await decide(engine, 'meetings/second')).toMatchObject({ pending: 'next_cycle' });
      expect(calls.filter(([sql]) => /INSERT INTO config\b/.test(sql))).toEqual([]);
      expect(await engine.getConfig('chronicle.activated_at')).toBe(String(first[0][1]?.[1]));
    } finally {
      delete (engine as { executeRaw?: unknown }).executeRaw;
    }
  }, 120_000);
});

describe.skipIf(!HAVE_ADDON)('Rust brain: the activation write', () => {
  let rust: RustBrainDir;
  beforeAll(async () => { rust = await openRustBrain(); }, 120_000);
  afterAll(async () => { await rust?.engine.disconnect(); if (rust) removeBrainDir(rust.dir); });

  test('the first decision stores chronicle.activated_at through the served member, not a raw statement', async () => {
    const engine = rust.engine as unknown as BrainEngine;
    await engine.putPage('meetings/first', MEETING);
    expect(await engine.getConfig('chronicle.activated_at')).toBeNull();
    let threw: { code?: string; stack?: string } | null = null;
    try { await decide(engine, 'meetings/first'); } catch (error) { threw = error as { code?: string; stack?: string }; }
    // The activation is the write under test: the key is stored, and a refusal later in the decision (the ledger row
    // upsert still reaches executeRaw, unmeasured here) is never thrown by recordChronicleDecision's own statement.
    expect(ISO.test(String(await engine.getConfig('chronicle.activated_at')))).toBe(true);
    const frames = (threw?.stack ?? '').split('\n').map((line) => line.trim().split(' ')[1]).filter(Boolean);
    expect(frames[frames.indexOf('refuse') + 1] ?? null).not.toBe('recordChronicleDecision');
  }, 120_000);
});
