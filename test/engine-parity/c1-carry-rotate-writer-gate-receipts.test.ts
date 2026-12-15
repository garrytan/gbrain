/**
 * C1 carry D-a (EMBER-c1-091): two raw statements of the CLI write paths become typed members, so a Rust brain runs
 * them: replacing a local writer (`gbrain auth local-writer register <lane> --replace`, persistence/identity.ts
 * rotateLocalWriter) and clearing a rewritten page's stale write-gate receipts (write-gate-store.ts
 * clearStalePageGateReceipts, reached from import-screen.ts on every gated rewrite such as `gbrain tag`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: a replace inserts the new registration and revokes the old one in one transaction; a registration file
 *    whose stored row holds another credential refuses with permission_denied and writes nothing. A gated rewrite
 *    deletes the page's receipts for any other content hash (all of them for a null hash) and no other page's.
 *    PGLite and Postgres send the same statements, byte for byte, as the executeRaw calls they replace.
 *  - Regression: on a Rust brain both paths sent raw SQL and refused (P-b: identity.ts:336, write-gate-store.ts:85).
 *  - Why existing coverage misses it: the identity and write-gate tests run on PGLite only.
 *  - Seam: the Rust arm has no typed receipt writer yet (members/facts.ts: upsertPageWriteGateReceipt is held), so
 *    its receipts are seeded through the store's own upsertPageWriteGateReceipt; the SQL arms use the typed member.
 *    The statement pin wraps the transaction clone's connection (PGLite `db.query`, postgres.js `sql.unsafe`).
 */
import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { WriteGateReceiptFields } from '../../src/core/engine-sql/trust-write-gate.ts';
import { persistenceHome, registerLocalWriter, type LocalRegistration } from '../../src/core/persistence/identity.ts';
import { clearStalePageGateReceipts } from '../../src/core/write-gate-store.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withEnv } from '../helpers/with-env.ts';

const { arms, resetArm, parityTest } = parityArms(testBackends());
const backends = [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])];
const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

const GRANT = { sourceIds: ['default'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['notes/'] };
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const outcome = (p: Promise<unknown>) => p.then(() => 'ok', (e: { code?: string }) => e.code ?? 'uncoded');
const armOf = async (backend: string) => {
  const arm = arms().find(a => a.backend === backend)!;
  await resetArm(arm);
  return arm.engine;
};
function home(): string {
  const dir = mkdtempSync(join(tmpdir(), 'c1-rotate-'));
  homes.push(dir);
  return dir;
}

const ROTATE_SQL = [
  'SELECT credential_hash,lane FROM persistence_local_writers WHERE id=$1::uuid FOR UPDATE',
  `INSERT INTO persistence_local_writers(id,lane,credential_hash,grant_ceiling)
        VALUES($1::uuid,$2,$3,$4::text::jsonb)`,
  'UPDATE persistence_local_writers SET revoked_at=COALESCE(revoked_at,now()) WHERE id=$1::uuid',
];
const CLEAR_SQL = `DELETE FROM write_gate_receipts r USING pages p
    WHERE r.target_table = 'pages' AND r.target_id = p.id::text AND p.source_id = $1 AND p.slug = $2 AND r.content_hash IS DISTINCT FROM $3`;

const receipt = (hash: string, verdict: 'flag' | 'quarantine'): WriteGateReceiptFields => ({
  content_hash: hash, tier: 'agent_written', detector_version: 2, verdict, reason_families: ['prompt_injection'],
  reasons: ['body:ignore'], detector_error: false, request_id: null,
});
async function seedReceipt(engine: BrainEngine, backend: string, slug: string, fields: WriteGateReceiptFields): Promise<void> {
  if (backend !== 'rust') { await engine.upsertPageWriteGateReceipt('default', slug, fields); return; }
  const store = (engine as unknown as { openStore(member: string): { brain: { upsertPageWriteGateReceipt(...a: unknown[]): Promise<unknown> } } })
    .openStore('test seed');
  await store.brain.upsertPageWriteGateReceipt('default', slug, fields);
}
async function verdicts(engine: BrainEngine, slug: string): Promise<string[]> {
  const page = await engine.getPage(slug);
  return (await engine.listWriteGateReceiptsFor('pages', String(page!.id), 10)).map(r => r.verdict).sort();
}

/** Records the statements a transaction's clone sends on its connection (the transaction's own BEGIN/COMMIT excluded). */
function captureTransactions(engine: BrainEngine, backend: string, seen: Array<{ sql: string; params: unknown }>): () => void {
  const slot = backend === 'pglite' ? 'db' : 'sql';
  const method = backend === 'pglite' ? 'query' : 'unsafe';
  const original = engine.transaction;
  (engine as { transaction: unknown }).transaction = function (fn: (tx: BrainEngine) => Promise<unknown>, opts?: unknown) {
    return original.call(engine, (tx: BrainEngine) => {
      const conn = (tx as unknown as Record<string, object>)[slot]!;
      const wrapped = new Proxy(conn, { get(target, key) {
        if (key === method) return (sql: string, params: unknown, ...rest: unknown[]) => {
          seen.push({ sql, params });
          return (target as Record<string, (...a: unknown[]) => unknown>)[method]!(sql, params, ...rest);
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const view = Object.create(tx) as BrainEngine;
      Object.defineProperty(view, slot, { get: () => wrapped });
      return fn(view);
    }, opts as never);
  };
  return () => { delete (engine as { transaction?: unknown }).transaction; };
}

parityTest('the two members: a rotation refuses another credential, then replaces; a clear keeps only the receipt of the named hash', {
  methods: ['insertLocalWriterRow', 'rotateLocalWriterRow', 'readLocalWriterRow', 'putPage', 'clearStalePageGateReceipts', 'listWriteGateReceiptsFor'],
}, async (engine, backend) => {
  const old = 'c1da0000-0000-4000-8000-000000000002';
  const next = { id: 'c1da0000-0000-4000-8000-000000000003', lane: 'cli', credentialHash: sha256('next'), grant: GRANT };
  await engine.insertLocalWriterRow({ id: old, lane: 'cli', credentialHash: sha256('old'), grant: GRANT });
  const refused = await engine.rotateLocalWriterRow({ oldId: old, oldCredentialHash: sha256('copied'), next });
  const afterRefusal = await engine.readLocalWriterRow(next.id);
  const rotated = await engine.rotateLocalWriterRow({ oldId: old, oldCredentialHash: sha256('old'), next });
  const oldRow = await engine.readLocalWriterRow(old);
  const nextRow = await engine.readLocalWriterRow(next.id);
  const page = await engine.putPage('notes/gate-example', { type: 'note', title: 'Gate', compiled_truth: 'Gate notes.', timeline: '', frontmatter: {} });
  await seedReceipt(engine, backend, 'notes/gate-example', receipt('a'.repeat(64), 'flag'));
  await seedReceipt(engine, backend, 'notes/gate-example', receipt('b'.repeat(64), 'quarantine'));
  const hashes = async () => (await engine.listWriteGateReceiptsFor('pages', String(page.id), 10)).map(r => r.verdict).sort();
  const before = await hashes();
  await engine.clearStalePageGateReceipts('default', 'notes/gate-example', 'b'.repeat(64));
  const kept = await hashes();
  await engine.clearStalePageGateReceipts('default', 'notes/gate-example', null);
  return {
    refused, afterRefusal, rotated, oldRevoked: oldRow?.revoked_at instanceof Date,
    next: { lane: nextRow?.lane, hash: nextRow?.credential_hash, grant: nextRow?.grant_ceiling, revoked: nextRow?.revoked_at },
    before, kept, cleared: await hashes(),
  };
});

for (const backend of backends) {
  test(`${backend}: register --replace inserts the new writer and revokes the old one`, async () => {
    const engine = await armOf(backend);
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const first = await registerLocalWriter(engine, 'cli', GRANT);
      const second = await registerLocalWriter(engine, 'cli', GRANT, true);
      expect(second.id).not.toBe(first.id);
      expect(second.lane).toBe('cli');
      const old = await engine.readLocalWriterRow(first.id);
      expect(old?.revoked_at).toBeInstanceOf(Date);
      const now = await engine.readLocalWriterRow(second.id);
      expect({ lane: now?.lane, hash: now?.credential_hash, grant: now?.grant_ceiling, revoked: now?.revoked_at })
        .toEqual({ lane: 'cli', hash: sha256(second.credential), grant: GRANT, revoked: null });
      expect((await engine.listLocalWriters({ before: null, limit: 10 })).map(r => [r.id, r.revoked_at === null]).sort())
        .toEqual([[first.id, false], [second.id, true]].sort());
      const files = readdirSync(persistenceHome()).filter(f => f.includes('.cli.json'));
      expect(files.some(f => f.includes(`.revoked.${second.id}`))).toBe(true);
      expect(files.some(f => f.includes('.pending.'))).toBe(false);
    });
  }, 60_000);

  test(`${backend}: a replace over a registration holding another credential refuses and writes nothing`, async () => {
    const engine = await armOf(backend);
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const brain = await engine.readPersistenceBrainId();
      const id = 'c1da0000-0000-4000-8000-000000000001';
      await engine.insertLocalWriterRow({ id, lane: 'cli', credentialHash: sha256('the stored credential'), grant: GRANT });
      mkdirSync(persistenceHome(), { recursive: true, mode: 0o700 });
      const path = join(persistenceHome(), `${brain}.cli.json`);
      writeFileSync(path, JSON.stringify({ id, credential: 'a copied credential', lane: 'cli' }), { mode: 0o600 });
      expect(await outcome(registerLocalWriter(engine, 'cli', GRANT, true))).toBe('permission_denied');
      expect((await engine.listLocalWriters({ before: null, limit: 10 })).map(r => [r.id, r.revoked_at])).toEqual([[id, null]]);
      expect(readdirSync(persistenceHome()).filter(f => f.includes('.pending.') || f.includes('.revoked.'))).toEqual([]);
      expect(existsSync(path)).toBe(true);
    });
  }, 60_000);

  test(`${backend}: a gated rewrite clears the page's receipts for other content and no other page's`, async () => {
    const engine = await armOf(backend);
    const page = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} notes.`, timeline: '', frontmatter: {} });
    await engine.putPage('notes/gate-example', page('Gate'));
    await engine.putPage('notes/other-example', page('Other'));
    await seedReceipt(engine, backend, 'notes/gate-example', receipt('a'.repeat(64), 'flag'));
    await seedReceipt(engine, backend, 'notes/gate-example', receipt('b'.repeat(64), 'quarantine'));
    await seedReceipt(engine, backend, 'notes/other-example', receipt('a'.repeat(64), 'flag'));
    expect(await verdicts(engine, 'notes/gate-example')).toEqual(['flag', 'quarantine']);
    await engine.transaction(tx => clearStalePageGateReceipts(tx, { slug: 'notes/gate-example', sourceId: 'default', contentHash: 'b'.repeat(64) }));
    expect(await verdicts(engine, 'notes/gate-example')).toEqual(['quarantine']);
    expect(await verdicts(engine, 'notes/other-example')).toEqual(['flag']);
    await engine.transaction(tx => clearStalePageGateReceipts(tx, { slug: 'notes/gate-example', sourceId: 'default', contentHash: null }));
    expect(await verdicts(engine, 'notes/gate-example')).toEqual([]);
    expect(await verdicts(engine, 'notes/other-example')).toEqual(['flag']);
  }, 60_000);

  if (backend === 'rust') continue;
  test(`${backend}: both paths send the original statements byte for byte`, async () => {
    const engine = await armOf(backend);
    const seen: Array<{ sql: string; params: unknown }> = [];
    await withEnv({ GBRAIN_HOME: home() }, async () => {
      const first = await registerLocalWriter(engine, 'cli', GRANT);
      const restore = captureTransactions(engine, backend, seen);
      let second!: LocalRegistration;
      try { second = await registerLocalWriter(engine, 'cli', GRANT, true); } finally { restore(); }
      expect(seen).toEqual([
        { sql: ROTATE_SQL[0]!, params: [first.id] },
        { sql: ROTATE_SQL[1]!, params: [second.id, 'cli', sha256(second.credential), JSON.stringify(GRANT)] },
        { sql: ROTATE_SQL[2]!, params: [first.id] },
      ]);
    });
    await engine.putPage('notes/gate-example', { type: 'note', title: 'Gate', compiled_truth: 'Gate.', timeline: '', frontmatter: {} });
    seen.length = 0;
    const restore = captureTransactions(engine, backend, seen);
    try {
      await engine.transaction(tx => clearStalePageGateReceipts(tx, { slug: 'notes/gate-example', sourceId: 'default', contentHash: 'c'.repeat(64) }));
      await engine.transaction(tx => clearStalePageGateReceipts(tx, { slug: 'notes/gate-example', sourceId: 'default', contentHash: null }));
    } finally { restore(); }
    expect(seen).toEqual([
      { sql: CLEAR_SQL, params: ['default', 'notes/gate-example', 'c'.repeat(64)] },
      { sql: CLEAR_SQL, params: ['default', 'notes/gate-example', null] },
    ]);
  }, 60_000);
}
