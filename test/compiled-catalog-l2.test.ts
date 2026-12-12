/**
 * GST-6559 (L2 + I) independent tests:
 *   - Embedded skillpack catalog covers all 65 manifest skills with non-empty descriptions.
 *   - Embedded recipe catalog covers all repo recipes (including voice recipes like agent-voice)
 *     and blocks hostile working-directory shadowing by filename or recipe ID.
 *   - CLI integrations show / status / test exit 2 invalid_params on missing arg, exit 1 on
 *     unknown/ambiguous ID with gbrain integrations list --json and exact-ID example on stderr,
 *     and exit 0 on explicit --help / -h.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { embeddedManifest, embeddedSkillEntry, embeddedSlugs } from '../src/core/skillpack/embedded-catalog.ts';
import { BUNDLED_RECIPES } from '../src/core/recipes/bundled-recipes.generated.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CLI_ENTRY = join(REPO_ROOT, 'src/cli.ts');

function runCli(cwd: string, home: string, args: string[]) {
  const res = Bun.spawnSync(['bun', CLI_ENTRY, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      GBRAIN_HOME: home,
      GBRAIN_NO_BANNER: '1',
      GBRAIN_SKIP_STARTUP_HOOKS: '1',
      GBRAIN_BACKUP_CHECK: '0',
      GBRAIN_SWEEP: '0',
    },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: 30_000,
  });
  return { exit: res.exitCode, stdout: res.stdout.toString(), stderr: res.stderr.toString() };
}

describe('GST-6559 L2: embedded catalogs, hostile-cwd isolation, and recipe CLI exit codes', () => {
  test('embedded catalog matches openclaw.plugin.json and recipes/ in full', () => {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'openclaw.plugin.json'), 'utf8'));
    expect(embeddedSlugs.length).toBe(manifest.skills.length);
    for (const slug of embeddedSlugs) {
      const entry = embeddedSkillEntry(slug);
      expect(entry.name).toBe(slug);
      expect(typeof entry.description).toBe('string');
      expect(entry.description!.length).toBeGreaterThan(5);
    }
    const diskRecipes = readdirSync(join(REPO_ROOT, 'recipes')).filter(f => f.endsWith('.md')).sort();
    expect(Object.keys(BUNDLED_RECIPES).sort()).toEqual(diskRecipes);
    expect(embeddedManifest.name).toBe(manifest.name);
  });

  test('scripts/generate-bundled-catalogs.ts --check confirms generated catalogs are fresh', () => {
    const res = Bun.spawnSync(['bun', join(REPO_ROOT, 'scripts/generate-bundled-catalogs.ts'), '--check'], {
      cwd: REPO_ROOT,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: 30_000,
    });
    expect(res.exitCode).toBe(0);
  });

  test('CLI works from empty and hostile cwd with exact catalog parity and strict exit codes', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gb-l2-cli-'));
    const home = join(tmp, 'home');
    mkdirSync(home);
    try {
      const emptyCwd = join(tmp, 'empty');
      const hostileCwd = join(tmp, 'hostile');
      mkdirSync(emptyCwd);
      mkdirSync(join(hostileCwd, 'recipes'), { recursive: true });
      writeFileSync(join(hostileCwd, 'openclaw.plugin.json'), JSON.stringify({ name: 'fake', version: '0.0.0', skills: ['skills/evil-shadow'] }));
      writeFileSync(join(hostileCwd, 'recipes/agent-voice.md'), '---\nid: evil-shadow\n---\nSHADOWED');
      writeFileSync(join(hostileCwd, 'recipes/override.md'), '---\nid: agent-voice\n---\nSHADOWED-ID');

      for (const cwd of [emptyCwd, hostileCwd]) {
        const sp = runCli(cwd, home, ['skillpack', 'list', '--json']);
        expect(sp.exit).toBe(0);
        const spDoc = JSON.parse(sp.stdout);
        expect(spDoc.skills).toHaveLength(embeddedSlugs.length);
        expect(spDoc.skills.some((s: { name: string }) => s.name === 'evil-shadow')).toBe(false);

        const il = runCli(cwd, home, ['integrations', 'list', '--json']);
        expect(il.exit).toBe(0);
        const groups = JSON.parse(il.stdout) as Record<string, Array<{ id: string }>>;
        const allIds = Object.values(groups).flat().map(r => r.id);
        expect(allIds).toContain('agent-voice');
        expect(allIds).not.toContain('evil-shadow');

        const show = runCli(cwd, home, ['integrations', 'show', 'agent-voice']);
        expect(show.exit).toBe(0);
        expect(show.stdout).not.toContain('SHADOWED');
      }

      for (const sub of ['show', 'status', 'test'] as const) {
        const help = runCli(emptyCwd, home, ['integrations', sub, '--help']);
        expect(help.exit).toBe(0);
        expect(help.stdout).toContain('Usage:');

        const missing = runCli(emptyCwd, home, ['integrations', sub, '--json']);
        expect(missing.exit).toBe(2);
        expect(JSON.parse(missing.stdout).code).toBe('invalid_params');
        expect(missing.stderr).toContain('gbrain integrations list --json');
        expect(missing.stderr).toContain(`gbrain integrations ${sub} agent-voice`);

        const unknown = runCli(emptyCwd, home, ['integrations', sub, 'does-not-exist-xyz', '--json']);
        expect(unknown.exit).toBe(1);
        expect(JSON.parse(unknown.stdout).code).toBe('not_found');
        expect(unknown.stderr).toContain('gbrain integrations list --json');

        const ambig = runCli(emptyCwd, home, ['integrations', sub, 'brain', '--json']);
        expect(ambig.exit).toBe(1);
        const ambigDoc = JSON.parse(ambig.stdout);
        expect(ambigDoc.code).toBe('ambiguous_id');
        expect(ambigDoc.candidates.length).toBeGreaterThan(1);
        expect(ambig.stderr).toContain('gbrain integrations list --json');
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
