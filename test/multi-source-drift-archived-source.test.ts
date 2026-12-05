import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { doctorReportRemote } from '../src/commands/doctor/report-remote.ts';

let engine: PGLiteEngine;
let root = '';

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  root = mkdtempSync(join(tmpdir(), 'gbrain-archived-drift-'));
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(root, { recursive: true, force: true });
});

test('drift walk ignores archived sources', async () => {
  const activeRoot = join(root, 'active');
  const archivedRoot = join(root, 'archived');
  mkdirSync(activeRoot);
  mkdirSync(archivedRoot);
  writeFileSync(join(activeRoot, 'active-record.md'), '# a\n');
  writeFileSync(join(archivedRoot, 'retired-record.md'), '# r\n');
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ('src-active', 'src-active', $1)`, [activeRoot]);
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, archived) VALUES ('src-retired', 'src-retired', $1, TRUE)`, [archivedRoot]);
  await engine.putPage('retired-record', { type: 'note', title: 'Retired', compiled_truth: '.' });

  const report = await doctorReportRemote(engine, { remote: true });
  const check = report.checks.find(c => c.name === 'multi_source_drift');
  expect(check?.status).toBe('ok');
});
