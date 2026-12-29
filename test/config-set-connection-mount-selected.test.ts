/**
 * #12788: `config set database_path|database_url` edits the host brain's config.json, so it must refuse when the command
 * selected a mount (`--brain`, GBRAIN_BRAIN_ID, `.gbrain-mount`, the mount's folder) or a brain that cannot be resolved.
 * Real CLI subprocess with a hermetic GBRAIN_HOME; every path and name is synthetic.
 */
import { afterAll, describe, expect, test as testRaw } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const homes: string[] = [];
const test = (name: string, fn: () => Promise<void>) => testRaw(name, fn, 120_000);
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

function setup() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-config-mount-')));
  homes.push(home);
  const folder = join(home, 'team-brain');
  const dotted = join(home, 'dotted');
  const config = join(home, '.gbrain', 'config.json');
  for (const dir of [join(home, '.gbrain'), folder, dotted]) mkdirSync(dir);
  writeFileSync(join(dotted, '.gbrain-mount'), 'team\n');
  writeFileSync(config, JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }, null, 2) + '\n');
  writeFileSync(join(home, '.gbrain', 'mounts.json'), JSON.stringify({
    version: 1, mounts: [{ id: 'team', path: folder, engine: 'pglite', database_path: join(home, 'team.pglite'), enabled: true }],
  }));
  return { home, folder, dotted, config };
}

async function gbrain(home: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const proc = Bun.spawn(['bun', 'run', CLI, ...args], {
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, GBRAIN_SKIP_STARTUP_HOOKS: '1', ...opts.env },
    cwd: opts.cwd ?? home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const URL = 'postgresql://postgres:postgres@127.0.0.1:9/team_db';

describe('#12788 config set of a host connection key with a mount selected', () => {
  for (const [key, value] of [['database_path', '/synthetic/elsewhere.pglite'], ['database_url', URL]] as const) {
    test(`${key}: every way of selecting the mount is refused and config.json keeps its bytes`, async () => {
      const s = setup();
      const before = readFileSync(s.config, 'utf8');
      const set = ['config', 'set', key, value];
      const runs = [
        await gbrain(s.home, ['--brain', 'team', ...set]),
        await gbrain(s.home, set, { env: { GBRAIN_BRAIN_ID: 'team' } }),
        await gbrain(s.home, set, { cwd: s.folder }),
        await gbrain(s.home, set, { cwd: s.dotted }),
      ];
      expect(readFileSync(s.config, 'utf8')).toBe(before);
      for (const r of runs) {
        expect(r.code).not.toBe(0);
        expect(r.stdout).not.toContain('Set ');
        expect(r.stderr).toContain(`${key} in config.json belongs to the host brain`);
        expect(r.stderr).toContain('brain "team"');
        expect(r.stderr).toContain(`gbrain --brain host config set ${key}`);
        expect(r.stderr).not.toContain('postgres:postgres');
      }
    });
  }

  test('an unregistered or malformed brain selection is refused and never edits the host', async () => {
    const s = setup();
    const before = readFileSync(s.config, 'utf8');
    const set = ['config', 'set', 'database_path', join(s.home, 'elsewhere.pglite')];
    const unknown = await gbrain(s.home, ['--brain', 'no-such-brain', ...set]);
    const malformed = await gbrain(s.home, set, { env: { GBRAIN_BRAIN_ID: 'Not A Brain' } });
    writeFileSync(join(s.home, '.gbrain', 'mounts.json'), '{ not json');
    const unreadable = await gbrain(s.home, set);
    expect(readFileSync(s.config, 'utf8')).toBe(before);
    for (const r of [unknown, malformed, unreadable]) {
      expect(r.code).not.toBe(0);
      expect(r.stderr).not.toContain('undefined');
    }
    expect(unknown.stderr).toContain('no-such-brain');
    expect(malformed.stderr).toContain('GBRAIN_BRAIN_ID');
    expect(unreadable.stderr).toContain('mounts.json');
  });

  test('controls: --brain host (from inside the mount too) and no selection set the host value', async () => {
    const s = setup();
    const a = join(s.home, 'a.pglite'), b = join(s.home, 'b.pglite');
    const explicit = await gbrain(s.home, ['--brain', 'host', 'config', 'set', 'database_path', a], { cwd: s.folder });
    expect(explicit.code, explicit.stderr).toBe(0);
    expect(JSON.parse(readFileSync(s.config, 'utf8')).database_path).toBe(a);
    const plain = await gbrain(s.home, ['config', 'set', 'database_path', b]);
    expect(plain.code, plain.stderr).toBe(0);
    expect(JSON.parse(readFileSync(s.config, 'utf8')).database_path).toBe(b);
  });
});
