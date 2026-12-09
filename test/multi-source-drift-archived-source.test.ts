/**
 * #11076: doctor `multi_source_drift` (both local and remote reports) must skip
 * archived sources rather than treating retained archived folders as active routes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { buildChecks } from '../src/commands/doctor.ts';
import { doctorReportRemote } from '../src/commands/doctor/report-remote.ts';

let engine: PGLiteEngine;
let root: string;
let activeDir: string;
let archivedDir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  root = mkdtempSync(join(tmpdir(), 'gbrain-drift-archived-'));
  activeDir = join(root, 'active');
  archivedDir = join(root, 'archived');
  mkdirSync(join(activeDir, 'notes'), { recursive: true });
  mkdirSync(join(archivedDir, 'notes'), { recursive: true });
  writeFileSync(join(activeDir, 'notes', 'clean.md'), '# Clean\n');
  writeFileSync(join(archivedDir, 'notes', 'legacy.md'), '# Legacy\n');
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
}, 30_000);

beforeEach(async () => {
  await resetPgliteState(engine);
  await engine.executeRaw(
    "INSERT INTO sources(id,name,local_path,archived) VALUES('active-src','active-src',$1,FALSE),('archived-src','archived-src',$2,TRUE)",
    [activeDir, archivedDir],
  );
  await engine.executeRaw(
    "INSERT INTO pages(slug,source_id,type,title,compiled_truth,timeline) VALUES('notes/clean','active-src','note','Clean','ok',''),('notes/legacy','default','note','Legacy','ok','')",
  );
});

describe('multi_source_drift skips archived sources (#11076)', () => {
  test('local and remote doctor ignore archived source folders', async () => {
    const localChecks = await buildChecks(engine, ['--only', 'multi_source_drift']);
    const localDrift = localChecks.find(c => c.name === 'multi_source_drift');
    expect(localDrift?.status).toBe('ok');

    const remote = await doctorReportRemote(engine);
    const remoteDrift = remote.checks.find(c => c.name === 'multi_source_drift');
    expect(remoteDrift?.status).toBe('ok');

    const scoped = await doctorReportRemote(engine, { sourceIds: ['default', 'active-src', 'archived-src'] });
    const scopedDrift = scoped.checks.find(c => c.name === 'multi_source_drift');
    expect(scopedDrift?.status).toBe('ok');
  });

  test('negative control: un-archiving the source triggers multi_source_drift warning on both paths', async () => {
    await engine.executeRaw("UPDATE sources SET archived=FALSE WHERE id='archived-src'");

    const localChecks = await buildChecks(engine, ['--only', 'multi_source_drift']);
    expect(localChecks.find(c => c.name === 'multi_source_drift')?.status).toBe('warn');

    const remote = await doctorReportRemote(engine);
    expect(remote.checks.find(c => c.name === 'multi_source_drift')?.status).toBe('warn');
  });

  test('an unrelated source with historical malformed string config does not break scoped multi_source_drift', async () => {
    await engine.executeRaw(
      "INSERT INTO sources(id,name,local_path,archived,config) VALUES('corrupt-other','corrupt-other',NULL,FALSE,to_jsonb('not-valid-json'::text))",
    );
    const all = await engine.listAllSources();
    expect(all.find(s => s.id === 'corrupt-other')?.config).toEqual({});

    const scoped = await doctorReportRemote(engine, { sourceIds: ['default', 'active-src'] });
    const scopedDrift = scoped.checks.find(c => c.name === 'multi_source_drift');
    expect(scopedDrift?.status).toBe('ok');
  });
});
