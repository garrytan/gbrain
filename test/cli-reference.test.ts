import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { MANIFEST, type PublicSurface } from '../scripts/build-public-surface.ts';
import {
  CLI_REFERENCE_PATH,
  loadCliMetadata,
  main,
  renderCliReferenceMarkdown,
} from '../scripts/generate-cli-reference.ts';

const REPO_ROOT = resolve(import.meta.dir, '..');
const SURFACE_PATH = join(REPO_ROOT, MANIFEST);
const DOC_PATH = join(REPO_ROOT, CLI_REFERENCE_PATH);

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-cli-ref-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('docs/CLI_REFERENCE.md generator', () => {
  test('committed CLI_REFERENCE.md is fresh and matches public-surface.json', async () => {
    expect(existsSync(SURFACE_PATH)).toBe(true);
    expect(existsSync(DOC_PATH)).toBe(true);

    const surface = JSON.parse(readFileSync(SURFACE_PATH, 'utf8')) as PublicSurface;
    const metadata = await loadCliMetadata(REPO_ROOT);
    const expected = renderCliReferenceMarkdown(surface, metadata);
    const actual = readFileSync(DOC_PATH, 'utf8');

    expect(actual).toBe(expected);
    expect(await main(['--check'], REPO_ROOT)).toBe(0);
  });

  test('every contracted command, flag, and JSON field appears in docs/CLI_REFERENCE.md', () => {
    const surface = JSON.parse(readFileSync(SURFACE_PATH, 'utf8')) as PublicSurface;
    const doc = readFileSync(DOC_PATH, 'utf8');

    for (const cmd of surface['cli-command']) {
      expect(doc).toContain(`| \`${cmd}\` |`);
    }
    const rowsByCmd = new Map<string, string>();
    for (const line of doc.split('\n')) {
      const m = line.match(/^\| `([^`]+)` \|/);
      if (m) rowsByCmd.set(m[1], line);
    }
    const commandsLongestFirst = [...surface['cli-command']].sort((a, b) => b.length - a.length);
    for (const entry of surface['cli-flag']) {
      const cmd = commandsLongestFirst.find((c) => entry.startsWith(c + ' -'));
      expect(cmd).toBeDefined();
      const flag = entry.slice(cmd!.length + 1);
      const row = rowsByCmd.get(cmd!);
      expect(row).toBeDefined();
      expect(row!).toContain('`' + flag + '`');
    }
    for (const field of surface['json-field']) {
      const idx = field.lastIndexOf(' .');
      if (idx >= 0) {
        expect(doc).toContain(`| \`${field.slice(0, idx)}\` | \`${field.slice(idx + 1)}\` |`);
      }
    }
    expect(doc).toContain(`**${surface['cli-command'].length} commands**`);
    expect(doc).toContain(`**${surface['cli-flag'].length} flags**`);
    expect(doc).toContain(`**${surface['config-key'].length} config keys**`);
    expect(doc).toContain(`**${Object.keys(surface['exit-code']).length} registered error exit codes**`);
  });

  test('top-help summaries cover wrapped, single-space, and hidden-op commands without raw JS escapes', () => {
    const doc = readFileSync(DOC_PATH, 'utf8');
    expect(doc).not.toContain('\\`');
    for (const cmd of [
      'gbrain setup',
      'gbrain telemetry',
      'gbrain export',
      'gbrain reindex-search-vector',
      'gbrain code-callers',
      'gbrain code-callees',
      'gbrain batch',
    ]) {
      const row = doc.split('\n').find((l) => l.startsWith('| `' + cmd + '` |'));
      expect(row).toBeDefined();
      expect(row!).not.toContain('Run `' + cmd + ' --help`');
    }
    const setupRow = doc.split('\n').find((l) => l.startsWith('| `gbrain setup` |'));
    expect(setupRow).toContain('claude-code');
    expect(setupRow).toContain('codex');
    expect(setupRow).toContain('verify');
    const batchRow = doc.split('\n').find((l) => l.startsWith('| `gbrain batch` |'));
    expect(batchRow).toContain('—');
  });

  test('output is deterministic across repeated renders', async () => {
    const surface = JSON.parse(readFileSync(SURFACE_PATH, 'utf8')) as PublicSurface;
    const metadata = await loadCliMetadata(REPO_ROOT);
    expect(renderCliReferenceMarkdown(surface, metadata)).toBe(renderCliReferenceMarkdown(surface, metadata));
  });

  test('supports short flags and rejects malformed or unmatched cli-flag entries', () => {
    const validSurface: PublicSurface = {
      version: 1,
      'cli-command': ['gbrain status'],
      'cli-flag': ['gbrain status -q', 'gbrain status --json'],
      'mcp-tool': [],
      'mcp-param': [],
      'json-field': [],
      'config-key': [],
      'exit-code': {},
    };
    const rendered = renderCliReferenceMarkdown(validSurface);
    expect(rendered).toContain('`--json`, `-q`');

    expect(() =>
      renderCliReferenceMarkdown({
        ...validSurface,
        'cli-flag': ['gbrain status json'],
      }),
    ).toThrow(/Malformed or unmatched cli-flag/);

    expect(() =>
      renderCliReferenceMarkdown({
        ...validSurface,
        'cli-flag': ['gbrain nonexistent --json'],
      }),
    ).toThrow(/Malformed or unmatched cli-flag/);

    expect(() =>
      renderCliReferenceMarkdown({
        ...validSurface,
        'cli-flag': ['gbrain status --bad flag'],
      }),
    ).toThrow(/Malformed flag token/);
  });

  test('main returns exit 2 on unknown flags and exit 1 when public-surface.json or doc is missing/stale', async () => {
    const dir = makeTmpDir();
    expect(await main(['--chek'], dir)).toBe(2);
    expect(existsSync(join(dir, CLI_REFERENCE_PATH))).toBe(false);
    // Missing public-surface.json
    expect(await main(['--check'], dir)).toBe(1);

    const surface: PublicSurface = {
      version: 1,
      'cli-command': ['gbrain status', 'gbrain query'],
      'cli-flag': ['gbrain query --json'],
      'mcp-tool': [],
      'mcp-param': [],
      'json-field': ['gbrain status --json .healthy'],
      'config-key': ['search.mode', 'engine'],
      'exit-code': { invalid_params: 2, not_found: 4 },
    };
    mkdirSync(join(dir, 'docs/contracts'), { recursive: true });
    writeFileSync(join(dir, MANIFEST), JSON.stringify(surface, null, 2));

    expect(await main(['--check'], dir)).toBe(1);
    expect(await main([], dir)).toBe(0);
    expect(await main(['--check'], dir)).toBe(0);

    writeFileSync(join(dir, CLI_REFERENCE_PATH), '# stale\n');
    expect(await main(['--check'], dir)).toBe(1);
  });
});
