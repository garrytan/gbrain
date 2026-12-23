/**
 * #12613: third-party skillpack scaffold must print a runnable shell-quoted `gbrain skillpack scaffold`
 * rerun hint instead of a nonexistent `gbrain skillpack reference <pack>` command.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInitBrainPack } from '../src/core/skillpack/init-brain-pack.ts';

const REPO = resolve(import.meta.dir, '..');
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('third-party scaffold rerun hint (#12613)', () => {
  test('printed follow-up command runs cleanly and picks up newly added upstream files', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-tp-next-12613-'));
    dirs.push(root);
    const pack = join(root, 'acme-pack');
    runInitBrainPack({ targetDir: pack, name: 'acme-pack', firstSkillSlug: 'diligence' });
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, 'skills'), { recursive: true });
    writeFileSync(join(workspace, 'skills', 'RESOLVER.md'), '# Resolver\n');
    const home = join(root, 'home');
    const gbrain = (args: string[]) =>
      spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), ...args], {
        cwd: root,
        encoding: 'utf8',
        timeout: 120_000,
        env: { ...process.env, GBRAIN_HOME: home, HOME: home },
      });

    const first = gbrain(['skillpack', 'scaffold', pack, '--workspace', workspace, '--trust']);
    expect(first.status, first.stderr).toBe(0);
    const next = first.stdout.match(/Run `(gbrain skillpack [^`]+)`/)?.[1];
    expect(next).toBeDefined();
    expect(next).toContain('skillpack scaffold');
    expect(next).not.toContain('skillpack reference');

    writeFileSync(join(pack, 'skills', 'diligence', 'checklist.md'), '# Checklist\n');
    const again = gbrain(next!.split(' ').slice(1));
    expect(again.status, again.stderr).toBe(0);
    expect(existsSync(join(workspace, 'skills', 'diligence', 'checklist.md'))).toBe(true);
  }, 180_000);

  test('quotes paths containing spaces in the printed scaffold rerun hint', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-tp-space-12613-'));
    dirs.push(root);
    const pack = join(root, 'pack with spaces');
    runInitBrainPack({ targetDir: pack, name: 'space-pack', firstSkillSlug: 'guide' });
    const workspace = join(root, 'ws with spaces');
    mkdirSync(join(workspace, 'skills'), { recursive: true });
    writeFileSync(join(workspace, 'skills', 'RESOLVER.md'), '# Resolver\n');
    const home = join(root, 'home');
    const res = spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), 'skillpack', 'scaffold', pack, '--workspace', workspace, '--trust'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
      env: { ...process.env, GBRAIN_HOME: home, HOME: home },
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toContain(`'${pack}'`);
    expect(res.stdout).toContain(`'${workspace}'`);
  }, 180_000);
});
