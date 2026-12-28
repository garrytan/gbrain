/**
 * #8634: purge --dry-run runs scanPurgeTrailers preflight before returning a confirmation receipt,
 * and a missing/moved source checkout reports retryable: false pointing at sources status/set-path.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { submitPurgeFactMutation } from '../src/core/facts/purge.ts';
import { __setReasonGitStreamForTests, __setReasonScanCapsForTests } from '../src/core/reason-trailers.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

for (const backend of testBackends()) describe(`purge dry-run trailer preflight (${backend}, #8634)`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let workDir: string;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), 'gbrain-purge-preflight-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 180_000);

  afterAll(async () => {
    __setReasonGitStreamForTests();
    __setReasonScanCapsForTests();
    await close?.();
    rmSync(workDir, { recursive: true, force: true });
  }, 180_000);

  const localCtx = (sourceId: string): OperationContext => ({
    engine, config: {} as OperationContext['config'],
    logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
    dryRun: false, remote: false, sourceId,
  } as OperationContext);

  async function seedGitSource(name: string) {
    const root = join(workDir, name);
    writeFileSync(join(workDir, `${name}-marker`), 'file');
    rmSync(root, { recursive: true, force: true });
    const { mkdirSync } = await import('node:fs');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'notes.md'), '---\ntitle: Note\ntype: note\n---\nHello.\n');
    durableGitRepo(root, ['notes.md']);
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}') ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path", [name, root]);
    const row = await engine.insertFact({ fact: `Secret code ${name} 9912`, kind: 'fact', entity_slug: 'people/alice-example', source: 'test', visibility: 'world' }, { source_id: name });
    return { root, factId: row.id };
  }

  test('missing checkout refuses --purge --dry-run with retryable: false before returning confirm_token', async () => {
    const { root, factId } = await seedGitSource('preflight-missing');
    renameSync(root, `${root}-moved`);
    try {
      let caught: OperationError | null = null;
      try { await submitPurgeFactMutation(localCtx('preflight-missing'), { id: String(factId), dry_run: true }); }
      catch (err) { caught = err as OperationError; }
      expect(caught).toBeInstanceOf(OperationError);
      expect(caught!.code).toBe('reason_purge_scan_failed');
      expect(caught!.retryable).toBe(false);
      expect(caught!.suggestion).toContain('sources set-path');
      expect(caught!.fix?.argv).toContain('sources');
    } finally {
      renameSync(`${root}-moved`, root);
    }
  }, 60_000);

  test('non-directory local_path refuses --purge --dry-run with retryable: false', async () => {
    const filePath = join(workDir, 'not-a-dir.txt');
    writeFileSync(filePath, 'plain file');
    await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ('preflight-file', 'preflight-file', $1, '{}') ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path", [filePath]);
    const row = await engine.insertFact({ fact: 'Non-dir claim 4421', kind: 'fact', entity_slug: 'people/alice-example', source: 'test', visibility: 'world' }, { source_id: 'preflight-file' });
    let caught: OperationError | null = null;
    try { await submitPurgeFactMutation(localCtx('preflight-file'), { id: String(row.id), dry_run: true }); }
    catch (err) { caught = err as OperationError; }
    expect(caught).toBeInstanceOf(OperationError);
    expect(caught!.code).toBe('reason_purge_scan_failed');
    expect(caught!.retryable).toBe(false);
  }, 60_000);

  test('transient git scan failure refuses --purge --dry-run with retryable: true, and cap refusal honors --reason-scan-limit', async () => {
    const { factId } = await seedGitSource('preflight-transient');
    __setReasonGitStreamForTests(() => ({ ok: false, detail: 'simulated git failure' } as never));
    try {
      let caught: OperationError | null = null;
      try { await submitPurgeFactMutation(localCtx('preflight-transient'), { id: String(factId), dry_run: true }); }
      catch (err) { caught = err as OperationError; }
      expect(caught).toBeInstanceOf(OperationError);
      expect(caught!.code).toBe('reason_purge_scan_failed');
      expect(caught!.retryable).toBe(true);
    } finally {
      __setReasonGitStreamForTests();
    }

    __setReasonScanCapsForTests({ purge: 0 });
    try {
      let capped: OperationError | null = null;
      try { await submitPurgeFactMutation(localCtx('preflight-transient'), { id: String(factId), dry_run: true }); }
      catch (err) { capped = err as OperationError; }
      expect(capped).toBeInstanceOf(OperationError);
      expect(capped!.code).toBe('reason_purge_scan_capped');

      const ok = await submitPurgeFactMutation(localCtx('preflight-transient'), { id: String(factId), dry_run: true, reason_scan_limit: 5 });
      expect(ok.dry_run).toBe(true);
      expect(typeof ok.confirm_token).toBe('string');
    } finally {
      __setReasonScanCapsForTests();
    }
  }, 60_000);
});
