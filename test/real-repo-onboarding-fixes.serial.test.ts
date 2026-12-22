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
import { singleFileReservedSkillRefusal } from '../src/commands/import-reserved-paths.ts';
import { worktreeManifest } from '../src/core/persistence/worktree-manifest.ts';
import { flushTopologyTree } from '../src/core/persistence/topology-filesystem.ts';
import { runManagedSourceClone } from '../src/core/persistence/topology-clone.ts';
import { topologyPrincipal } from '../src/core/persistence/topology-locks.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createHash, randomUUID } from 'node:crypto';
import { embedStaleForSource } from '../src/core/embed-stale.ts';
import { embedBatchKeepingUsable } from '../src/core/embed-retry.ts';
import { withBudgetTracker } from '../src/core/ai/gateway.ts';
import { __resetOperatorGitConfigForTests } from '../src/core/hardened-git.ts';
import { requireEmbedBackfillConsent, estimateEmbedBackfillUsd } from '../src/core/embed-consent.ts';
import { embedCostCap, embedCostStopVerdict, noteEmbedCostStop, type EmbedCostStopFields } from '../src/core/embed-cost-cap.ts';
import { BudgetExhausted, BudgetTracker } from '../src/core/budget/budget-tracker.ts';
import { estimateCostFromChars } from '../src/core/embedding-pricing.ts';
import { runEmbed, runEmbedCore, type EmbedResult } from '../src/commands/embed.ts';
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
    const root = join(home, '.gbrain', 'clones', 'acme-clone');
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

  test('Blocker 1: metered multi-chunk page banks and charges first split on cap stop, and resume sends only remaining chunks', async () => {
    const lite = new PGLiteEngine();
    try {
      await lite.connect({});
      await lite.initSchema();
      // >128KB compiled_truth triggers per-page metering (PageEmbedGrant) in planPageEmbedding.
      // Exceed PAGE_INLINE_MAX_BYTES (1 MiB) with clean prose so planPageEmbedding issues a real PageEmbedGrant row.
      const body = '# Split Metered Page\n\n'
        + Array.from({ length: 180 }, (_, i) => `## Section ${i}\n\nEngineering milestone note ${i} covering architecture design, sync durability, and search indexing. `.repeat(60)).join('\n\n');
      const imported = await importFromContent(lite, 'docs/split-metered.md', body, { noEmbed: true, sourceId: 'default' });
      const page = (await lite.getPage(imported.slug, { sourceId: 'default' }))!;
      const chunks = await lite.executeRaw<{ chunk_index: number; len: number }>(
        'SELECT chunk_index, length(chunk_text) AS len FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index',
        [page.id],
      );
      expect(chunks.length).toBeGreaterThan(100);

      const seenInputs: string[][] = [];
      __setEmbedTransportForTests(async ({ values }) => {
        seenInputs.push([...values]);
        const tokens = values.reduce((n, v) => n + Math.max(1, Buffer.byteLength(v, 'utf8')), 0);
        return {
          values,
          embeddings: values.map(() => new Array(1536).fill(0.01)),
          usage: { tokens },
          warnings: [],
        };
      });

      // Cap at ~60% of the first 100-chunk slice so withAdmittedEmbedBatch MUST split mid-batch, pay for the first
      // prefix, hit BudgetExhausted on the remainder, persist the paid prefix, and book spend on page_embedding_budget.
      const sliceBytes = chunks.slice(0, 60).reduce((s, c) => s + Number(c.len) + 50, 0);
      const capUsd = (sliceBytes * 0.13) / 1_000_000;
      const tightTracker = new BudgetTracker({
        label: 'split-partial-test',
        maxCostUsd: capUsd,
        auditPath: '/dev/null',
        capSource: 'user',
      });
      const firstRun = await withBudgetTracker(tightTracker, () =>
        embedStaleForSource(lite, 'default', { concurrency: 1, batchSize: 2000 }),
      );

      expect(tightTracker.totalSpent).toBeGreaterThan(0);
      expect(tightTracker.totalSpent).toBeLessThanOrEqual(capUsd + 1e-6);
      expect(firstRun.embedded).toBeGreaterThan(0);
      expect(firstRun.embedded).toBeLessThan(chunks.length);
      expect(firstRun.budgetExhausted).toBeInstanceOf(BudgetExhausted);
      expect(firstRun.complete).toBe(false);
      expect(firstRun.aborted).toBe(false);
      expect(firstRun.remaining).toBe(chunks.length - firstRun.embedded);
      const afterFirst = await lite.executeRaw<{ chunk_index: number; has_vec: boolean }>(
        'SELECT chunk_index, embedding IS NOT NULL AS has_vec FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index',
        [page.id],
      );
      const embeddedFirst = afterFirst.filter(r => r.has_vec).length;
      const remainingFirst = afterFirst.filter(r => !r.has_vec).length;
      expect(embeddedFirst).toBe(firstRun.embedded);
      expect(remainingFirst).toBe(chunks.length - firstRun.embedded);
      const [ledger] = await lite.executeRaw<{ spent_usd: number; reserved_usd: number }>(
        'SELECT spent_usd, reserved_usd FROM page_embedding_budget WHERE page_id = $1',
        [page.id],
      );
      const firstLedgerSpent = Number(ledger?.spent_usd ?? 0);
      expect(firstLedgerSpent).toBeGreaterThan(0);
      expect(Number(ledger?.reserved_usd ?? 0)).toBe(0);

      // Resume with ample budget: must send ONLY the remaining chunks, never re-billing the already-embedded prefix.
      seenInputs.length = 0;
      const resumeTracker = new BudgetTracker({
        label: 'split-partial-resume',
        maxCostUsd: 1.0,
        auditPath: '/dev/null',
        capSource: 'user',
      });
      const secondRun = await withBudgetTracker(resumeTracker, () =>
        embedStaleForSource(lite, 'default', { concurrency: 1, batchSize: 2000 }),
      );
      expect(secondRun.embedded).toBe(remainingFirst);
      expect(seenInputs.flat()).toHaveLength(remainingFirst);
      const [ledgerAfter] = await lite.executeRaw<{ spent_usd: number; reserved_usd: number }>(
        'SELECT spent_usd, reserved_usd FROM page_embedding_budget WHERE page_id = $1',
        [page.id],
      );
      const fullLedgerSpent = Number(ledgerAfter?.spent_usd ?? 0);
      const expectedFirstSpent = afterFirst.filter(r => r.has_vec)
        .reduce((sum, r) => sum + estimateCostFromChars(Number(chunks.find(c => c.chunk_index === r.chunk_index)!.len), 0.13), 0);
      const expectedFullSpent = chunks.reduce((sum, c) => sum + estimateCostFromChars(Number(c.len), 0.13), 0);
      expect(firstLedgerSpent).toBeCloseTo(expectedFirstSpent, 8);
      expect(firstLedgerSpent).toBeLessThan(expectedFullSpent * 0.85);
      expect(fullLedgerSpent).toBeCloseTo(expectedFullSpent, 8);
      expect(Number(ledgerAfter?.reserved_usd ?? 0)).toBe(0);

      // Finding 2 (cost-cap abort vs caller abort) + Finding 4 (inline importFromContent partial budget stop):
      // Inline import under tight cap persists paid prefix without stamping embedding_signature complete.
      const inlineBody = '# Inline Partial Page\n\n'
        + Array.from({ length: 12 }, (_, i) => `## Part ${i}\n\n${'Inline architecture note covering partial persistence. '.repeat(20)}`).join('\n\n');
      const inlineCap = embedCostCap(0.0005, 'user')!;
      const inlineImport = await inlineCap.metered(() => importFromContent(lite, 'docs/inline-partial.md', inlineBody, { sourceId: 'default' }));
      expect(inlineCap.hit()).toBeInstanceOf(BudgetExhausted);
      const [inlinePageRow] = await lite.executeRaw<{ id: number; embedding_signature: string | null }>(
        'SELECT id, embedding_signature FROM pages WHERE source_id = $1 AND slug = $2',
        ['default', inlineImport.slug],
      );
      const inlineChunks = await lite.executeRaw<{ has_vec: boolean }>(
        'SELECT embedding IS NOT NULL AS has_vec FROM content_chunks WHERE page_id = $1 ORDER BY chunk_index',
        [inlinePageRow!.id],
      );
      expect(inlineChunks.some(c => c.has_vec)).toBe(true);
      expect(inlineChunks.some(c => !c.has_vec)).toBe(true);
      expect(inlinePageRow!.embedding_signature).toBeNull();

      // Post-commit import callback must also report failed (never embedded) and leave embedding_signature NULL on partial budget stop.
      let postCommitFn: (() => Promise<{ status: string; error?: string }>) | undefined;
      const postImport = await importFromContent(lite, 'docs/post-commit-partial.md', inlineBody, {
        sourceId: 'default',
        onPostCommitEmbedding: cb => { postCommitFn = cb; },
      });
      expect(postCommitFn).toBeDefined();
      const postCap = embedCostCap(0.0005, 'user')!;
      const postOutcome = await postCap.metered(() => postCommitFn!());
      expect(postOutcome.status).toBe('failed');
      const [postRow] = await lite.executeRaw<{ embedding_signature: string | null }>(
        'SELECT embedding_signature FROM pages WHERE source_id = $1 AND slug = $2',
        ['default', postImport.slug],
      );
      expect(postRow!.embedding_signature).toBeNull();

      // Finding 3 (CLI per-chunk fan-out preserves paid prefix when a later chunk hits cost cap):
      await lite.executeRaw('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL WHERE page_id = $1', [inlinePageRow!.id]);
      let batchRejectOnce = true;
      __setEmbedTransportForTests(async ({ values }) => {
        if (batchRejectOnce && values.length > 1) {
          batchRejectOnce = false;
          throw Object.assign(new Error('400 invalid input length in batch'), { statusCode: 400 });
        }
        const tokens = values.reduce((n, v) => n + Math.max(1, Buffer.byteLength(v, 'utf8')), 0);
        return { values, embeddings: values.map(() => new Array(1536).fill(0.02)), usage: { tokens }, warnings: [] };
      });
      const fanoutCap = embedCostCap(0.0005, 'user')!;
      const fanoutRes = await fanoutCap.metered(() => runEmbedCore(lite, { slugs: [inlineImport.slug], sourceId: 'default', signal: fanoutCap.signal, quiet: true }));
      expect(fanoutCap.hit()).toBeInstanceOf(BudgetExhausted);
      expect(fanoutRes.embedded).toBeGreaterThan(0);
      expect(fanoutRes.embedded).toBeLessThan(inlineChunks.length);

      // Finding 2: embedCostCap signal installs paid partial vectors, while a real caller abort cancels install.
      await lite.executeRaw('DELETE FROM pages WHERE source_id = $1 AND slug = $2', ['default', postImport.slug]);
      await lite.executeRaw('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL WHERE page_id = $1', [inlinePageRow!.id]);
      const callerAc = new AbortController();
      __setEmbedTransportForTests(async ({ values }) => {
        const tokens = values.reduce((n, v) => n + Math.max(1, Buffer.byteLength(v, 'utf8')), 0);
        return { values, embeddings: values.map(() => new Array(1536).fill(0.03)), usage: { tokens }, warnings: [] };
      });
      const costCapOnly = embedCostCap(0.0005, 'user')!;
      const costCapRun = await costCapOnly.metered(() =>
        embedStaleForSource(lite, 'default', { concurrency: 1, batchSize: 2000, signal: costCapOnly.signal }),
      );
      expect(costCapRun.budgetExhausted).toBeInstanceOf(BudgetExhausted);
      expect(costCapRun.embedded).toBeGreaterThan(0);

      await lite.executeRaw('UPDATE content_chunks SET embedding = NULL, embedded_at = NULL WHERE page_id = $1', [inlinePageRow!.id]);
      const callerCap = new BudgetTracker({ label: 'caller-abort-test', maxCostUsd: 0.0005, auditPath: '/dev/null', capSource: 'user' });
      callerCap.onExhausted(() => callerAc.abort(new Error('operator cancelled job')));
      const callerAbortRun = await withBudgetTracker(callerCap, () =>
        embedStaleForSource(lite, 'default', { concurrency: 1, batchSize: 2000, signal: callerAc.signal }),
      );
      expect(callerAbortRun.aborted).toBe(true);
      expect(callerAbortRun.embedded).toBe(0);

      // Slice-boundary refusal + budget stop: 100 usable vectors in slice 0, zero-norm at index 100 in slice 1, cap-denied at index 101.
      const boundaryTexts = Array.from({ length: 102 }, (_, i) => `boundary item ${String(i).padStart(3, '0')} ${'x'.repeat(200)}`);
      __setEmbedTransportForTests(async ({ values }) => ({
        values,
        embeddings: values.map(v => v.startsWith('boundary item 100') ? new Array(1536).fill(0) : new Array(1536).fill(0.01)),
        usage: { tokens: values.reduce((n, v) => n + Math.max(1, Buffer.byteLength(v, 'utf8')), 0) },
        warnings: [],
      }));
      const slice0Bytes = boundaryTexts.slice(0, 100).reduce((s, t) => s + Buffer.byteLength(t, 'utf8'), 0);
      const item100Bytes = Buffer.byteLength(boundaryTexts[100]!, 'utf8');
      const boundaryCap = new BudgetTracker({
        label: 'slice-boundary-zero-norm',
        maxCostUsd: ((slice0Bytes + item100Bytes) * 0.13) / 1_000_000 + 1e-7,
        auditPath: '/dev/null',
        capSource: 'user',
      });
      const boundaryOut = await withBudgetTracker(boundaryCap, () => embedBatchKeepingUsable(boundaryTexts));
      expect(boundaryOut.partial?.completed).toBe(100);
      expect(boundaryOut.vectors.filter(Boolean)).toHaveLength(100);
      expect(boundaryOut.refused?.failures).toEqual([{ index: 100, reason: 'zero_norm' }]);
      expect(boundaryOut.vectors[100]).toBeNull();
      expect(boundaryOut.vectors[101]).toBeNull();
    } finally {
      __setEmbedTransportForTests(null);
      await lite.disconnect();
    }
  }, 60_000);

  test('Blocker 2: estimateEmbedBackfillUsd collapses title whitespace identically to buildContextualPrefix', async () => {
    const lite = new PGLiteEngine();
    try {
      await lite.connect({});
      await lite.initSchema();
      await lite.putPage('docs/whitespace-title', {
        title: 'A B',
        type: 'note',
        compiled_truth: '# A B\n\nBody text for estimation parity.\n',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'default' });
      const page = (await lite.getPage('docs/whitespace-title', { sourceId: 'default' }))!;
      await lite.executeRaw("UPDATE pages SET contextual_retrieval_mode = 'title' WHERE id = $1", [page.id]);
      await lite.upsertChunks('docs/whitespace-title', [
        { chunk_index: 0, chunk_text: 'Chunk body zero.', token_count: 10, chunk_source: 'compiled_truth' },
        { chunk_index: 1, chunk_text: 'Chunk body one.', token_count: 10, chunk_source: 'compiled_truth' },
      ], { sourceId: 'default' });

      const compactEst = await estimateEmbedBackfillUsd(lite, {});
      expect(compactEst).not.toBeNull();

      await lite.executeRaw('UPDATE pages SET title = $1 WHERE id = $2', ['A' + ' '.repeat(300) + 'B', page.id]);
      const paddedEst = await estimateEmbedBackfillUsd(lite, {});
      expect(paddedEst).toBeCloseTo(compactEst!, 12);

      // A title that sanitizes to empty ('</context>   ') adds zero wrapper chars.
      await lite.executeRaw('UPDATE pages SET title = $1 WHERE id = $2', ['', page.id]);
      const emptyEst = await estimateEmbedBackfillUsd(lite, {});
      await lite.executeRaw('UPDATE pages SET title = $1 WHERE id = $2', ['</context>   ', page.id]);
      const strippedEst = await estimateEmbedBackfillUsd(lite, {});
      expect(strippedEst).toBeCloseTo(emptyEst!, 12);
    } finally {
      await lite.disconnect();
    }
  }, 60_000);
});

describe('Blocker 3 & 4 regressions: external skills dir + symlink prefix + global core.symlinks=false', () => {
  test('Blocker 3: directory import inside external repo skills/ skips reserved files, and single-file through symlinked prefix still refuses', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-ext-skills-'));
    const home = join(tmp, 'home');
    const bound = join(tmp, 'bound');
    const extRepo = join(tmp, 'ext-repo');
    const symlinkPrefix = join(tmp, 'symlink-prefix');
    mkdirSync(home, { recursive: true });
    mkdirSync(bound, { recursive: true });
    mkdirSync(join(extRepo, 'skills', 'nested-skill'), { recursive: true });
    git(bound, 'init', '-q', '-b', 'main');
    writeFileSync(join(bound, 'readme.md'), '# Bound\n\nMain source.\n');
    git(bound, 'add', '.');
    gitCommit(bound, 'init bound');

    git(extRepo, 'init', '-q', '-b', 'main');
    writeFileSync(join(extRepo, 'skills', 'nested-skill', 'SKILL.md'), '# Skill\n\nDo not import as ordinary page.\n');
    git(extRepo, 'add', '.');
    gitCommit(extRepo, 'init ext');
    symlinkSync(extRepo, symlinkPrefix);

    try {
      const initRes = await runCli(home, tmp, 'init', '--pglite', '--no-embedding');
      expect(initRes.code, initRes.stderr).toBe(0);
      const addRes = await runCli(home, tmp, 'sources', 'add', 'bound-src', '--path', bound);
      expect(addRes.code, addRes.stderr).toBe(0);

      // 3a: importing the subfolder inside skills/ of an external git repo skips SKILL.md cleanly
      const dirRes = await runCli(home, tmp, 'import', join(extRepo, 'skills', 'nested-skill'), '--source', 'bound-src', '--no-embed', '--json');
      expect(dirRes.code, dirRes.stderr).toBe(0);
      const parsed = JSON.parse(dirRes.stdout.slice(dirRes.stdout.indexOf('{')));
      expect(parsed.imported).toBe(0);
      expect(parsed.errors).toBe(0);
      expect(parsed.reserved_skill_skipped).toBe(1);

      // 3b: single-file refusal resolves symlinked parent prefixes (like macOS /tmp -> /private/tmp) in both helper and CLI without admitting symlinked leaves
      const aliasSkillPath = join(symlinkPrefix, 'skills', 'nested-skill', 'SKILL.md');
      const symlinkPrefixRefusal = singleFileReservedSkillRefusal(aliasSkillPath, bound);
      expect(symlinkPrefixRefusal).toMatchObject({ code: 'skill_bundle_required' });
      const aliasCliRes = await runCli(home, tmp, 'import', aliasSkillPath, '--source', 'bound-src', '--no-embed', '--json');
      expect(aliasCliRes.code).not.toBe(0);
      expect(aliasCliRes.stderr).toContain('skill_bundle_required');
      const leafLink = join(extRepo, 'skills', 'nested-skill', 'link-skill.md');
      symlinkSync('SKILL.md', leafLink);
      const leafCliRes = await runCli(home, tmp, 'import', leafLink, '--source', 'bound-src', '--no-embed', '--json');
      expect(leafCliRes.code).not.toBe(0);
      expect(leafCliRes.stderr).toContain('symlinked input root');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test('Blocker 4: global core.symlinks=false matches native symlink digest while explicit local core.symlinks=true overrides global', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'gbrain-global-symlinks-'));
    const repo = join(tmp, 'repo');
    const globalCfg = join(tmp, 'gitconfig');
    mkdirSync(join(repo, 'notes'), { recursive: true });
    writeFileSync(globalCfg, '[core]\n\tsymlinks = false\n');
    try {
      git(repo, 'init', '-q', '-b', 'main');
      writeFileSync(join(repo, 'notes', 'real.md'), '# Real\n');
      symlinkSync('real.md', join(repo, 'notes', 'link.md'));
      git(repo, 'add', '.');
      gitCommit(repo, 'track symlink');
      // Remove any repo-local core.symlinks so global config decides, then replace link with Git's stub file.
      try { git(repo, 'config', '--local', '--unset-all', 'core.symlinks'); } catch {}
      rmSync(join(repo, 'notes', 'link.md'));
      writeFileSync(join(repo, 'notes', 'link.md'), 'real.md');

      const expected = `symlink:${createHash('sha256').update('real.md').digest('hex')}`;
      withEnv({ GIT_CONFIG_GLOBAL: globalCfg }, () => {
        __resetOperatorGitConfigForTests();
        const m = worktreeManifest(repo, { withFiles: true });
        expect(m.files!['notes/link.md']).toBe(expected);
      });

      // Conditional global [includeIf "gitdir:..."] applies only to repos matching gitdir, without reading local includes.
      const condCfg = join(tmp, 'cond.gitconfig');
      const incTarget = join(tmp, 'inc.gitconfig');
      const otherRepo = join(tmp, 'other-repo');
      mkdirSync(join(otherRepo, 'notes'), { recursive: true });
      git(otherRepo, 'init', '-q', '-b', 'main');
      writeFileSync(join(otherRepo, 'notes', 'real.md'), '# Real\n');
      symlinkSync('real.md', join(otherRepo, 'notes', 'link.md'));
      git(otherRepo, 'add', '.');
      gitCommit(otherRepo, 'track symlink');
      try { git(otherRepo, 'config', '--local', '--unset-all', 'core.symlinks'); } catch {}
      rmSync(join(otherRepo, 'notes', 'link.md'));
      writeFileSync(join(otherRepo, 'notes', 'link.md'), 'real.md');
      writeFileSync(incTarget, '[core]\n\tsymlinks = false\n');
      writeFileSync(condCfg, `[includeIf "gitdir:${repo}/"]\n\tpath = ${incTarget}\n`);
      const plainHash = createHash('sha256').update('real.md').digest('hex');
      withEnv({ GIT_CONFIG_GLOBAL: condCfg }, () => {
        __resetOperatorGitConfigForTests();
        expect(worktreeManifest(repo, { withFiles: true }).files!['notes/link.md']).toBe(expected);
        expect(worktreeManifest(otherRepo, { withFiles: true }).files!['notes/link.md']).toBe(plainHash);
      });

      // GIT_CONFIG_NOSYSTEM (1, 01, +1, 0x1) suppresses system core.symlinks=false just like ordinary git config.
      for (const noSysVal of ['1', '01', '+1', '0x1']) {
        withEnv({ GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: globalCfg, GIT_CONFIG_NOSYSTEM: noSysVal }, () => {
          __resetOperatorGitConfigForTests();
          expect(worktreeManifest(repo, { withFiles: true }).files!['notes/link.md']).toBe(plainHash);
        });
      }

      // Local core.symlinks=true explicitly overrides global false -> stub is hashed as an untagged regular file.
      git(repo, 'config', '--local', 'core.symlinks', 'true');
      withEnv({ GIT_CONFIG_GLOBAL: globalCfg }, () => {
        __resetOperatorGitConfigForTests();
        const m = worktreeManifest(repo, { withFiles: true });
        expect(m.files!['notes/link.md']).toBe(plainHash);
      });
    } finally {
      __resetOperatorGitConfigForTests();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
