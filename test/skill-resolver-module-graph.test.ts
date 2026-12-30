/**
 * GBRA-377 PR A: the skill resolver stays engine-free.
 *
 * 1. Protects: the turn path (src/core/skills/resolver/index.ts) loads only
 *    its own leaf modules, @gskills/core, the CJK ranges, the version and
 *    js-yaml, both statically and after a bundled build and a turn (dynamic
 *    imports); the CLI module loads no engine, database driver, operations
 *    table or AI gateway. So a resolve works on a thin client, a brainless
 *    install and while `gbrain serve` holds the PGLite lock.
 * 2. Fails when: a resolver module imports skill-catalog.ts, operations.ts,
 *    an engine or a provider, statically or dynamically, or when the hook lane
 *    worker reaches build/build-thread/handle/index (locally or in @gskills/core).
 * 3. Seam: none. A child process loads each entry into a fresh registry
 *    (pattern: test/cold-read-module-graph.test.ts).
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const REPO_ROOT = resolve(import.meta.dir, '..');
const CORE_PKG_DIR = join(REPO_ROOT, 'node_modules', '@gskills', 'core');
const CORE_EXPORTS = (JSON.parse(readFileSync(join(CORE_PKG_DIR, 'package.json'), 'utf8')) as {
  exports: Record<string, { import?: string } | string>;
}).exports;

function loadedBy(script: string): string[] {
  const r = Bun.spawnSync([process.execPath, '-e', `${script}; console.log(JSON.stringify(Object.keys(require.cache)));`], { cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' });
  expect(r.exitCode, r.stderr.toString()).toBe(0);
  return (JSON.parse(r.stdout.toString().trim().split('\n').pop()!) as string[]).map(f => f.slice(REPO_ROOT.length + 1)).sort();
}

const LEAF = new Set(['src/core/cjk.ts', 'src/core/fs-durable.ts', 'src/version.ts', 'package.json', 'src/core/skill-description.ts', 'src/core/data-frontmatter.ts', 'src/core/exact-json.ts', 'src/core/effective-date.ts', 'node_modules/js-yaml/dist/js-yaml.mjs', 'node_modules/@gskills/core/package.json']);
const BUNDLED = new Set(['src/core/skills/bundled.ts', 'src/core/skills/bundled-skills.generated.ts', 'src/core/skill-frontmatter.ts']);
const FORBIDDEN = /^(src\/core\/(operations\.ts|engine\.ts|engine-(factory|open|connect|construct)\.ts|pglite-engine|postgres-engine\.ts|skill-catalog\.ts|ai\/)|node_modules\/(@electric-sql|postgres|openai|@anthropic-ai))/;

function resolveCoreImport(spec: string): string | null {
  if (!spec.startsWith('@gskills/core/')) return null;
  const sub = './' + spec.slice('@gskills/core/'.length);
  const entry = CORE_EXPORTS[sub];
  const rel = typeof entry === 'string' ? entry : entry?.import;
  return rel ? resolve(CORE_PKG_DIR, rel) : null;
}

describe('the skill resolver module graph', () => {
  test('static: the library loads only its leaf modules and @gskills/core', () => {
    const loaded = loadedBy(`await import(${JSON.stringify(join(REPO_ROOT, 'src/core/skills/resolver/index.ts'))})`);
    expect(loaded).toContain('node_modules/@gskills/core/dist/resolver/resolve.js');
    expect(loaded.filter(f => !f.startsWith('src/core/skills/resolver/') && !f.startsWith('node_modules/@gskills/core/') && !LEAF.has(f))).toEqual([]);
  }, 60_000);

  test('dynamic: a bundled build and a turn add only the bundled-skill reader and its assets', () => {
    const home = mkdtempSync(join(tmpdir(), 'skres-graph-'));
    try {
      const loaded = loadedBy(`const m = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/skills/resolver/index.ts'))}); await m.buildSkillIndex({ catalog: 'gb', bundled: true }, { home: ${JSON.stringify(home)} }); await m.resolveSkills({ message: 'daily briefing' }, { home: ${JSON.stringify(home)} })`);
      expect(loaded).toContain('src/core/skills/bundled.ts');
      expect(loaded.filter(f => !f.startsWith('src/core/skills/resolver/') && !f.startsWith('node_modules/@gskills/core/') && !f.startsWith('skills/') && !LEAF.has(f) && !BUNDLED.has(f))).toEqual([]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

  test('the hook lane worker reaches neither the build thread nor the warm handle', () => {
    const tsTranspiler = new Bun.Transpiler({ loader: 'ts' });
    const jsTranspiler = new Bun.Transpiler({ loader: 'js' });
    const reached = new Set<string>();
    const walk = (file: string) => {
      if (reached.has(file) || !existsSync(file)) return;
      reached.add(file);
      const transpiler = file.endsWith('.ts') ? tsTranspiler : jsTranspiler;
      for (const imp of transpiler.scanImports(readFileSync(file, 'utf8'))) {
        if (imp.kind === 'dynamic-import') continue;
        if (imp.path.startsWith('.') && (imp.path.endsWith('.ts') || imp.path.endsWith('.js'))) {
          walk(resolve(dirname(file), imp.path));
        } else if (imp.path.startsWith('@gskills/core/')) {
          const target = resolveCoreImport(imp.path);
          if (target) walk(target);
        }
      }
    };
    for (const entry of ['hook-worker.ts', 'lane-worker.ts', 'hook-lane.ts']) walk(join(REPO_ROOT, 'src/core/skills/resolver', entry));
    const local = [...reached].map(f => f.slice(REPO_ROOT.length + 1));
    expect(local).toContain('node_modules/@gskills/core/dist/resolver/resolve.js');
    expect(local.filter(f => /resolver\/(build-thread|handle|build|index)\.(ts|js)$/.test(f))).toEqual([]);
  });

  test('the CLI module loads no engine, driver, operations table or provider', () => {
    const loaded = loadedBy(`await import(${JSON.stringify(join(REPO_ROOT, 'src/commands/skill-resolver.ts'))})`);
    expect(loaded).toContain('src/commands/skill-resolver.ts');
    expect(loaded.filter(f => FORBIDDEN.test(f))).toEqual([]);
  }, 60_000);

  test('superseded duplicated resolver modules stay deleted now that @gskills/core owns them (GST-5215)', () => {
    const deleted = [
      'src/core/skills/resolver/block.ts',
      'src/core/skills/resolver/embed-http.ts',
      'src/core/skills/resolver/hook-input.ts',
      'src/core/skills/resolver/lock.ts',
      'src/core/skills/resolver/rank.ts',
      'src/core/skills/resolver/router-http.ts',
      'src/core/skills/resolver/routing.ts',
      'src/core/skills/resolver/session.ts',
      'src/core/skills/resolver/vectors.ts',
    ];
    for (const rel of deleted) {
      expect(existsSync(join(REPO_ROOT, rel)), `expected deleted module to stay removed: ${rel}`).toBe(false);
    }
  });
});
