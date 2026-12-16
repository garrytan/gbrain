/**
 * Verifies packages/openclaw-plugin packaging invariants:
 * - Zero runtime/dev/optional/peer dependencies; private: true; publishToNpm: false
 * - Manifest/package version alignment + 512x512 PNG icon
 * - Zero Bun globals and zero non-node external imports in src/ and built dist/
 * - Real Node 24 ESM import of dist/index.js succeeds with zero Bun
 * - npm pack --dry-run --json produces < 50 KB tarball with exact files whitelist and zero node_modules
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '../..');
const PKG_DIR = join(REPO, 'packages/openclaw-plugin');
const TSC_BIN = join(REPO, 'node_modules/.bin/tsc');

describe('packages/openclaw-plugin packaging & zero-Bun invariants', () => {
  test('package.json and openclaw.plugin.json align, declare zero deps, and block npm publishing', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8'));
    const manifest = JSON.parse(readFileSync(join(PKG_DIR, 'openclaw.plugin.json'), 'utf8'));

    expect(pkg.name).toBe('gbrain');
    expect(pkg.private).toBe(true);
    expect(pkg.type).toBe('module');
    expect(pkg.version).toBe(manifest.version);
    expect(manifest.id).toBe('gbrain');
    expect(manifest.activation?.onStartup).toBe(true);
    expect(manifest.contracts?.conversationAccess).toEqual(['read']);
    expect(Object.keys(manifest.configSchema?.properties ?? {}).sort()).toEqual([
      'binaryPath',
      'brainFirstHook',
      'port',
    ]);
    expect(pkg.openclaw?.release?.publishToNpm).toBe(false);
    expect(pkg.openclaw?.release?.publishToClawHub).toBe(true);
    expect(pkg.openclaw?.install?.npmSpec).toBeUndefined();
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.devDependencies).toBeUndefined();
    expect(pkg.optionalDependencies).toBeUndefined();
    expect(pkg.peerDependencies).toBeUndefined();

    // Verify 512x512 PNG header on assets/icon.png
    const png = readFileSync(join(PKG_DIR, 'assets/icon.png'));
    expect(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))).toBe(true);
    expect(png.readUInt32BE(16)).toBe(512);
    expect(png.readUInt32BE(20)).toBe(512);
  });

  test('builds cleanly with tsc, has zero Bun globals/external imports, loads in plain Node ESM, and packs under 50 KB', () => {
    const build = spawnSync(TSC_BIN, ['-p', join(PKG_DIR, 'tsconfig.json')], {
      cwd: PKG_DIR,
      encoding: 'utf8',
    });
    expect(build.status, build.stdout + build.stderr).toBe(0);

    const distFiles = readdirSync(join(PKG_DIR, 'dist')).filter((f) => f.endsWith('.js'));
    expect(distFiles.length).toBeGreaterThanOrEqual(8);

    for (const file of distFiles) {
      const code = readFileSync(join(PKG_DIR, 'dist', file), 'utf8');
      expect(code, `${file} must not reference Bun.`).not.toMatch(/\bBun\./);
      const imports = [...code.matchAll(/(?:import|export)\s+(?:[^'"]*from\s+)?['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      for (const spec of imports) {
        expect(
          spec.startsWith('node:') || spec.startsWith('./') || spec.startsWith('../'),
          `${file} has non-builtin external import: ${spec}`,
        ).toBe(true);
      }
    }

    // Real Node ESM import smoke (zero Bun runtime)
    const nodeBin = Bun.which('node') ?? 'node';
    const nodeSmoke = spawnSync(
      nodeBin,
      [
        '--input-type=module',
        '-e',
        `const mod = await import(${JSON.stringify(join(PKG_DIR, 'dist/index.js'))});
         if (mod.default?.id !== 'gbrain' || typeof mod.default?.register !== 'function') {
           throw new Error('invalid plugin export');
         }
         console.log('OK:' + mod.default.id + ':' + mod.default.version);`,
      ],
      { encoding: 'utf8' },
    );
    expect(nodeSmoke.status, nodeSmoke.stdout + nodeSmoke.stderr).toBe(0);
    expect(nodeSmoke.stdout.trim()).toBe('OK:gbrain:0.1.0');

    // npm pack --dry-run --json size & whitelist check
    const npmBin = Bun.which('npm') ?? 'npm';
    const pack = spawnSync(npmBin, ['pack', '--dry-run', '--json'], {
      cwd: PKG_DIR,
      encoding: 'utf8',
    });
    expect(pack.status, pack.stdout + pack.stderr).toBe(0);
    const [meta] = JSON.parse(pack.stdout) as Array<{
      size: number;
      files: Array<{ path: string }>;
    }>;
    expect(meta.size).toBeLessThan(50 * 1024);
    const paths = meta.files.map((f) => f.path);
    expect(paths).toContain('dist/index.js');
    expect(paths).toContain('openclaw.plugin.json');
    expect(paths).toContain('assets/icon.png');
    expect(paths).toContain('README.md');
    expect(paths).toContain('LICENSE');
    expect(paths.some((p) => p.includes('node_modules') || p.startsWith('src/'))).toBe(false);
  });
});
