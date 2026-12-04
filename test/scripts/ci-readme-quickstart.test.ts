/**
 * scripts/ci-readme-quickstart.ts + .github/workflows/readme-quickstart.yml:
 * verifies README quick-start block extraction, clean keyless environment
 * construction, fail-closed assertions for cited search hits and typed graph
 * edges, and end-to-end runner behavior against a lightweight CLI stub.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { load as loadYaml } from 'js-yaml';
import {
  assertCitedSearchHit,
  assertKeylessEnv,
  assertTypedGraphEdge,
  buildCleanEnv,
  extractReadmeQuickstart,
  renderQuickstartCommand,
  runReadmeQuickstart,
  splitShellComment,
} from '../../scripts/ci-readme-quickstart.ts';

const ROOT = resolve(import.meta.dir, '../..');
const tempDirs: string[] = [];

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const VALID_README = [
  '# GBrain',
  '',
  '## What it looks like',
  '',
  '```markdown',
  '---',
  'type: person',
  'company: "[[companies/acme]]"',
  '---',
  'Alice leads engineering at [[companies/acme]].',
  '```',
  '',
  '## Quickstart',
  '',
  '### Self-hosted',
  '',
  '```bash',
  'bun install -g github:garrytan/gbrain#stable',
  'gbrain --version',
  'gbrain setup claude-code   # initializes ~/.gbrain (PGLite)',
  '```',
  '',
  '<details>',
  '<summary>Release binary alternative</summary>',
  '',
  '```bash',
  'curl -fsSL https://example.com/install.sh | bash',
  '```',
  '',
  '</details>',
  '',
  '```bash',
  '# Offline sample brain',
  'gbrain sources demo company-brain',
  '',
  'gbrain import <path-to-markdown-folder> --no-embed',
  'gbrain search "pricing"',
  'gbrain backlinks <slug>    # typed incoming links (e.g. companies/acme)',
  '```',
  '',
  '### Hosted (gbrain.io)',
  '',
  '```bash',
  'claude mcp add gbrain https://gbrain.io/mcp',
  '```',
  '',
].join('\n');

describe('extractReadmeQuickstart', () => {
  test('extracts the real repository README.md quick-start commands and example note', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8');
    const spec = extractReadmeQuickstart(readme);

    expect(spec.installCommand).toBe('bun install -g github:garrytan/gbrain#stable');
    expect(spec.searchQuery).toBe('pricing');
    expect(spec.targetSlug).toBe('companies/acme');
    expect(spec.examplePersonMarkdown).toContain('company: "[[companies/acme]]"');
    expect(spec.examplePersonMarkdown).toContain('[[companies/acme]]');
    expect(spec.commands.map((c) => splitShellComment(c).code.trim())).toEqual([
      'gbrain --version',
      'gbrain setup claude-code',
      'gbrain sources demo company-brain',
      'gbrain import <path-to-markdown-folder> --no-embed',
      'gbrain search "pricing"',
      'gbrain backlinks <slug>',
    ]);
  });

  test('ignores collapsible <details> blocks and stops before ### Hosted', () => {
    const spec = extractReadmeQuickstart(VALID_README);
    const codes = spec.commands.map((c) => splitShellComment(c).code.trim());
    expect(codes.some((c) => c.includes('curl'))).toBe(false);
    expect(codes.some((c) => c.includes('claude mcp add'))).toBe(false);
    expect(codes).toHaveLength(6);
  });

  test('fails closed on npm install trap, missing steps, or malformed blocks', () => {
    expect(() =>
      extractReadmeQuickstart(VALID_README.replace('bun install -g github:garrytan/gbrain#stable', 'npm install -g gbrain')),
    ).toThrow(/npm instead of GitHub Bun install/);

    expect(() => extractReadmeQuickstart(VALID_README.replace('### Self-hosted', '### Local'))).toThrow(
      /### Self-hosted/,
    );

    expect(() => extractReadmeQuickstart(VALID_README.replace('gbrain search "pricing"\n', ''))).toThrow(
      /missing a "gbrain search"/,
    );

    expect(() =>
      extractReadmeQuickstart(VALID_README.replace('gbrain backlinks <slug>    # typed incoming links (e.g. companies/acme)\n', '')),
    ).toThrow(/missing a "gbrain backlinks"/);

    expect(() => extractReadmeQuickstart(VALID_README.replace('</details>', ''))).toThrow(/Unclosed <details>/);

    expect(() =>
      extractReadmeQuickstart(VALID_README.replaceAll('companies/acme', 'companies/other').replace('companies/other)', 'companies/acme)')),
    ).toThrow(/does not link to target slug/);
  });

  test('extracts search query even when boolean flags precede the query term', () => {
    const withBoolFlag = VALID_README.replace('gbrain search "pricing"', 'gbrain search --json "pricing"');
    const spec = extractReadmeQuickstart(withBoolFlag);
    expect(spec.searchQuery).toBe('pricing');
  });
});

describe('renderQuickstartCommand and clean env', () => {
  test('quotes paths with spaces and fails on unresolved placeholders', () => {
    const rendered = renderQuickstartCommand('gbrain import <path-to-markdown-folder> --no-embed   # keep <ignored>', {
      notesDir: '/tmp/my notes/dir',
      targetSlug: 'companies/acme',
    });
    expect(rendered.codeWithoutComment).toBe("gbrain import '/tmp/my notes/dir' --no-embed");
    expect(rendered.executableLine).toBe("gbrain import '/tmp/my notes/dir' --no-embed # keep <ignored>");

    expect(() =>
      renderQuickstartCommand('gbrain get <unknown-arg>', {
        notesDir: '/tmp/notes',
        targetSlug: 'companies/acme',
      }),
    ).toThrow(/Unresolved placeholder "<unknown-arg>"/);
  });

  test('preserves hash characters inside quoted shell strings', () => {
    expect(splitShellComment('gbrain search "Q3 #pricing" # trailing note')).toEqual({
      code: 'gbrain search "Q3 #pricing"',
      comment: '# trailing note',
    });
  });

  test('buildCleanEnv produces a strictly keyless environment and assertKeylessEnv fails on leaked keys', () => {
    const env = buildCleanEnv({
      cleanHome: '/tmp/clean-home',
      binDir: '/tmp/bin',
      tmpDir: '/tmp/tmp',
      bunDir: '/usr/local/bin',
    });
    expect(() => assertKeylessEnv(env)).not.toThrow();
    expect(env.HOME).toBe('/tmp/clean-home');
    expect(env.GBRAIN_HOME).toBe('/tmp/clean-home');
    expect(env.GBRAIN_SKIP_STARTUP_HOOKS).toBe('1');
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();

    expect(() => assertKeylessEnv({ ...env, OPENAI_API_KEY: 'sk-test' })).toThrow(/OPENAI_API_KEY/);
    expect(() => assertKeylessEnv({ ...env, DATABASE_URL: 'postgres://localhost/db' })).toThrow(/DATABASE_URL/);
    expect(() => assertKeylessEnv({ ...env, GBRAIN_HOME: '/tmp/other' })).toThrow(/HOME === GBRAIN_HOME/);
  });
});

describe('assertCitedSearchHit (fail-closed)', () => {
  const importedSlugs = new Set(['people/alice', 'companies/acme', 'meetings/2026-04-22-pricing']);
  const goodHit = {
    slug: 'meetings/2026-04-22-pricing',
    source_id: 'default',
    chunk_text: 'Met with [[people/alice]] at [[companies/acme]] on enterprise pricing terms.',
    score: 1.03,
    chunk_id: 2,
    stale: false,
    delivered: { chunk_ids: [2] },
  };
  const goodLiteral = '[1.0300] [default] meetings/2026-04-22-pricing -- Met with [[people/alice]] on enterprise pricing';

  test('accepts a valid cited hit from imported notes', () => {
    const hit = assertCitedSearchHit({
      literalStdout: goodLiteral,
      jsonStdout: JSON.stringify([goodHit]),
      importedSlugs,
      searchQuery: 'pricing',
    });
    expect(hit.slug).toBe('meetings/2026-04-22-pricing');
    expect(hit.source_id).toBe('default');
    expect(hit.chunk_ids).toEqual([2]);
  });

  test('rejects empty hits, unimported slugs, missing excerpts, stale hits, missing citations, or uncited literal output', () => {
    expect(() =>
      assertCitedSearchHit({ literalStdout: goodLiteral, jsonStdout: '[]', importedSlugs, searchQuery: 'pricing' }),
    ).toThrow(/returned 0 hits/);

    expect(() =>
      assertCitedSearchHit({
        literalStdout: goodLiteral,
        jsonStdout: JSON.stringify([{ ...goodHit, slug: 'unrelated/page' }]),
        importedSlugs,
        searchQuery: 'pricing',
      }),
    ).toThrow(/No cited search hit/);

    expect(() =>
      assertCitedSearchHit({
        literalStdout: goodLiteral,
        jsonStdout: JSON.stringify([{ ...goodHit, chunk_text: 'No matching query word here' }]),
        importedSlugs,
        searchQuery: 'pricing',
      }),
    ).toThrow(/No cited search hit/);

    expect(() =>
      assertCitedSearchHit({
        literalStdout: goodLiteral,
        jsonStdout: JSON.stringify([{ ...goodHit, chunk_id: undefined, delivered: { chunk_ids: [] } }]),
        importedSlugs,
        searchQuery: 'pricing',
      }),
    ).toThrow(/No cited search hit/);

    expect(() =>
      assertCitedSearchHit({
        literalStdout: goodLiteral,
        jsonStdout: JSON.stringify([{ ...goodHit, stale: true }]),
        importedSlugs,
        searchQuery: 'pricing',
      }),
    ).toThrow(/No cited search hit/);

    expect(() =>
      assertCitedSearchHit({
        literalStdout: 'Found something without any slug citation',
        jsonStdout: JSON.stringify([goodHit]),
        importedSlugs,
        searchQuery: 'pricing',
      }),
    ).toThrow(/did not cite any matching imported slug/);
  });
});

describe('assertTypedGraphEdge (fail-closed)', () => {
  const importedSlugs = new Set(['people/alice', 'companies/acme', 'meetings/2026-04-22-pricing']);
  const typedEdge = {
    from_slug: 'people/alice',
    to_slug: 'companies/acme',
    link_type: 'works_at',
    link_source: 'frontmatter',
    context: 'frontmatter.company: [[companies/acme]]',
  };
  const mentionEdge = {
    from_slug: 'meetings/2026-04-22-pricing',
    to_slug: 'companies/acme',
    link_type: 'mentions',
    link_source: 'markdown',
    context: 'Met with [[people/alice]] at [[companies/acme]]',
  };

  test('accepts a typed frontmatter/wikilink edge', () => {
    const json = JSON.stringify([mentionEdge, typedEdge]);
    const edge = assertTypedGraphEdge({
      literalStdout: json,
      jsonStdout: json,
      importedSlugs,
      targetSlug: 'companies/acme',
    });
    expect(edge.from_slug).toBe('people/alice');
    expect(edge.to_slug).toBe('companies/acme');
    expect(edge.link_type).toBe('works_at');
  });

  test('supports outgoing direction for gbrain links commands', () => {
    const json = JSON.stringify([typedEdge]);
    const edge = assertTypedGraphEdge({
      literalStdout: json,
      jsonStdout: json,
      importedSlugs,
      targetSlug: 'people/alice',
      direction: 'out',
    });
    expect(edge.from_slug).toBe('people/alice');
    expect(edge.to_slug).toBe('companies/acme');
    expect(edge.link_type).toBe('works_at');
  });

  test('rejects empty backlinks, untyped mentions-only edges, wrong targets, and missing literal output', () => {
    expect(() =>
      assertTypedGraphEdge({ literalStdout: '[]', jsonStdout: '[]', importedSlugs, targetSlug: 'companies/acme' }),
    ).toThrow(/returned 0 edges/);

    const mentionsOnly = JSON.stringify([mentionEdge]);
    expect(() =>
      assertTypedGraphEdge({
        literalStdout: mentionsOnly,
        jsonStdout: mentionsOnly,
        importedSlugs,
        targetSlug: 'companies/acme',
      }),
    ).toThrow(/Expected at least one typed graph edge/);

    const wrongTarget = JSON.stringify([{ ...typedEdge, to_slug: 'companies/other' }]);
    expect(() =>
      assertTypedGraphEdge({
        literalStdout: wrongTarget,
        jsonStdout: wrongTarget,
        importedSlugs,
        targetSlug: 'companies/acme',
      }),
    ).toThrow(/Expected at least one typed graph edge/);

    expect(() =>
      assertTypedGraphEdge({
        literalStdout: 'people/alice linked',
        jsonStdout: JSON.stringify([typedEdge]),
        importedSlugs,
        targetSlug: 'companies/acme',
      }),
    ).toThrow(/did not include a typed edge/);
  });
});

describe('runReadmeQuickstart end-to-end smoke (stubbed CLI)', () => {
  function makeStubCli(mode: 'pass' | 'no-search-hit' | 'untyped-edge-only' | 'setup-fail'): string {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-qs-stub-'));
    tempDirs.push(dir);
    const stubPath = join(dir, 'stub-gbrain');
    const searchJson =
      mode === 'no-search-hit'
        ? '[]'
        : JSON.stringify([
            {
              slug: 'meetings/2026-04-22-pricing',
              source_id: 'default',
              chunk_text: 'Met with [[people/alice]] at [[companies/acme]] on enterprise pricing terms.',
              score: 1.0,
              chunk_id: 2,
              stale: false,
            },
          ]);
    const backlinksJson =
      mode === 'untyped-edge-only'
        ? JSON.stringify([
            {
              from_slug: 'meetings/2026-04-22-pricing',
              to_slug: 'companies/acme',
              link_type: 'mentions',
              link_source: 'markdown',
              context: 'Met at [[companies/acme]]',
            },
          ])
        : JSON.stringify([
            {
              from_slug: 'people/alice',
              to_slug: 'companies/acme',
              link_type: 'works_at',
              link_source: 'frontmatter',
              context: 'frontmatter.company: [[companies/acme]]',
            },
          ]);

    writeFileSync(
      stubPath,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [ -n "${OPENAI_API_KEY:-}" ] || [ -n "${ANTHROPIC_API_KEY:-}" ]; then echo "key leaked" >&2; exit 9; fi',
        'if [ "$HOME" != "$GBRAIN_HOME" ]; then echo "HOME mismatch" >&2; exit 8; fi',
        'case "$1" in',
        '  --version)',
        '    echo "gbrain 0.60.999.0"',
        '    ;;',
        '  setup)',
        mode === 'setup-fail' ? '    echo "setup failed" >&2; exit 1' : '    mkdir -p "$HOME/.gbrain" && echo "Brain ready"',
        '    ;;',
        '  sources)',
        '    echo "Fictional company demo: 15 pages verified."',
        '    echo "Sources: company-demo::customers/acme-example"',
        '    ;;',
        '  import)',
        '    test -d "$2"',
        '    echo "3 pages imported"',
        '    ;;',
        '  search)',
        '    if [[ "$*" == *"--json"* ]]; then',
        `      printf '%s\\n' '${searchJson}'`,
        '    else',
        '      echo "[1.0000] [default] meetings/2026-04-22-pricing -- enterprise pricing terms"',
        '    fi',
        '    ;;',
        '  backlinks)',
        `    printf '%s\\n' '${backlinksJson}'`,
        '    ;;',
        '  *)',
        '    echo "unexpected command: $*" >&2; exit 2',
        '    ;;',
        'esac',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(stubPath, 0o755);
    return stubPath;
  }

  test('passes against real README.md when cited hit and typed edge exist and cleans up temp HOME', async () => {
    const logs: string[] = [];
    const result = await runReadmeQuickstart({
      repoRoot: ROOT,
      cliExecutable: makeStubCli('pass'),
      log: (line) => logs.push(line),
    });

    expect(result.commandsRun).toHaveLength(6);
    expect(result.citedHit.slug).toBe('meetings/2026-04-22-pricing');
    expect(result.typedEdge).toMatchObject({
      from_slug: 'people/alice',
      to_slug: 'companies/acme',
      link_type: 'works_at',
    });
    const homeLine = logs.find((l) => l.includes('clean keyless HOME='));
    expect(homeLine).toBeDefined();
    const homeDir = /HOME=(\S+)/.exec(homeLine!)?.[1];
    expect(homeDir && existsSync(homeDir)).toBe(false);
  });

  test('fails closed when cited search hit is missing', async () => {
    await expect(
      runReadmeQuickstart({
        repoRoot: ROOT,
        cliExecutable: makeStubCli('no-search-hit'),
        log: () => {},
      }),
    ).rejects.toThrow(/returned 0 hits/);
  });

  test('fails closed when only untyped mentions edges are returned', async () => {
    await expect(
      runReadmeQuickstart({
        repoRoot: ROOT,
        cliExecutable: makeStubCli('untyped-edge-only'),
        log: () => {},
      }),
    ).rejects.toThrow(/Expected at least one typed graph edge/);
  });

  test('resolves a relative cliExecutable path before executing in isolated workDir', async () => {
    const absStub = makeStubCli('pass');
    const relStub = relative(process.cwd(), absStub);
    const result = await runReadmeQuickstart({
      repoRoot: ROOT,
      cliExecutable: relStub,
      log: () => {},
    });
    expect(result.typedEdge.link_type).toBe('works_at');
  });

  test('fails closed when a quick-start command exits non-zero', async () => {
    await expect(
      runReadmeQuickstart({
        repoRoot: ROOT,
        cliExecutable: makeStubCli('setup-fail'),
        log: () => {},
      }),
    ).rejects.toThrow(/Command exited 1/);
  });
});

describe('.github/workflows/readme-quickstart.yml contract', () => {
  test('uses free ubuntu-latest runner, cancel-in-progress concurrency, bounded bun install, and quickstart script', () => {
    const wfPath = join(ROOT, '.github/workflows/readme-quickstart.yml');
    const doc = loadYaml(readFileSync(wfPath, 'utf8')) as {
      name: string;
      on: Record<string, unknown>;
      permissions: Record<string, string>;
      concurrency: { group: string; 'cancel-in-progress': boolean };
      jobs: Record<string, { 'runs-on': string; 'timeout-minutes': number; steps: Array<{ run?: string; 'timeout-minutes'?: number }> }>;
    };

    expect(doc.permissions).toEqual({ contents: 'read' });
    expect(doc.concurrency['cancel-in-progress']).toBe(true);
    expect(Object.keys(doc.on).sort()).toEqual(['pull_request', 'push', 'workflow_dispatch']);

    const job = doc.jobs['readme-quickstart']!;
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job['timeout-minutes']).toBeGreaterThan(0);

    const installStep = job.steps.find((s) => s.run?.includes('scripts/ci-bun-install.ts'));
    expect(installStep?.['timeout-minutes']).toBe(8);

    const runStep = job.steps.find((s) => s.run?.trim() === 'bun scripts/ci-readme-quickstart.ts');
    expect(runStep).toBeDefined();
  });
});
