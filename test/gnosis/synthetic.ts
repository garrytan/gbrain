import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vectors from '../../docs/contracts/gnosis/v1/vectors.json';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';

const postgres = process.argv[3] === 'postgres';
if (!['storage', 'ticks', 'owner', 'death'].includes(process.argv[2]) || process.argv.length !== (postgres ? 4 : 3)) {
  throw Error('Choose storage, ticks, owner or death.');
}
const url = process.env.GNOSIS_TEST_DATABASE;
if (postgres) {
  assertSafeE2eDatabaseUrl(url!);
  if (!/^\/gbrain_test_persistence_[a-f0-9]{32}$/.test(new URL(url!).pathname) ||
      !['127.0.0.1','localhost'].includes(new URL(url!).hostname)) throw Error('Isolated loopback test database required.');
}
const home = mkdtempSync(join(tmpdir(), 'gnosis-synthetic-'));
try {
  const checkout = join(home, 'checkout');
  mkdirSync(join(checkout, 'talks'), { recursive: true });
  const kind = process.argv[2] === 'owner' ? 'article' : 'note';
  writeFileSync(join(checkout, 'talks', 'trail.md'), `---\ntitle: Trail log\ntype: ${kind}\n---\n\n` + vectors.sources.meeting.body);
  const gitEnv = { PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  for (const args of [
    ['init', '-q'],
    ['config', 'user.name', 'Example'],
    ['config', 'user.email', 'example@example.invalid'],
    ['add', '--', 'talks/trail.md'],
    ['commit', '-qm', 'Seed a synthetic meeting'],
  ]) {
    execFileSync('git', args, { cwd: checkout, timeout: 10_000, env: gitEnv });
  }
  const storage = process.argv[2] === 'storage';
  execFileSync(process.execPath, ['--no-install', join(import.meta.dir, storage ? 'dormant-proof.ts' : 'ticks-proof.ts'),
    postgres ? 'postgres' : 'pglite'], {
    cwd: home, timeout: 180_000, stdio: 'inherit', env: {
      PATH: process.env.PATH, HOME: home, LANG: 'C.UTF-8', NODE_ENV: 'test', GBRAIN_TELEMETRY: 'off', GNOSIS_TEMP_HOME: home,
      GBRAIN_SCHEMA_PACK: 'gbrain-creator',
      ...(postgres ? { DATABASE_URL: url } : {}),
      ...(process.argv[2] === 'owner' ? { GNOSIS_OWNER: '1' } : {}),
      ...(process.argv[2] === 'death' ? { GNOSIS_DEATH: '1' } : {}),
    },
  });
} finally {
  rmSync(home, { recursive: true, force: true });
}
