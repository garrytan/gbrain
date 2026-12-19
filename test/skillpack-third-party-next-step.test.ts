/**
 * After a third-party skillpack is scaffolded, gbrain prints the command to run
 * when the pack changes upstream. It printed `gbrain skillpack reference <pack>`,
 * but `skillpack reference` reads only gbrain's own bundle, so that command
 * always failed: exit 2, "Skill '<pack>' is not listed in
 * openclaw.plugin.json#skills".
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInitBrainPack } from '../src/core/skillpack/init-brain-pack.ts';

const REPO = resolve(import.meta.dir, '..');
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

describe('third-party scaffold follow-up', () => {
  test('the command printed for upstream changes runs and adds what the pack gained', () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-tp-next-'));
    dirs.push(root);
    const pack = join(root, 'deal');
    runInitBrainPack({ targetDir: pack, name: 'deal-brain', firstSkillSlug: 'diligence' });
    const workspace = join(root, 'workspace');
    mkdirSync(join(workspace, 'skills'), { recursive: true });
    writeFileSync(join(workspace, 'skills', 'RESOLVER.md'), '# Resolver\n');
    const home = join(root, 'home');
    const gbrain = (args: string[]) => spawnSync(process.execPath, ['run', join(REPO, 'src/cli.ts'), ...args],
      { cwd: root, encoding: 'utf8', timeout: 120_000, env: { ...process.env, GBRAIN_HOME: home, HOME: home } });

    const first = gbrain(['skillpack', 'scaffold', pack, '--workspace', workspace, '--trust']);
    expect(first.status, first.stderr).toBe(0);
    const next = first.stdout.match(/Run `(gbrain skillpack [^`]+)`/)?.[1];
    expect(next).toBeDefined();

    // The pack gains a file upstream; the printed command picks it up.
    writeFileSync(join(pack, 'skills', 'diligence', 'checklist.md'), '# Checklist\n');
    const again = gbrain(next!.split(' ').slice(1));
    expect(again.status, again.stderr).toBe(0);
    expect(existsSync(join(workspace, 'skills', 'diligence', 'checklist.md'))).toBe(true);
  }, 300_000);
});
