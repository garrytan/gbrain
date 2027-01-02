/** #11526: an empty secret store must still warn about a surviving local ref from before a redaction rebuild. */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { secretStoreCheck } from '../src/commands/doctor/checks/secret-store.ts';
import { BACKUP_REF_PREFIX } from '../src/core/git/redact-unpushed.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

test('empty store does not silence a surviving local ref', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ref-report-'));
  const home = mkdtempSync(join(tmpdir(), 'ref-home-'));
  try {
    const git = (args: string[], input = '') => execFileSync('git', ['-C', root, ...args], { input, encoding: 'utf8' }).trim();
    git(['init', '-q']);
    const tree = git(['mktree']);
    const stamp = 'Fixture <> 1800000000 +0000';
    const head = git(['hash-object', '-w', '-t', 'commit', '--stdin'],
      ['tree ' + tree, 'author ' + stamp, 'committer ' + stamp, '', 'Seed', ''].join('\n'));
    git(['update-ref', 'HEAD', head]);
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    await withEnv({ GBRAIN_HOME: home }, async () => {
      const read = () => secretStoreCheck({ engine, remote: false } as unknown as DoctorContext);
      expect(await read()).toMatchObject({ status: 'ok', details: { entries: 0, checkouts: [] } });
      git(['update-ref', BACKUP_REF_PREFIX + 'sample', head]);
      const result = await read();
      expect(result.status).toBe('warn');
      expect(result.message).toContain('local ref');
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
