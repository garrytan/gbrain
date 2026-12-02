/**
 * Regression suite for the three real-repo onboarding bugs (GST-4848 / HARN-1):
 * 1. Managed `gbrain sources add` and `worktreeManifest` on git repos with tracked symlinks (120000).
 * 2. Managed `gbrain import <dir> --no-embed` skipping reserved skill paths while single-file import still refuses.
 * 3. `gbrain embed --stale --yes` derived 1.5x cap completing under concurrent workers and tight headroom
 *    without weakening explicit `--max-usd` spend caps.
 *
 * Serial: Bug 3 configures the AI gateway and __setEmbedTransportForTests for the file.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { collectSyncableFiles } from '../src/commands/import.ts';
import { worktreeManifest } from '../src/core/persistence/worktree-manifest.ts';
import { flushTopologyTree } from '../src/core/persistence/topology-filesystem.ts';
import { runManagedSourceClone } from '../src/core/persistence/topology-clone.ts';
import { topologyPrincipal } from '../src/core/persistence/topology-locks.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { randomUUID } from 'node:crypto';
import { requireEmbedBackfillConsent, estimateEmbedBackfillUsd } from '../src/core/embed-consent.ts';
import { embedCostStopVerdict, noteEmbedCostStop, type EmbedCostStopFields } from '../src/core/embed-cost-cap.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { runEmbed, type EmbedResult } from '../src/commands/embed.ts';
import { withEnv } from './helpers/with-env.ts';

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const gitCommit = (root: string, msg: string) =>
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);

const runCli = async (home: string, cwd: string, ...args: string[]) => {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      GBRAIN_HOME: home,
      GBRAIN_DISABLE_UPDATE_CHECK: '1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
};

describe('Bug 1: tracked git symlinks (120000) in worktreeManifest and managed sources add', () => {
  test('worktreeManifest hashes tracked symlinks safely without following targets, while keeping confinement invariants', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-bug1-manifest-'));
    try {
      const repo = join(tmp, 'repo');
      const outside = join(tmp, 'outside-secret.txt');
      writeFileSync(outside, 'OUTSIDE_SECRET_DO_NOT_READ\n');
      mkdirSync(join(repo, '.claude'), { recursive: true });
      mkdirSync(join(repo, 'shared-skills'), { recursive: true });
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'AGENTS.md'), '# Agents guide for acme-example\n');
      writeFileSync(join(repo, 'shared-skills', 'guide.md'), '# Shared skill\n');
      // Tracked relative file symlink (like CLAUDE.md -> AGENTS.md)
      symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'));
      // Tracked directory symlink (like .claude/skills -> ../shared-skills)
      symlinkSync('../shared-skills', join(repo, '.claude', 'skills'));
      // Tracked dangling symlink
      symlinkSync('does-not-exist.md', join(repo, 'dangling.md'));
      // Tracked symlink pointing outside the checkout: target file must NEVER be read
      symlinkSync(outside, join(repo, 'outside-link.txt'));
      // Regular file whose contents equal the exact target string of CLAUDE.md (tests domain separation)
      writeFileSync(join(repo, 'plain-same-bytes.txt'), 'AGENTS.md');
      git(repo, 'add', '.');
      gitCommit(repo, 'initial repo with tracked symlinks');

      const manifest = worktreeManifest(repo, { withFiles: true });
      expect(manifest.scope).toBe('git');
      expect(manifest.files?.['CLAUDE.md']).toBeDefined();
      expect(manifest.files?.['.claude/skills']).toBeDefined();
      expect(manifest.files?.['dangling.md']).toBeDefined();
      expect(manifest.files?.['outside-link.txt']).toBeDefined();
      // Domain separation: symlink hash must never collide with a regular file containing the target string
      expect(manifest.files?.['CLAUDE.md']).not.toBe(manifest.files?.['plain-same-bytes.txt']);
      // Outside file bytes were NEVER hashed (changing outside file must not change manifest digest)
      writeFileSync(outside, 'DIFFERENT_OUTSIDE_CONTENT\n');
      expect(worktreeManifest(repo).digest).toBe(manifest.digest);

      // Retargeting a tracked symlink MUST change the manifest digest
      rmSync(join(repo, 'CLAUDE.md'));
      symlinkSync('shared-skills/guide.md', join(repo, 'CLAUDE.md'));
      expect(worktreeManifest(repo).digest).not.toBe(manifest.digest);

      // Restoring target restores identical digest
      rmSync(join(repo, 'CLAUDE.md'));
      symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'));
      expect(worktreeManifest(repo).digest).toBe(manifest.digest);

      // core.symlinks=false stub parity: regular file containing target text hashes identically
      const winClone = join(tmp, 'win-clone');
      execFileSync('git', ['clone', '-q', '-c', 'core.symlinks=false', repo, winClone]);
      expect(worktreeManifest(winClone).digest).toBe(manifest.digest);

      // Security invariant: replacing a regular tracked file (100644) with a symlink MUST still refuse
      rmSync(join(repo, 'AGENTS.md'));
      symlinkSync(outside, join(repo, 'AGENTS.md'));
      expect(() => worktreeManifest(repo)).toThrow(expect.objectContaining({ code: 'writer_manifest_unsafe' }));
      rmSync(join(repo, 'AGENTS.md'));
      writeFileSync(join(repo, 'AGENTS.md'), '# Agents guide for acme-example\n');

      // Security invariant: tree scope (non-git) MUST still refuse symlinks
      expect(() => worktreeManifest(repo, { scope: 'tree' })).toThrow(expect.objectContaining({ code: 'writer_manifest_unsafe' }));

      // flushTopologyTree: refuses unexpected symlinks by default, accepts verified tracked symlink paths without following targets
      expect(() => flushTopologyTree(repo)).toThrow(expect.objectContaining({ code: 'writer_manifest_unsafe' }));
      expect(() =>
        flushTopologyTree(repo, {
          allowedSymlinks: new Set(['CLAUDE.md', '.claude/skills', 'dangling.md', 'outside-link.txt']),
        }),
      ).not.toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test('gbrain sources add succeeds on a real git repo with tracked symlinks', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-bug1-cli-'));
    try {
      const home = join(tmp, 'home');
      const repo = join(tmp, 'acme-repo');
      mkdirSync(home, { recursive: true });
      mkdirSync(join(repo, '.claude'), { recursive: true });
      mkdirSync(join(repo, 'docs'), { recursive: true });
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'AGENTS.md'), '# Agents\n');
      writeFileSync(join(repo, 'docs', 'overview.md'), '# Overview\n\nAcme example repo docs.\n');
      symlinkSync('AGENTS.md', join(repo, 'CLAUDE.md'));
      symlinkSync('../docs', join(repo, '.claude', 'skills'));
      git(repo, 'add', '.');
      gitCommit(repo, 'init');

      const init = await runCli(home, repo, 'init', '--pglite', '--no-embedding');
      expect(init.code, init.stderr).toBe(0);

      const added = await runCli(home, repo, 'sources', 'add', 'acme-repo', '--path', repo);
      expect(added.code, added.stderr).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);

  test('runManagedSourceClone (reclone / URL clone) commits a git repo with tracked symlinks without following targets', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-bug1-clone-'));
    const home = join(tmp, 'home');
    const origin = join(tmp, 'origin-repo');
    const root = join(home, 'sources', 'acme-clone');
    mkdirSync(home, { recursive: true });
    mkdirSync(join(origin, '.claude'), { recursive: true });
    mkdirSync(join(origin, 'docs'), { recursive: true });
    git(origin, 'init', '-q');
    writeFileSync(join(origin, 'AGENTS.md'), '# Agents guide\n');
    writeFileSync(join(origin, 'docs', 'note.md'), '# Note\n\nAcme example note.\n');
    symlinkSync('AGENTS.md', join(origin, 'CLAUDE.md'));
    symlinkSync('../docs', join(origin, '.claude', 'skills'));
    symlinkSync('missing-target.md', join(origin, 'dangling.md'));
    git(origin, 'add', '.');
    gitCommit(origin, 'init tracked symlinks');
    execFileSync('git', ['clone', '-q', origin, root]);

    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await lite.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        await lite.executeRaw(
          'INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
          ['acme-clone', root, JSON.stringify({ managed_clone: true, remote_url: 'https://example.invalid/acme-clone.git' })],
        );
        await registerLocalWriter(lite, 'cli');
        await claimWorktree(lite, 'acme-clone', root);
        await lite.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

        const principal = await topologyPrincipal(lite);
        const requestId = randomUUID();
        const input = { operation: 'reclone' as const, sourceId: 'acme-clone', requestId };
        const result = await runManagedSourceClone(lite, input, principal, requestId, { ...input, requestId: undefined, dryRun: undefined }, {
          clone: async (_url, stage) => { execFileSync('git', ['clone', '-q', origin, stage]); },
        });
        expect(result).toMatchObject({ state: 'committed', cloned: true });
        expect(worktreeManifest(root).digest).toBe(worktreeManifest(origin).digest);
      });
    } finally {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await disposePersistenceConsumer(lite);
        await lite.disconnect();
      });
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('Bug 2: gbrain import <dir> --no-embed skips reserved skill paths cleanly while single-file refuses', () => {
  test('directory import skips packages/.../skills/.../SKILL.md and symlinks with exit 0; single-file still refuses', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-bug2-import-'));
    try {
      const home = join(tmp, 'home');
      const repo = join(tmp, 'state-repo');
      mkdirSync(home, { recursive: true });
      mkdirSync(join(repo, 'docs'), { recursive: true });
      mkdirSync(join(repo, 'packages', 'state-codemod-example', 'skills', 'migrate-v5-to-v6'), { recursive: true });
      mkdirSync(join(repo, 'skills', 'helper-example'), { recursive: true });
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'docs', 'guide.md'), '# Guide\n\nOrdinary documentation for acme-example.\n');
      writeFileSync(
        join(repo, 'packages', 'state-codemod-example', 'skills', 'migrate-v5-to-v6', 'SKILL.md'),
        '---\nname: migrate-v5-to-v6\ndescription: Migration skill\n---\n# Migration skill\n',
      );
      writeFileSync(join(repo, 'skills', 'helper-example', 'SKILL.md'), '# Local skill\n');
      writeFileSync(join(repo, 'skillpack.json'), '{"name":"example-pack"}\n');
      git(repo, 'add', '.');
      gitCommit(repo, 'init repo with nested skills');

      const init = await runCli(home, repo, 'init', '--pglite', '--no-embedding');
      expect(init.code, init.stderr).toBe(0);
      const added = await runCli(home, repo, 'sources', 'add', 'state-repo', '--path', repo);
      expect(added.code, added.stderr).toBe(0);
      // Add an untracked symlinked .md file after sources add so Bug 2 fails independently of Bug 1
      symlinkSync('guide.md', join(repo, 'docs', 'guide-alias.md'));

      // 1. Directory import of repo root succeeds with exit 0 and 0 errors
      const dirImport = await runCli(home, repo, 'import', repo, '--source', 'state-repo', '--no-embed', '--json');
      expect(dirImport.code, dirImport.stderr).toBe(0);
      const parsed = JSON.parse(dirImport.stdout);
      expect(parsed.errors).toBe(0);
      expect(parsed.imported).toBeGreaterThanOrEqual(1);
      expect(dirImport.stderr.toLowerCase()).toContain('skill');

      // Ordinary doc imported; reserved skill pages NEVER published
      const guideGet = await runCli(home, repo, 'get', 'docs/guide', '--source', 'state-repo', '--json');
      expect(guideGet.code, guideGet.stderr).toBe(0);
      const skillGet = await runCli(
        home,
        repo,
        'get',
        'packages/state-codemod-example/skills/migrate-v5-to-v6/skill',
        '--source',
        'state-repo',
        '--json',
      );
      expect(skillGet.code).not.toBe(0);

      // 2. Subdirectory import INSIDE skills/ under bound source root also skips cleanly with exit 0
      const subDirImport = await runCli(
        home,
        repo,
        'import',
        join(repo, 'packages', 'state-codemod-example', 'skills'),
        '--source',
        'state-repo',
        '--no-embed',
        '--json',
      );
      expect(subDirImport.code, subDirImport.stderr).toBe(0);
      expect(JSON.parse(subDirImport.stdout).errors).toBe(0);

      // 3. Explicit single-file import of reserved skill MUST STILL refuse with skill_bundle_required
      const singleSkill = await runCli(
        home,
        repo,
        'import',
        join(repo, 'packages', 'state-codemod-example', 'skills', 'migrate-v5-to-v6', 'SKILL.md'),
        '--source',
        'state-repo',
        '--no-embed',
        '--json',
      );
      expect(singleSkill.code).not.toBe(0);
      expect(singleSkill.stderr + singleSkill.stdout).toContain('skill');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});

describe('Bug 2: the git file listing never returns a path below a symlinked folder', () => {
  test('a tracked file whose folder was replaced by a symlink is left out, like a symlinked leaf', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-bug2-ancestor-'));
    try {
      const repo = join(tmp, 'repo'), outside = join(tmp, 'outside');
      mkdirSync(join(repo, 'docs', 'deep'), { recursive: true });
      mkdirSync(join(outside, 'deep'), { recursive: true });
      git(repo, 'init', '-q');
      writeFileSync(join(repo, 'docs', 'deep', 'note.md'), '# Note\n');
      writeFileSync(join(repo, 'kept.md'), '# Kept\n');
      writeFileSync(join(outside, 'deep', 'note.md'), '# Outside the checkout\n');
      git(repo, 'add', '.');
      rmSync(join(repo, 'docs'), { recursive: true });
      symlinkSync(outside, join(repo, 'docs'));
      expect(collectSyncableFiles(repo)).toEqual([join(repo, 'kept.md')]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Bug 3: embed --stale --yes auto-derived 1.5x cost_cap under concurrency', () => {
  const DIMS = 1536;
  let engine: PGLiteEngine;
  let home: string;
  let seededChunks = 0;

  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-bug3-embed-'));
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: DIMS,
      env: { OPENAI_API_KEY: 'sk-test-fake' },
    });
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();

    // Seed 24 real pages (~4.9 MB across ~1,800 chunks, ~205 KB per page) so openai:text-embedding-3-large ($0.13/MTok) estimates ~$0.18 -> $0.27-$0.29 derived cap
    const para = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega. '.repeat(14);
    for (let p = 0; p < 24; p++) {
      const slug = `docs/module-${String(p).padStart(2, '0')}`;
      const sections = Array.from({ length: 110 }, (_, c) => `## Section ${p}-${c}\n\n${para}`).join('\n\n');
      await importFromContent(
        engine,
        slug,
        `---\ntitle: Module ${p} Guide\ntype: note\n---\n\n${sections}\n`,
        { noEmbed: true },
      );
    }
    await engine.executeRaw('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL');
    const [row] = await engine.executeRaw<{ n: number | string }>('SELECT COUNT(*)::int AS n FROM content_chunks WHERE embedding IS NULL');
    seededChunks = Number(row?.n ?? 0);
  }, 120_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });

  function installRealisticTransport(delayMs = 20) {
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: DIMS,
      env: { OPENAI_API_KEY: 'sk-test-fake' },
    });
    let calls = 0;
    let totalBilledTokens = 0;
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      calls++;
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      const tokens = Math.max(1, Math.ceil(values.reduce((n, s) => n + s.length, 0) / 4));
      totalBilledTokens += tokens;
      return {
        embeddings: values.map(() => new Array(DIMS).fill(0.001)),
        usage: { tokens },
      };
    }) as never);
    return { stats: () => ({ calls, totalBilledTokens }) };
  }

  test('embed --stale --yes completes all ~1,800 chunks under auto-derived 1.5x cap with 20 concurrent workers', async () => {
    await engine.executeRaw('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL');
    const transport = installRealisticTransport(200);

    const est = await estimateEmbedBackfillUsd(engine, {});
    expect(est).not.toBeNull();
    expect(est!).toBeGreaterThan(0.15);
    expect(est!).toBeLessThan(0.28);

    const authorization = await withEnv({ GBRAIN_HOME: home, OPENAI_API_KEY: 'sk-test-fake' }, () =>
      requireEmbedBackfillConsent(engine, {
        command: 'embed',
        argv: ['gbrain', 'embed', '--stale'],
        args: ['--stale', '--yes'],
        scope: {},
      }),
    );
    expect(authorization).not.toBeNull();
    expect(authorization!.cap_source).toBe('derived');

    const result = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: home, OPENAI_API_KEY: 'sk-test-fake', GBRAIN_EMBED_CONCURRENCY: '20' },
      () => runEmbed(engine, ['--stale', '--yes'], null, { authorization }),
    ) as EmbedResult & EmbedCostStopFields;

    expect(result.reason).not.toBe('cost_cap');
    expect(result.failures ?? 0).toBe(0);
    expect(result.remaining_stale ?? 0).toBe(0);
    expect(result.embedded).toBe(seededChunks);
    expect(transport.stats().calls).toBeGreaterThan(0);
  }, 120_000);

  test('explicit --max-usd (user cap) remains strictly enforced and never overspends while surfacing reservation stops clearly', async () => {
    await engine.executeRaw('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL');
    installRealisticTransport(10);

    const tightAuth = await withEnv({ GBRAIN_HOME: home, OPENAI_API_KEY: 'sk-test-fake' }, () =>
      requireEmbedBackfillConsent(engine, {
        command: 'embed',
        argv: ['gbrain', 'embed', '--stale'],
        args: ['--stale', '--max-usd', '0.05'],
        scope: { unestimated: true },
      }),
    );
    expect(tightAuth!.cap_source).toBe('user');
    const tightResult = await withEnv(
      { GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: home, OPENAI_API_KEY: 'sk-test-fake', GBRAIN_EMBED_CONCURRENCY: '10' },
      () => runEmbed(engine, ['--stale', '--max-usd', '0.05'], null, { authorization: tightAuth }),
    ) as EmbedResult & EmbedCostStopFields;
    expect(tightResult.reason).toBe('cost_cap');
    expect(tightResult.spent_usd!).toBeLessThanOrEqual(0.05 + 1e-6);
    expect(tightResult.failures ?? 0).toBe(0);

    // Verdict surfaces reservation shortfall clearly when spent < cap
    const fields: Parameters<typeof noteEmbedCostStop>[0] = {};
    const refusal = new BudgetExhausted('reservation exceeds remaining cap', {
      reason: 'cost',
      spent: 0.049,
      cap: 0.05,
      projected: 0.002,
      outstanding: 0,
      capSource: 'user',
    });
    noteEmbedCostStop(fields, refusal, ['--stale', '--max-usd', '0.05']);
    const verdict = embedCostStopVerdict(fields, refusal);
    expect(verdict).toContain('0.0490');
    expect(verdict).toContain('0.0020');
  }, 120_000);
});
