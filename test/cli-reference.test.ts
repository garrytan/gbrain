/**
 * D4 — generated CLI reference (docs/CLI_REFERENCE.md): determinism, full
 * coverage of docs/contracts/public-surface.json, drift detection on --check,
 * committed freshness, and CI wiring.
 */

import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  CLI_REFERENCE_PATH,
  loadCliMetadata,
  main,
  renderCliReferenceMarkdown,
} from '../scripts/generate-cli-reference.ts';
import { MANIFEST, type PublicSurface } from '../scripts/build-public-surface.ts';
import { ARTIFACTS } from '../scripts/regen-all.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const surface = JSON.parse(readFileSync(join(REPO_ROOT, MANIFEST), 'utf8')) as PublicSurface;

describe('renderCliReferenceMarkdown', () => {
  test('deterministic and timestamp-free', async () => {
    const meta = await loadCliMetadata(REPO_ROOT);
    const first = renderCliReferenceMarkdown(surface, meta);
    const second = renderCliReferenceMarkdown(surface, meta);
    expect(second).toBe(first);
    expect(first).not.toMatch(/\b20\d{2}-\d{2}-\d{2}\b/);
  });

  test('covers every cli-command, cli-flag, and json-field from public-surface.json', async () => {
    const meta = await loadCliMetadata(REPO_ROOT);
    const md = renderCliReferenceMarkdown(surface, meta);

    for (const cmd of surface['cli-command']) {
      expect(md).toContain(`| \`${cmd}\` |`);
    }
    for (const entry of surface['cli-flag']) {
      const idx = entry.lastIndexOf(' --');
      const cmd = entry.slice(0, idx);
      const fl = entry.slice(idx + 1);
      const row = md.split('\n').find((l) => l.startsWith(`| \`${cmd}\` |`));
      expect(row, `missing row for ${cmd}`).toBeDefined();
      expect(row).toContain(`\`${fl}\``);
    }
    for (const jf of surface['json-field']) {
      const idx = jf.lastIndexOf(' .');
      expect(md).toContain(`| \`${jf.slice(0, idx)}\` | \`${jf.slice(idx + 1)}\` |`);
    }
    expect(md).toContain(`**${surface['cli-command'].length} commands**`);
    expect(md).toContain(`**${surface['cli-flag'].length} flags**`);
  });

  test('rejects a flag referencing an undeclared command', () => {
    const bad: PublicSurface = {
      ...surface,
      'cli-command': ['gbrain status'],
      'cli-flag': ['gbrain ghost --flag'],
    };
    expect(() => renderCliReferenceMarkdown(bad)).toThrow(/missing from cli-command/);
  });
});

describe('CLI reference freshness & drift guard', () => {
  test('committed docs/CLI_REFERENCE.md matches fresh render', async () => {
    const meta = await loadCliMetadata(REPO_ROOT);
    const committed = readFileSync(join(REPO_ROOT, CLI_REFERENCE_PATH), 'utf8');
    expect(committed).toBe(renderCliReferenceMarkdown(surface, meta));
  });

  test('--check fails on doc drift or public-surface.json drift and passes after regeneration', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-cli-ref-'));
    try {
      mkdirSync(join(dir, 'docs/contracts'), { recursive: true });
      const miniSurface: PublicSurface = {
        version: 1,
        'cli-command': ['gbrain doctor', 'gbrain search'],
        'cli-flag': ['gbrain search --limit'],
        'mcp-tool': ['search'],
        'mcp-param': ['search.query'],
        'config-key': ['search.mode'],
        'exit-code': { invalid_params: 2, write_pending: 10 },
        'json-field': ['gbrain skills resolve --json .block'],
      };
      writeFileSync(join(dir, MANIFEST), JSON.stringify(miniSurface, null, 2) + '\n');

      // Missing generated doc fails --check
      expect(await main(['--check'], dir)).toBe(1);

      // Generate succeeds and --check passes
      expect(await main([], dir)).toBe(0);
      expect(await main(['--check'], dir)).toBe(0);

      // Hand-editing docs/CLI_REFERENCE.md fails --check
      const outPath = join(dir, CLI_REFERENCE_PATH);
      writeFileSync(outPath, readFileSync(outPath, 'utf8') + '\nstale line\n');
      expect(await main(['--check'], dir)).toBe(1);

      // Regenerating restores green --check
      expect(await main([], dir)).toBe(0);
      expect(await main(['--check'], dir)).toBe(0);

      // Updating public-surface.json without regenerating fails --check
      miniSurface['cli-command'].push('gbrain status');
      miniSurface['cli-flag'].push('gbrain status --json');
      writeFileSync(join(dir, MANIFEST), JSON.stringify(miniSurface, null, 2) + '\n');
      expect(await main(['--check'], dir)).toBe(1);

      // Regenerating picks up the new command and passes --check
      expect(await main([], dir)).toBe(0);
      expect(await main(['--check'], dir)).toBe(0);
      expect(readFileSync(outPath, 'utf8')).toContain('| `gbrain status` | `--json` |');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('wired into regen:all (after public surface), ci-doc-checks.sh, and run-verify-parallel.sh', () => {
    const names = ARTIFACTS.map((a) => a.name);
    const pubIdx = names.indexOf('public surface (docs/contracts/public-surface.json)');
    const cliIdx = names.indexOf('CLI reference (docs/CLI_REFERENCE.md)');
    expect(cliIdx).toBeGreaterThan(pubIdx);
    expect(readFileSync(join(REPO_ROOT, 'scripts/ci-doc-checks.sh'), 'utf8')).toContain('check:cli-reference');
    expect(readFileSync(join(REPO_ROOT, 'scripts/run-verify-parallel.sh'), 'utf8')).toContain('"check:cli-reference"');
  });
});
