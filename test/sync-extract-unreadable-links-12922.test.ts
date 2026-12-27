/**
 * Regression tests for #12922: an unreadable directory (EACCES / EIO) must
 * NEVER cause incremental `gbrain sync` or `gbrain extract --source fs` to
 * silently drop saved links into that folder or stamp affected pages fresh.
 *
 * Covers (synthetic fixtures only, non-root POSIX UID):
 *   1. Incremental `gbrain sync` under chmod 000: preserves saved links, does
 *      not stamp links_extracted_at, holds last_commit, surfaces partial
 *      (unreadable_paths -> isFailedPartial=true -> CLI exit 1), and recovers
 *      automatically on the next ordinary `gbrain sync` once chmod 755 returns.
 *   2. Incremental `gbrain sync` under chmod 111 (execute-only) and chmod 444
 *      (read-only, non-executable) directories.
 *   3. `gbrain extract --source fs` (mode=links, mode=all, incremental slugs)
 *      under chmod 000: refuses before any link write, preserves saved links,
 *      does not stamp extracted, and recovers cleanly once chmod 755 returns
 *      (both via `extract --source fs` and `extract --stale`).
 *   4. Real CLI exit codes: non-zero exit on unreadable folder for both
 *      `gbrain sync` and `gbrain extract --source fs`, exit 0 after restore.
 *   5. Genuine deletion control under readable parents: deleting a file or its
 *      directory cleanly prunes obsolete links.
 *   6. Pruned unreadable directories (node_modules, .hidden, *.raw) do not
 *      falsely block extraction; unreadable root dir fails closed.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { isFailedPartial, printSyncResult } from '../src/commands/sync/report.ts';
import { syncOutcome } from '../src/core/persistence/sync-drain.ts';
import { extractStaleFromDB, runExtract, runExtractCore, walkMarkdownFiles } from '../src/commands/extract.ts';
import { indexMarkdownTree } from '../src/commands/extract-tree.ts';
import { buildExtractTreeFilter } from '../src/commands/sync/finalize.ts';
import { extractTakesFromFs } from '../src/core/cycle/extract-takes.ts';
import { withEnv } from './helpers/with-env.ts';

const isNonRootPosix = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0;
const testChmod = isNonRootPosix ? test : test.skip;
const CLI_PATH = resolve(import.meta.dir, '../src/cli.ts');

let engine: PGLiteEngine;
let homeDir: string;
let sourceSeq = 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

async function createLinkedFixture() {
  const sourceId = `acme-links-12922-${++sourceSeq}`;
  const repoPath = mkdtempSync(join(homeDir, 'repo-'));
  git(repoPath, 'init', '-q');
  for (const dir of ['people', 'companies']) mkdirSync(join(repoPath, dir), { recursive: true });

  const alicePath = join(repoPath, 'people', 'alice-example.md');
  writeFileSync(
    alicePath,
    '---\ntitle: Alice Example\ntype: person\n---\n\nAlice collaborates with [[people/bob-example]] and [[companies/acme-example]].\n',
  );
  writeFileSync(join(repoPath, 'people', 'bob-example.md'), '---\ntitle: Bob Example\ntype: person\n---\n\nBob.\n');
  writeFileSync(join(repoPath, 'people', 'charlie-example.md'), '---\ntitle: Charlie Example\ntype: person\n---\n\nCharlie.\n');
  writeFileSync(join(repoPath, 'companies', 'acme-example.md'), '---\ntitle: Acme Example\ntype: company\n---\n\nAcme.\n');
  commitAll(repoPath, 'initial synthetic graph');

  await engine.executeRaw(`INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`, [sourceId, repoPath]);

  const sync = (extra: Record<string, unknown> = {}) =>
    withEnv({ GBRAIN_HOME: homeDir }, () =>
      performSync(engine, {
        repoPath,
        sourceId,
        noPull: true,
        noEmbed: true,
        concurrency: 1,
        ...extra,
      } as never),
    );

  // First sync imports pages; second incremental sync extracts & stamps baseline links.
  await sync();
  appendFileSync(alicePath, 'Baseline note.\n');
  const baselineCommit = commitAll(repoPath, 'baseline edit');
  const baselineRes = await sync();
  expect(baselineRes.status).toBe('synced');

  const aliceLinks = async (): Promise<string[]> =>
    (await engine.getLinks('people/alice-example', { sourceId })).map(l => l.to_slug).sort();

  const isAliceStale = async (): Promise<boolean> => {
    const rows = await engine.executeRaw<{ stale: boolean }>(
      `SELECT (links_extracted_at IS NULL OR links_extracted_at < updated_at) AS stale FROM pages WHERE source_id = $1 AND slug = 'people/alice-example'`,
      [sourceId],
    );
    return rows[0]?.stale === true;
  };

  const lastCommit = async (): Promise<string | null> =>
    (await engine.executeRaw<{ last_commit: string | null }>(
      `SELECT last_commit FROM sources WHERE id = $1`,
      [sourceId],
    ))[0]?.last_commit ?? null;

  expect(await aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
  expect(await isAliceStale()).toBe(false);
  expect(await lastCommit()).toBe(baselineCommit);

  return {
    sourceId,
    repoPath,
    alicePath,
    companiesDir: join(repoPath, 'companies'),
    baselineCommit,
    sync,
    aliceLinks,
    isAliceStale,
    lastCommit,
  };
}

beforeAll(async () => {
  homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-12922-pglite-')));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
}, 120_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
  if (homeDir) rmSync(homeDir, { recursive: true, force: true });
}, 60_000);

describe('#12922: unreadable folders preserve links in incremental sync and extract --source fs', () => {
  testChmod('incremental sync preserves links on chmod 000, surfaces partial failure, leaves page stale, and recovers automatically on next ordinary sync', async () => {
    const f = await createLinkedFixture();
    appendFileSync(f.alicePath, 'Now also working with [[people/charlie-example]].\n');
    const editCommit = commitAll(f.repoPath, 'add link to charlie');

    const stderrLines: string[] = [];
    const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map(String).join(' '));
    });

    chmodSync(f.companiesDir, 0o000);
    let failedRes: Awaited<ReturnType<typeof performSync>>;
    try {
      failedRes = await f.sync();
    } finally {
      chmodSync(f.companiesDir, 0o755);
      errSpy.mockRestore();
    }

    // Invariant 1 & 2: existing links preserved, failure surfaced loudly, page stays stale, anchor held.
    expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    expect(failedRes.status).toBe('partial');
    expect(failedRes.reason).toBe('unreadable_paths');
    expect(isFailedPartial(failedRes)).toBe(true);
    expect(syncOutcome(failedRes)).toBe('blocked');
    expect(failedRes.extract_error ?? '').toContain('companies');
    expect(failedRes.extract_error ?? '').toContain('EACCES');
    expect(stderrLines.join('\n')).toContain('EACCES');
    expect(stderrLines.join('\n')).toContain('companies');
    expect(await f.isAliceStale()).toBe(true);
    expect(await f.lastCommit()).toBe(f.baselineCommit);

    // Human output must reflect the held anchor cleanly.
    const rendered: string[] = [];
    printSyncResult(failedRes, { write: (s: string) => { rendered.push(s); return true; } } as unknown as NodeJS.WriteStream);
    expect(rendered.join('')).toContain('Sync INCOMPLETE');

    // Invariant 3: automatic recovery on the next ordinary sync once chmod 755 is restored.
    const recovered = await f.sync();
    expect(recovered.status).toBe('synced');
    expect(recovered.extract_error).toBeUndefined();
    expect(await f.lastCommit()).toBe(editCommit);
    expect(await f.aliceLinks()).toEqual([
      'companies/acme-example',
      'people/bob-example',
      'people/charlie-example',
    ]);
    expect(await f.isAliceStale()).toBe(false);
  }, 60_000);

  testChmod('incremental sync fails closed on both chmod 111 (execute-only) and chmod 444 (read-only non-executable) folders', async () => {
    for (const mode of [0o111, 0o444] as const) {
      const f = await createLinkedFixture();
      appendFileSync(f.alicePath, `Mode ${mode.toString(8)} edit.\n`);
      const editCommit = commitAll(f.repoPath, `edit under mode ${mode.toString(8)}`);

      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      chmodSync(f.companiesDir, mode);
      let res: Awaited<ReturnType<typeof performSync>>;
      try {
        res = await f.sync();
      } finally {
        chmodSync(f.companiesDir, 0o755);
        errSpy.mockRestore();
      }

      expect(res.status).toBe('partial');
      expect(res.reason).toBe('unreadable_paths');
      expect(isFailedPartial(res)).toBe(true);
      expect(res.extract_error ?? '').toContain('EACCES');
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
      expect(await f.isAliceStale()).toBe(true);
      expect(await f.lastCommit()).toBe(f.baselineCommit);

      const recovered = await f.sync();
      expect(recovered.status).toBe('synced');
      expect(await f.lastCommit()).toBe(editCommit);
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
      expect(await f.isAliceStale()).toBe(false);
    }
  }, 60_000);

  testChmod('extract --source fs (links, all, and incremental slugs) preserves links on chmod 000, does not stamp, and recovers after restore', async () => {
    const f = await createLinkedFixture();
    // Clear extraction watermark so we can verify extraction does not advance links_extracted_at on failure.
    await engine.executeRaw(
      `UPDATE pages SET links_extracted_at = NULL WHERE source_id = $1 AND slug = 'people/alice-example'`,
      [f.sourceId],
    );
    expect(await f.isAliceStale()).toBe(true);

    chmodSync(f.companiesDir, 0o000);
    try {
      for (const opts of [
        { dir: f.repoPath, mode: 'links' as const, sourceId: f.sourceId, quiet: true },
        { dir: f.repoPath, mode: 'all' as const, sourceId: f.sourceId, quiet: true },
        { dir: f.repoPath, mode: 'all' as const, slugs: ['people/alice-example'], sourceId: f.sourceId, quiet: true },
      ]) {
        let caught: Error | null = null;
        try {
          await runExtractCore(engine, opts);
        } catch (err) {
          caught = err as Error;
        }
        expect(caught).not.toBeNull();
        expect(caught!.name).toBe('UnreadableMarkdownTreeError');
        expect(caught!.message).toContain('companies');
        expect(caught!.message).toContain('EACCES');
        expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
        expect(await f.isAliceStale()).toBe(true);
      }
    } finally {
      chmodSync(f.companiesDir, 0o755);
    }

    // Recovery via extract --source fs
    const okRes = await runExtractCore(engine, { dir: f.repoPath, mode: 'all', sourceId: f.sourceId, quiet: true });
    expect(okRes.pages_processed).toBe(4);
    expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    expect(await f.isAliceStale()).toBe(false);

    // Also verify extract --stale recovers a page left stale by a failed chmod 000 sync.
    appendFileSync(f.alicePath, 'Added [[people/charlie-example]] for stale sweep.\n');
    commitAll(f.repoPath, 'add charlie for stale sweep');
    const errSpy = spyOn(console, 'error').mockImplementation(() => {});
    chmodSync(f.companiesDir, 0o000);
    try {
      const part = await f.sync();
      expect(part.status).toBe('partial');
      expect(part.reason).toBe('unreadable_paths');
    } finally {
      chmodSync(f.companiesDir, 0o755);
      errSpy.mockRestore();
    }
    expect(await f.isAliceStale()).toBe(true);

    const staleRes = await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, catchUp: false, sourceIdFilter: f.sourceId, quiet: true });
    expect(staleRes.pagesProcessed).toBeGreaterThanOrEqual(1);
    expect(await f.aliceLinks()).toEqual([
      'companies/acme-example',
      'people/bob-example',
      'people/charlie-example',
    ]);
    expect(await f.isAliceStale()).toBe(false);
  }, 60_000);

  testChmod('genuine deletions under readable parents still prune obsolete links cleanly', async () => {
    const f = await createLinkedFixture();

    // Case 1: delete a single file inside a readable folder.
    unlinkSync(join(f.companiesDir, 'acme-example.md'));
    appendFileSync(f.alicePath, 'After acme removal.\n');
    commitAll(f.repoPath, 'delete acme-example');

    const syncRes = await f.sync();
    expect(syncRes.status).toBe('synced');
    expect(syncRes.extract_error).toBeUndefined();
    expect(await f.aliceLinks()).toEqual(['people/bob-example']);
    expect(await f.isAliceStale()).toBe(false);

    // Case 2: delete an entire folder under a readable parent + run extract --source fs.
    const f2 = await createLinkedFixture();
    rmSync(f2.companiesDir, { recursive: true, force: true });
    commitAll(f2.repoPath, 'remove companies folder');

    const extractRes = await runExtractCore(engine, { dir: f2.repoPath, mode: 'all', sourceId: f2.sourceId, quiet: true });
    expect(extractRes.pages_processed).toBe(3);
    expect(await f2.aliceLinks()).toEqual(['people/bob-example']);
    expect(await f2.isAliceStale()).toBe(false);
  }, 60_000);

  testChmod('pruned unreadable directories do not block walk, while unreadable root fails closed', async () => {
    const treeRoot = mkdtempSync(join(homeDir, 'walk-pruned-'));
    mkdirSync(join(treeRoot, 'people'), { recursive: true });
    mkdirSync(join(treeRoot, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(join(treeRoot, '.hidden'), { recursive: true });
    mkdirSync(join(treeRoot, 'notes.raw'), { recursive: true });
    writeFileSync(join(treeRoot, 'people', 'alice-example.md'), '---\ntitle: Alice\ntype: person\n---\nAlice.\n');
    writeFileSync(join(treeRoot, 'node_modules', 'pkg', 'readme.md'), 'Ignored.\n');
    writeFileSync(join(treeRoot, '.hidden', 'secret.md'), 'Ignored.\n');
    writeFileSync(join(treeRoot, 'notes.raw', 'raw.md'), 'Ignored.\n');

    chmodSync(join(treeRoot, 'node_modules'), 0o000);
    chmodSync(join(treeRoot, '.hidden'), 0o000);
    chmodSync(join(treeRoot, 'notes.raw'), 0o000);
    try {
      const files = walkMarkdownFiles(treeRoot);
      expect(files.map(f => f.relPath)).toEqual(['people/alice-example.md']);
      const tree = await indexMarkdownTree(treeRoot);
      expect([...tree.slugToPath.keys()]).toEqual(['people/alice-example']);
    } finally {
      chmodSync(join(treeRoot, 'node_modules'), 0o755);
      chmodSync(join(treeRoot, '.hidden'), 0o755);
      chmodSync(join(treeRoot, 'notes.raw'), 0o755);
    }

    // Retired atom archive directories (atoms/_culled, atoms/_merged, atoms/_review)
    // are skipped by import/sync and must not falsely abort walkMarkdownFiles.
    mkdirSync(join(treeRoot, 'atoms', '_culled'), { recursive: true });
    writeFileSync(join(treeRoot, 'atoms', '_culled', 'old.md'), 'Retired atom.\n');
    chmodSync(join(treeRoot, 'atoms', '_culled'), 0o000);
    try {
      const files = walkMarkdownFiles(treeRoot);
      expect(files.map(f => f.relPath)).toEqual(['people/alice-example.md']);
    } finally {
      chmodSync(join(treeRoot, 'atoms', '_culled'), 0o755);
    }

    // Unreadable root directory fails closed with UnreadableMarkdownTreeError.
    chmodSync(treeRoot, 0o000);
    try {
      expect(() => walkMarkdownFiles(treeRoot)).toThrow(/EACCES/);
    } finally {
      chmodSync(treeRoot, 0o755);
    }
  }, 30_000);

  testChmod('excluded unreadable dirs and out-of-scope siblings do not wedge incremental sync, while partial-subtree globs stay fail-closed', async () => {
    // Case A: excluded unreadable dir (chmod 000 and chmod 444) under exclude: ['ignored-dir/**']
    const f = await createLinkedFixture();
    const ignoredDir = join(f.repoPath, 'ignored-dir');
    mkdirSync(ignoredDir, { recursive: true });
    writeFileSync(join(ignoredDir, 'secret.md'), '---\ntitle: Secret\ntype: note\n---\nIgnored.\n');
    appendFileSync(f.alicePath, 'Edit with ignored-dir locked.\n');
    commitAll(f.repoPath, 'edit with ignored-dir');

    chmodSync(ignoredDir, 0o000);
    try {
      const res000 = await performSync(engine, { repoPath: f.repoPath,
        sourceId: f.sourceId,
        noPull: true,
        noEmbed: true,
        exclude: ['ignored-dir/**'],
      });
      expect(res000.status).toBe('synced');
      expect(res000.extract_error).toBeUndefined();
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    } finally {
      chmodSync(ignoredDir, 0o755);
    }

    appendFileSync(f.alicePath, 'Edit with ignored-dir chmod 444.\n');
    commitAll(f.repoPath, 'edit with ignored-dir 444');
    chmodSync(ignoredDir, 0o444);
    try {
      const res444 = await performSync(engine, { repoPath: f.repoPath,
        sourceId: f.sourceId,
        noPull: true,
        noEmbed: true,
        exclude: ['ignored-dir/**'],
      });
      expect(res444.status).toBe('synced');
      expect(res444.extract_error).toBeUndefined();
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    } finally {
      chmodSync(ignoredDir, 0o755);
    }

    // Partial-subtree glob ('companies/*') does not exclude nested descendants, so chmod 000
    // on companies/ must still fail closed.
    appendFileSync(f.alicePath, 'Edit under partial-glob lock.\n');
    commitAll(f.repoPath, 'edit under partial-glob lock');
    chmodSync(f.companiesDir, 0o000);
    try {
      const partialRes = await performSync(engine, { repoPath: f.repoPath,
        sourceId: f.sourceId,
        noPull: true,
        noEmbed: true,
        exclude: ['companies/*'],
      });
      expect(partialRes.status).toBe('partial');
      expect(isFailedPartial(partialRes)).toBe(true);
      expect(partialRes.extract_error ?? '').toContain('EACCES');
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    } finally {
      chmodSync(f.companiesDir, 0o755);
    }

    // Case B: subpath-scoped source (<gitRoot>/docs) with unreadable sibling (<gitRoot>/other-app).
    const monorepo = mkdtempSync(join(homeDir, 'monorepo-12922-'));
    const docsDir = join(monorepo, 'docs');
    const otherAppDir = join(monorepo, 'other-app');
    mkdirSync(join(docsDir, 'people'), { recursive: true });
    mkdirSync(join(docsDir, 'companies'), { recursive: true });
    mkdirSync(otherAppDir, { recursive: true });
    git(monorepo, 'init', '-q');
    const subAlice = join(docsDir, 'people', 'alice-example.md');
    writeFileSync(subAlice, '---\ntitle: Alice\ntype: person\n---\nLinks [[companies/acme-example]].\n');
    writeFileSync(join(docsDir, 'companies', 'acme-example.md'), '---\ntitle: Acme\ntype: company\n---\nAcme.\n');
    writeFileSync(join(otherAppDir, 'readme.md'), '# Other app\n');
    commitAll(monorepo, 'init monorepo');

    const subSource = 'subpath-source';
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [subSource, docsDir]);
    const subInit = await performSync(engine, { repoPath: docsDir, sourceId: subSource, noPull: true, noEmbed: true });
    expect(subInit.status).toBe('first_sync');
    appendFileSync(subAlice, 'Seed subpath extract.\n');
    commitAll(monorepo, 'seed subpath');
    const subSeed = await performSync(engine, { repoPath: docsDir, sourceId: subSource, noPull: true, noEmbed: true });
    expect(subSeed.status).toBe('synced');

    // Out-of-scope unreadable sibling does NOT block in-scope incremental sync.
    appendFileSync(subAlice, 'Edit while out-of-scope sibling locked.\n');
    commitAll(monorepo, 'edit with sibling locked');
    chmodSync(otherAppDir, 0o000);
    try {
      const subOk = await performSync(engine, { repoPath: docsDir, sourceId: subSource, noPull: true, noEmbed: true });
      expect(subOk.status).toBe('synced');
      expect(subOk.extract_error).toBeUndefined();
    } finally {
      chmodSync(otherAppDir, 0o755);
    }

    // In-scope unreadable directory DOES fail closed.
    appendFileSync(subAlice, 'Edit while in-scope companies locked.\n');
    commitAll(monorepo, 'edit with in-scope locked');
    chmodSync(join(docsDir, 'companies'), 0o000);
    try {
      const subFail = await performSync(engine, { repoPath: docsDir, sourceId: subSource, noPull: true, noEmbed: true });
      expect(subFail.status).toBe('partial');
      expect(isFailedPartial(subFail)).toBe(true);
      expect(subFail.extract_error ?? '').toContain('EACCES');
    } finally {
      chmodSync(join(docsDir, 'companies'), 0o755);
    }
  }, 60_000);

  testChmod('unreadable nested typed metafile (companies/index.md) fails closed in walk, extract --source fs, and incremental sync', async () => {
    const f = await createLinkedFixture();
    const indexPath = join(f.companiesDir, 'index.md');
    writeFileSync(indexPath, '---\ntitle: Companies Index\ntype: directory\n---\nAll companies.\n');
    writeFileSync(
      f.alicePath,
      '---\ntitle: Alice Example\ntype: person\n---\n\nLinks: [[people/bob-example]], [[companies/acme-example]], and [[companies/index]].\n',
    );
    commitAll(f.repoPath, 'add typed companies/index.md');

    const seed = await performSync(engine, { repoPath: f.repoPath, sourceId: f.sourceId, noPull: true, noEmbed: true });
    expect(seed.status).toBe('synced');
    expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'companies/index', 'people/bob-example']);

    appendFileSync(f.alicePath, 'Edit while companies/index.md is chmod 000.\n');
    commitAll(f.repoPath, 'edit while metafile locked');

    chmodSync(indexPath, 0o000);
    try {
      expect(() => walkMarkdownFiles(f.repoPath)).toThrow(/EACCES/);

      await expect(
        runExtractCore(engine, { dir: f.repoPath, mode: 'all', sourceId: f.sourceId, quiet: true }),
      ).rejects.toThrow(/EACCES/);
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'companies/index', 'people/bob-example']);

      const syncFail = await performSync(engine, { repoPath: f.repoPath, sourceId: f.sourceId, noPull: true, noEmbed: true });
      expect(syncFail.status).toBe('partial');
      expect(isFailedPartial(syncFail)).toBe(true);
      expect(syncFail.extract_error ?? '').toContain('EACCES');
      expect(syncFail.extract_error ?? '').toContain('companies/index.md');
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'companies/index', 'people/bob-example']);
    } finally {
      chmodSync(indexPath, 0o644);
    }

    // Recovery after restoring read permission on companies/index.md.
    const recover = await performSync(engine, { repoPath: f.repoPath, sourceId: f.sourceId, noPull: true, noEmbed: true });
    expect(recover.status).toBe('synced');
    expect(recover.extract_error).toBeUndefined();
    expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'companies/index', 'people/bob-example']);
    expect(await f.isAliceStale()).toBe(false);
  }, 60_000);

  testChmod('chmod 0444 partial-subtree exclude over nested subdir and multi-segment subpath ancestor both fail closed', async () => {
    // Case 1: companies/ chmod 0444 with nested companies/sub/acme-example.md under exclude: ['companies/*']
    const f = await createLinkedFixture();
    mkdirSync(join(f.companiesDir, 'sub'), { recursive: true });
    writeFileSync(join(f.companiesDir, 'sub', 'nested-example.md'), '---\ntitle: Nested Example\ntype: company\n---\nNested.\n');
    writeFileSync(
      f.alicePath,
      '---\ntitle: Alice Example\ntype: person\n---\n\nLinks: [[people/bob-example]] and [[companies/sub/nested-example]].\n',
    );
    commitAll(f.repoPath, 'add nested company under companies/sub');
    const seeded = await performSync(engine, { repoPath: f.repoPath, sourceId: f.sourceId, noPull: true, noEmbed: true, exclude: ['companies/*'] });
    expect(seeded.status).toBe('synced');
    expect(await f.aliceLinks()).toEqual(['companies/sub/nested-example', 'people/bob-example']);

    appendFileSync(f.alicePath, 'Edit while companies/ is chmod 0444.\n');
    commitAll(f.repoPath, 'edit under chmod 444 partial glob');
    chmodSync(f.companiesDir, 0o444);
    try {
      const res444 = await performSync(engine, { repoPath: f.repoPath, sourceId: f.sourceId, noPull: true, noEmbed: true, exclude: ['companies/*'] });
      expect(res444.status).toBe('partial');
      expect(res444.reason).toBe('unreadable_paths');
      expect(isFailedPartial(res444)).toBe(true);
      expect(res444.extract_error ?? '').toContain('EACCES');
      expect(await f.aliceLinks()).toEqual(['companies/sub/nested-example', 'people/bob-example']);
      expect(await f.isAliceStale()).toBe(true);
    } finally {
      chmodSync(f.companiesDir, 0o755);
    }

    // Case 2: multi-segment subpath scope (apps/docs) with chmod 0444 on ancestor apps/ fails closed
    const mono = mkdtempSync(join(homeDir, 'monorepo-ancestor-'));
    const appsDir = join(mono, 'apps');
    const docsDir = join(appsDir, 'docs');
    mkdirSync(join(docsDir, 'people'), { recursive: true });
    mkdirSync(join(docsDir, 'companies'), { recursive: true });
    git(mono, 'init', '-q');
    const subAlice = join(docsDir, 'people', 'alice-example.md');
    writeFileSync(subAlice, '---\ntitle: Alice\ntype: person\n---\nLinks [[companies/acme-example]].\n');
    writeFileSync(join(docsDir, 'companies', 'acme-example.md'), '---\ntitle: Acme\ntype: company\n---\nAcme.\n');
    writeFileSync(join(docsDir, 'README.md'), '# Docs Root README\n');
    commitAll(mono, 'init multi-segment subpath repo');

    const multiSource = 'multi-subpath-source';
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [multiSource, docsDir]);
    expect((await performSync(engine, { repoPath: docsDir, sourceId: multiSource, noPull: true, noEmbed: true })).status).toBe('first_sync');
    appendFileSync(subAlice, 'Seed extract.\n');
    commitAll(mono, 'seed multi-subpath');
    expect((await performSync(engine, { repoPath: docsDir, sourceId: multiSource, noPull: true, noEmbed: true })).status).toBe('synced');

    // Unreadable source-root scaffolding (docs/README.md) must NOT wedge subpath-scoped sync
    appendFileSync(subAlice, 'Edit while source-root README locked.\n');
    commitAll(mono, 'edit while root readme locked');
    chmodSync(join(docsDir, 'README.md'), 0o000);
    try {
      const readmeOk = await performSync(engine, { repoPath: docsDir, sourceId: multiSource, noPull: true, noEmbed: true });
      expect(readmeOk.status).toBe('synced');
      expect(readmeOk.extract_error).toBeUndefined();
    } finally {
      chmodSync(join(docsDir, 'README.md'), 0o644);
    }

    // Locking ancestor apps/ with chmod 0444 makes lstatSync('apps/docs') fail EACCES (isDir: undefined) -> must fail closed
    // both in performSync and directly in buildExtractTreeFilter (multi-segment scope ancestor + company manifest prefix).
    chmodSync(appsDir, 0o444);
    try {
      const scopeFilter = buildExtractTreeFilter({
        company: undefined,
        syncScopeRelPath: 'apps/docs',
        inScope: (p) => p === 'apps/docs' || p.startsWith('apps/docs/'),
        scopeRel: (p) => (p.startsWith('apps/docs/') ? p.slice('apps/docs/'.length) : p),
        excluded: () => false,
        syncOpts: { strategy: 'markdown', includeHidden: [] } as never,
      });
      await expect(indexMarkdownTree(mono, 'typed', scopeFilter)).rejects.toThrow(/EACCES/);

      const companyFilter = buildExtractTreeFilter({
        company: {
          plan: {
            manifest: [{ path: 'apps/docs/companies/acme-example.md', disposition: 'included' }],
          },
        } as never,
        syncScopeRelPath: '',
        inScope: () => true,
        scopeRel: (p) => p,
        excluded: (p) => p !== 'apps/docs/companies/acme-example.md',
        syncOpts: { strategy: 'markdown', includeHidden: [] } as never,
      });
      await expect(indexMarkdownTree(mono, 'typed', companyFilter)).rejects.toThrow(/EACCES/);

      await expect(
        performSync(engine, { repoPath: docsDir, sourceId: multiSource, noPull: true, noEmbed: true }),
      ).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(appsDir, 0o755);
    }
  }, 60_000);

  testChmod('persisted sync.exclude honors excluded unreadable dirs in runExtractCore and extractTakesFromFs while keeping partial globs fail-closed', async () => {
    const f = await createLinkedFixture();
    const privateDir = join(f.repoPath, 'private');
    mkdirSync(privateDir, { recursive: true });
    writeFileSync(join(privateDir, 'secret.md'), '---\ntitle: Secret\ntype: note\n---\nPrivate.\n');
    mkdirSync(join(f.companiesDir, 'sub'), { recursive: true });
    writeFileSync(join(f.companiesDir, 'sub', 'nested-example.md'), '---\ntitle: Nested\ntype: company\n---\nNested.\n');
    commitAll(f.repoPath, 'add private and companies/sub');

    const prevExclude = await engine.getConfig('sync.exclude');
    await engine.setConfig('sync.exclude', 'private/**');
    chmodSync(privateDir, 0o000);
    try {
      const fullExt = await runExtractCore(engine, { dir: f.repoPath, mode: 'all', sourceId: f.sourceId, quiet: true });
      expect(fullExt.pages_processed).toBeGreaterThanOrEqual(4);
      const slugExt = await runExtractCore(engine, { dir: f.repoPath, mode: 'all', sourceId: f.sourceId, slugs: ['people/alice-example'], quiet: true });
      expect(slugExt.pages_processed).toBe(1);
      const takesExt = await extractTakesFromFs(engine, { repoPath: f.repoPath, sourceId: f.sourceId });
      expect(takesExt.pagesScanned).toBeGreaterThanOrEqual(4);
    } finally {
      chmodSync(privateDir, 0o755);
      await engine.setConfig('sync.exclude', prevExclude ?? '');
    }

    // Partial-subtree persisted sync.exclude ('companies/*') must still fail closed on chmod 0444 companies/
    await engine.setConfig('sync.exclude', 'companies/*');
    chmodSync(f.companiesDir, 0o444);
    try {
      await expect(
        runExtractCore(engine, { dir: f.repoPath, mode: 'all', sourceId: f.sourceId, quiet: true }),
      ).rejects.toThrow(/EACCES/);
      await expect(
        extractTakesFromFs(engine, { repoPath: f.repoPath, sourceId: f.sourceId }),
      ).rejects.toThrow(/EACCES/);
    } finally {
      chmodSync(f.companiesDir, 0o755);
      await engine.setConfig('sync.exclude', prevExclude ?? '');
    }
  }, 60_000);

  testChmod('scoped source with includeHidden preserves links to opted-in retired atom targets and fails closed if locked', async () => {
    const mono = mkdtempSync(join(homeDir, 'scoped-atoms-'));
    const notesDir = join(mono, 'notes');
    mkdirSync(join(notesDir, 'people'), { recursive: true });
    mkdirSync(join(notesDir, 'atoms', '_review'), { recursive: true });
    git(mono, 'init', '-q');
    const alicePath = join(notesDir, 'people', 'alice-example.md');
    writeFileSync(alicePath, '---\ntitle: Alice\ntype: person\n---\nReviewing [[notes/atoms/_review/draft]].\n');
    writeFileSync(join(notesDir, 'atoms', '_review', 'draft.md'), '---\ntitle: Draft Atom\ntype: note\n---\nDraft.\n');
    commitAll(mono, 'init scoped opted-in atom');

    const srcId = 'scoped-opted-in-atoms';
    await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [srcId, notesDir]);
    const opts = { repoPath: mono, srcSubpath: 'notes', sourceId: srcId, noPull: true, noEmbed: true, includeHidden: ['atoms/_review/**'] };
    expect((await performSync(engine, opts)).status).toBe('first_sync');
    appendFileSync(alicePath, 'Seed link extraction.\n');
    commitAll(mono, 'seed opted-in link');
    const seeded = await performSync(engine, opts);
    expect(seeded.status).toBe('synced');
    const linksAfterSeed = (await engine.getLinks('notes/people/alice-example', { sourceId: srcId })).map(l => l.to_slug).sort();
    expect(linksAfterSeed).toEqual(['notes/atoms/_review/draft']);

    // Editing Alice while opted-in notes/atoms/_review/draft.md is readable MUST preserve the link.
    appendFileSync(alicePath, 'Second edit keeping link.\n');
    commitAll(mono, 'edit alice with opted-in atom readable');
    const edited = await performSync(engine, opts);
    expect(edited.status).toBe('synced');
    const linksAfterEdit = (await engine.getLinks('notes/people/alice-example', { sourceId: srcId })).map(l => l.to_slug).sort();
    expect(linksAfterEdit).toEqual(['notes/atoms/_review/draft']);

    // Locking opted-in notes/atoms/_review with chmod 000 MUST fail closed and preserve the link.
    appendFileSync(alicePath, 'Third edit while opted-in atom dir locked.\n');
    commitAll(mono, 'edit alice with opted-in atom locked');
    chmodSync(join(notesDir, 'atoms', '_review'), 0o000);
    try {
      const locked = await performSync(engine, opts);
      expect(locked.status).toBe('partial');
      expect(isFailedPartial(locked)).toBe(true);
      expect(locked.extract_error ?? '').toContain('EACCES');
      const linksWhileLocked = (await engine.getLinks('notes/people/alice-example', { sourceId: srcId })).map(l => l.to_slug).sort();
      expect(linksWhileLocked).toEqual(['notes/atoms/_review/draft']);
    } finally {
      chmodSync(join(notesDir, 'atoms', '_review'), 0o755);
    }
  }, 60_000);

  test('pre-fix damaged synthetic brain (wiped link with fresh links_extracted_at) is skipped by extract --stale and recovered by extract links --source db and --source fs on classic and managed brains', async () => {
    const damageSource = async (f: Awaited<ReturnType<typeof createLinkedFixture>>) => {
      expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
      await engine.executeRaw(
        `DELETE FROM links l USING pages f, pages t WHERE l.from_page_id = f.id AND l.to_page_id = t.id AND f.source_id = $1 AND f.slug = 'people/alice-example' AND t.slug = 'companies/acme-example'`,
        [f.sourceId],
      );
      await engine.executeRaw(
        `UPDATE pages SET links_extracted_at = NOW() + INTERVAL '5 seconds' WHERE source_id = $1`,
        [f.sourceId],
      );
      expect(await f.aliceLinks()).toEqual(['people/bob-example']);
      expect(await f.isAliceStale()).toBe(false);
      // Prove `extract --stale` misses the pre-fix damaged page because links_extracted_at >= updated_at.
      const staleRun = await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, sourceIdFilter: f.sourceId, catchUp: false });
      expect(staleRun.pagesProcessed).toBe(0);
      expect(await f.aliceLinks()).toEqual(['people/bob-example']);
    };

    // Case A (classic): `gbrain extract links --source db --source-id <id>` restores 100% of lost links.
    const fDb = await createLinkedFixture();
    await damageSource(fDb);
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runExtract(engine, ['links', '--source', 'db', '--source-id', fDb.sourceId, '--json'], { remote: false });
    } finally {
      logSpy.mockRestore();
    }
    expect(await fDb.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);

    // Case B (classic): `gbrain extract links --source fs --dir <repo>` restores 100% of lost links.
    const fFs = await createLinkedFixture();
    await damageSource(fFs);
    const fsRecovered = await runExtractCore(engine, { dir: fFs.repoPath, mode: 'links', sourceId: fFs.sourceId, quiet: true });
    expect(fsRecovered.pages_processed).toBe(4);
    expect(await fFs.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);

    // Case C (managed persistence_brain.enabled = true): BOTH `extract links --source db` and
    // `extract links --source fs` recover fresh-stamped pre-fix damage cleanly (unlike `extract all --source fs`).
    const fManagedDb = await createLinkedFixture();
    const fManagedFs = await createLinkedFixture();
    await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
    try {
      await damageSource(fManagedDb);
      const logSpy2 = spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runExtract(engine, ['links', '--source', 'db', '--source-id', fManagedDb.sourceId, '--json'], { remote: false });
      } finally {
        logSpy2.mockRestore();
      }
      expect(await fManagedDb.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);

      await damageSource(fManagedFs);
      const managedFsRes = await runExtractCore(engine, { dir: fManagedFs.repoPath, mode: 'links', sourceId: fManagedFs.sourceId, quiet: true });
      expect(managedFsRes.pages_processed).toBe(4);
      expect(await fManagedFs.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
    }
  }, 60_000);

  testChmod('CLI gbrain sync and gbrain extract --source fs exit non-zero on chmod 000 and exit 0 on recovery', async () => {
    const cliRoot = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-12922-cli-')));
    const gbrainHome = cliRoot;
    const repo = join(cliRoot, 'repo');
    mkdirSync(join(repo, 'people'), { recursive: true });
    mkdirSync(join(repo, 'companies'), { recursive: true });
    git(repo, 'init', '-q');
    const alice = join(repo, 'people', 'alice-example.md');
    writeFileSync(alice, '---\ntitle: Alice Example\ntype: person\n---\n\nLinks: [[people/bob-example]] and [[companies/acme-example]].\n');
    writeFileSync(join(repo, 'people', 'bob-example.md'), '---\ntitle: Bob Example\ntype: person\n---\n\nBob.\n');
    writeFileSync(join(repo, 'companies', 'acme-example.md'), '---\ntitle: Acme Example\ntype: company\n---\n\nAcme.\n');
    commitAll(repo, 'init');

    const cliEnv = {
      ...process.env,
      HOME: cliRoot,
      GBRAIN_HOME: gbrainHome,
      GBRAIN_NO_UPDATE_CHECK: '1',
      GBRAIN_SYNC_NO_EXTRACT_NUDGE: '1',
    };
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, [CLI_PATH, ...args], {
        cwd: repo,
        env: cliEnv,
        encoding: 'utf8',
        timeout: 90_000,
      });

    try {
      const init = runCli(['init', '--pglite', '--no-embedding']);
      expect(init.status, init.stderr).toBe(0);
      // Configure classic unmanaged PGLite mode in an isolated child process (R3-clean)
      // so CLI exercises the incremental FS-extract sync path.
      const dotDir = join(gbrainHome, '.gbrain');
      const cfg = JSON.parse(readFileSync(join(dotDir, 'config.json'), 'utf8')) as { database_path?: string };
      const dbPath = cfg.database_path ?? join(dotDir, 'pglite');
      const toggle = spawnSync(
        process.execPath,
        [
          '-e',
          `import { PGlite } from '@electric-sql/pglite'; const db = new PGlite(process.argv[1]); await db.exec('UPDATE persistence_brain SET enabled = false WHERE singleton = 1'); await db.close();`,
          dbPath,
        ],
        { cwd: resolve(import.meta.dir, '..'), env: cliEnv, encoding: 'utf8', timeout: 60_000 },
      );
      expect(toggle.status, toggle.stderr).toBe(0);
      const addSrc = runCli(['sources', 'add', 'acme-cli', '--path', repo, '--federated', '--force']);
      expect(addSrc.status, addSrc.stderr).toBe(0);

      const s1 = runCli(['sync', '--source', 'acme-cli', '--no-pull', '--no-embed']);
      expect(s1.status, s1.stderr).toBe(0);
      appendFileSync(alice, 'Seed extract.\n');
      commitAll(repo, 'seed');
      const s2 = runCli(['sync', '--source', 'acme-cli', '--no-pull', '--no-embed']);
      expect(s2.status, s2.stderr).toBe(0);

      appendFileSync(alice, 'Edit under locked folder.\n');
      commitAll(repo, 'edit under lock');

      chmodSync(join(repo, 'companies'), 0o000);
      let syncFail: ReturnType<typeof runCli>;
      let extractAllFail: ReturnType<typeof runCli>;
      let extractLinksFail: ReturnType<typeof runCli>;
      try {
        syncFail = runCli(['sync', '--source', 'acme-cli', '--no-pull', '--no-embed']);
        extractAllFail = runCli(['extract', 'all', '--source', 'fs', '--source-id', 'acme-cli', '--dir', repo]);
        extractLinksFail = runCli(['extract', 'links', '--source', 'fs', '--source-id', 'acme-cli', '--dir', repo]);
      } finally {
        chmodSync(join(repo, 'companies'), 0o755);
      }

      expect(syncFail.status).toBe(1);
      expect(syncFail.stderr + syncFail.stdout).toContain('EACCES');
      expect(syncFail.stderr + syncFail.stdout).toContain('companies');
      expect(extractAllFail.status).toBe(1);
      expect(extractAllFail.stderr + extractAllFail.stdout).toContain('EACCES');
      expect(extractLinksFail.status).toBe(1);
      expect(extractLinksFail.stderr + extractLinksFail.stdout).toContain('EACCES');

      // Recovery via ordinary CLI commands exits 0.
      const syncRecover = runCli(['sync', '--source', 'acme-cli', '--no-pull', '--no-embed']);
      expect(syncRecover.status, syncRecover.stderr).toBe(0);
      const extractRecover = runCli(['extract', 'all', '--source', 'fs', '--source-id', 'acme-cli', '--dir', repo]);
      expect(extractRecover.status, extractRecover.stderr).toBe(0);
    } finally {
      rmSync(cliRoot, { recursive: true, force: true });
    }
  }, 180_000);
});
