/**
 * Four persistence reads a Rust brain used to answer with a fixed value, and the belief batch's refusal.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  1. Protects: on a Rust brain readJournalLimitRows ends with the largest page stored in segments, as PGLite's
 *     `max(body_bytes)` does; readLedgerSource with `batch` reports the brain's managed mode; readContentReceiptBinding
 *     returns a source's content receipt with its owner binding; and a belief batch that finds a page key not held
 *     refuses with `belief_page_key_not_held`, not with the refusal of a raw statement.
 *  2. Fails when: the journal limit row is always null (so a brain with a 40 MB page reads as having none), the batch
 *     read always says the brain is unmanaged, the receipt binding is always null (so the content-receipt repair
 *     finds nothing to fix on a Rust brain), or the belief batch's cleanup calls `executeRaw`, which a Rust brain
 *     refuses, and so hides the real refusal.
 *  3. Existing coverage: test/engine-parity/ has no case for these members; test/belief-ledger-lifecycle.test.ts probe 21
 *     runs on PGLite only.
 *  4. Seams: none; typed members only. The Rust half needs the addon and is skipped without it unless
 *     GBRAIN_TEST_RUST_ADDON_REQUIRED=1.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withBeliefBatch } from '../src/core/belief/ledger.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createRustSource, openRustBrain, removeBrainDir, rustArmAddonPath } from './engine-parity/rust-arm.ts';
import { pageMeta, publishSegmentedPage, segmentText } from './helpers/page-body-fixtures.ts';

const required = process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1';
const rustRun = existsSync(rustArmAddonPath()) || required ? test : test.skip;

const ONE = segmentText('# Intro\nfirst segment of the large page\n');
const TWO = segmentText('## Rest\nsecond segment, two-byte é and three-byte € included\n');
const HOST = randomUUID();

let pg: PGLiteEngine;
let pgHome: string;
let rust: BrainEngine | null = null;
let rustDir = '';

beforeAll(async () => {
  pgHome = mkdtempSync(join(tmpdir(), 'gbrain-persistence-stubs-'));
  pg = new PGLiteEngine();
  await pg.connect({ database_path: join(pgHome, 'db') } as never);
  await pg.initSchema();
  if (existsSync(rustArmAddonPath()) || required) {
    const brain = await openRustBrain();
    rust = brain.engine as unknown as BrainEngine;
    rustDir = brain.dir;
  }
}, 120_000);

afterAll(async () => {
  await pg.disconnect();
  rmSync(pgHome, { recursive: true, force: true });
  if (rust) await rust.disconnect().catch(() => {});
  if (rustDir) removeBrainDir(rustDir);
});

describe('persistence reads on a Rust brain', () => {
  rustRun('readJournalLimitRows ends with the largest page stored in segments', async () => {
    const last = async (engine: BrainEngine) => (await engine.readJournalLimitRows()).at(-1);
    expect(await last(pg)).toEqual({ key: null, value: null });
    expect(await last(rust!)).toEqual({ key: null, value: null });
    for (const engine of [pg, rust!]) {
      await publishSegmentedPage(engine, 'notes/size-small', [ONE]);
      await publishSegmentedPage(engine, 'notes/size-large', [ONE, TWO]);
      await engine.putPage('notes/size-inline', { type: 'note', title: 'Inline', compiled_truth: 'x'.repeat(4000), timeline: '' });
    }
    const expected = { key: null, value: String(ONE.body.byteLength + TWO.body.byteLength) };
    expect(await last(pg)).toEqual(expected);
    expect(await last(rust!)).toEqual(expected);
    // A deleted segmented page still counts, as the statement reads every row of `pages`.
    for (const engine of [pg, rust!]) await engine.softDeletePage('notes/size-large');
    expect(await last(rust!)).toEqual(await last(pg));
  });

  rustRun('readLedgerSource with batch reports whether the brain is managed', async () => {
    const enabled = async (engine: BrainEngine) => (await engine.readLedgerSource('default', { batch: true }))!.managedRows![0]!.enabled;
    for (const engine of [pg, rust!]) {
      await engine.putPage('notes/ledger-probe', { type: 'note', title: 'Probe', compiled_truth: 'probe' });
      expect(await enabled(engine)).toBe(false);
      await (await engine.writerReleaseStore()).setBrainEnabled(true);
      try {
        expect(await enabled(engine)).toBe(true);
      } finally {
        await (await engine.writerReleaseStore()).setBrainEnabled(false);
      }
      expect(await enabled(engine)).toBe(false);
    }
  });

  rustRun('readContentReceiptBinding returns the receipt with its owner binding, and null for a source missing any part', async () => {
    const seed = async (engine: BrainEngine, id: string, localPath: string, parts: { receipt?: boolean; binding?: boolean; host?: boolean; owner?: boolean }) => {
      if (engine === pg) await pg.executeRaw('INSERT INTO sources(id, name, local_path) VALUES ($1, $1, $2)', [id, localPath]);
      else await createRustSource(engine, id, {}, localPath);
      const incarnation = String((await engine.readSourceState(id))!.incarnation);
      const worktreeId = randomUUID();
      await engine.transaction(async tx => {
        const claim = await tx.worktreeClaimStore();
        await claim.insertWorktree({ id: worktreeId, ownerHostId: parts.owner === false ? null : HOST, manifest: { prepared_at: '2026-01-01T00:00:00Z' } });
        if (parts.host !== false) await claim.insertHostBinding({ worktreeId, hostId: HOST, localPath, coordinationPath: `${localPath}.lock` });
        if (parts.binding !== false) await claim.insertSourceBinding({ sourceId: id, incarnation, worktreeId, relativePath: 'brain/docs' });
      });
      if (parts.receipt !== false) await engine.setConfig(`shared_skills.content.v1.${id}.${incarnation}`, '{"receipt":true}');
      return incarnation;
    };
    const cases: Array<[string, Parameters<typeof seed>[3]]> = [
      ['full-source', {}], ['no-receipt', { receipt: false }], ['no-binding', { binding: false }], ['no-host', { host: false }], ['no-owner', { owner: false }],
    ];
    for (const [id, parts] of cases) {
      const a = await seed(pg, id, `/srv/${id}`, parts);
      const b = await seed(rust!, id, `/srv/${id}`, parts);
      const fromPg = await pg.readContentReceiptBinding(id);
      const fromRust = await rust!.readContentReceiptBinding(id);
      if (id === 'full-source') {
        expect(fromPg).toMatchObject({ incarnation: a, key: `shared_skills.content.v1.${id}.${a}`, value: '{"receipt":true}', owner_host_id: HOST, worktree_root: `/srv/${id}`, relative_path: 'brain/docs' });
        expect(fromRust).toMatchObject({ incarnation: b, key: `shared_skills.content.v1.${id}.${b}`, value: '{"receipt":true}', owner_host_id: HOST, worktree_root: `/srv/${id}`, relative_path: 'brain/docs' });
        expect(fromRust!.manifest).toEqual(fromPg!.manifest);
        expect(typeof fromRust!.brain_id).toBe('string');
      } else {
        expect(fromPg).toBeNull();
        expect(fromRust).toBeNull();
      }
    }
    expect(await rust!.readContentReceiptBinding('never-registered')).toBeNull();
  });

  rustRun('a belief batch on a page key not held keeps its belief_page_key_not_held refusal', async () => {
    const engine = rust!;
    // The coverage writer's setup is separately unsupported on this engine. This seam supplies the active ledger row
    // so the real Rust transaction reaches the cleanup path that must not issue raw SQL while preserving the guard.
    const attempt = engine.transaction(async tx => {
      const original = tx.readLedgerSource.bind(tx);
      tx.readLedgerSource = async (sourceId, opts) => opts?.batch
        ? { ...(await original(sourceId, opts))!, coverage: 'coverage.started', managedRows: [{ enabled: false }], planModePrev: 'auto' }
        : original(sourceId, opts);
      return withBeliefBatch(tx, { sourceId: 'default', slugs: ['companies/acme-example'], op: 'probe' }, async () => undefined);
    });
    await expect(attempt).rejects.toMatchObject({ code: 'belief_page_key_not_held' });
  });
});
