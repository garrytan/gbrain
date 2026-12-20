/**
 * #12922 — Real PostgreSQL 16 E2E verification for unreadable folder link
 * preservation across incremental `gbrain sync` and `gbrain extract --source fs`,
 * automatic recovery on permission restore, and genuine deletion controls.
 *
 * Requires DATABASE_URL and non-root POSIX UID (skipped otherwise).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setupDB, teardownDB, hasDatabase } from './helpers.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { performSync } from '../../src/commands/sync.ts';
import { isFailedPartial } from '../../src/commands/sync/report.ts';
import { syncOutcome } from '../../src/core/persistence/sync-drain.ts';
import { extractStaleFromDB, runExtract, runExtractCore } from '../../src/commands/extract.ts';
import { withEnv } from '../helpers/with-env.ts';

const skip = !hasDatabase() || process.platform === 'win32' || (process.getuid?.() ?? 1) === 0;
const describeIfDB = skip ? describe.skip : describe;

let engine: PostgresEngine;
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

async function createPgLinkedFixture() {
  const sourceId = `pg-links-12922-${Date.now()}-${++sourceSeq}`;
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

  await sync();
  appendFileSync(alicePath, 'Baseline note.\n');
  const baselineCommit = commitAll(repoPath, 'baseline edit');
  expect((await sync()).status).toBe('synced');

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

describeIfDB('#12922 (Postgres 16 E2E): unreadable folders preserve links in incremental sync and extract --source fs', () => {
  beforeAll(async () => {
    homeDir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-12922-pg-')));
    engine = (await setupDB()) as PostgresEngine;
    await engine.executeRaw(`UPDATE persistence_brain SET enabled = false WHERE singleton = 1`);
  }, 120_000);

  afterAll(async () => {
    if (homeDir) rmSync(homeDir, { recursive: true, force: true });
    await teardownDB();
  }, 60_000);

  test('incremental sync preserves links on chmod 000, holds anchor, surfaces partial failure, and recovers automatically on next ordinary sync', async () => {
    const f = await createPgLinkedFixture();
    appendFileSync(f.alicePath, 'Now also working with [[people/charlie-example]].\n');
    const editCommit = commitAll(f.repoPath, 'add charlie link');

    const stderrLines: string[] = [];
    const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      stderrLines.push(args.map(String).join(' '));
    });

    chmodSync(f.companiesDir, 0o000);
    let part: Awaited<ReturnType<typeof performSync>>;
    try {
      part = await f.sync();
    } finally {
      chmodSync(f.companiesDir, 0o755);
      errSpy.mockRestore();
    }

    expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    expect(part.status).toBe('partial');
    expect(part.reason).toBe('unreadable_paths');
    expect(isFailedPartial(part)).toBe(true);
    expect(syncOutcome(part)).toBe('blocked');
    expect(part.extract_error ?? '').toContain('EACCES');
    expect(stderrLines.join('\n')).toContain('EACCES');
    expect(await f.isAliceStale()).toBe(true);
    expect(await f.lastCommit()).toBe(f.baselineCommit);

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
  }, 120_000);

  test('extract --source fs (links and all) preserves links on chmod 000, does not stamp, and recovers after chmod 755', async () => {
    const f = await createPgLinkedFixture();
    await engine.executeRaw(
      `UPDATE pages SET links_extracted_at = NULL WHERE source_id = $1 AND slug = 'people/alice-example'`,
      [f.sourceId],
    );
    expect(await f.isAliceStale()).toBe(true);

    chmodSync(f.companiesDir, 0o000);
    try {
      for (const mode of ['links', 'all'] as const) {
        let caught: Error | null = null;
        try {
          await runExtractCore(engine, { dir: f.repoPath, mode, sourceId: f.sourceId, quiet: true });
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

    const extractRecovered = await runExtractCore(engine, { dir: f.repoPath, mode: 'all', sourceId: f.sourceId, quiet: true });
    expect(extractRecovered.pages_processed).toBe(4);
    expect(await f.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);
    expect(await f.isAliceStale()).toBe(false);
  }, 120_000);

  test('genuine deletion under readable parent prunes obsolete links on Postgres 16', async () => {
    const f = await createPgLinkedFixture();
    unlinkSync(join(f.companiesDir, 'acme-example.md'));
    appendFileSync(f.alicePath, 'Acme genuinely removed.\n');
    commitAll(f.repoPath, 'delete acme-example');

    const delRes = await f.sync();
    expect(delRes.status).toBe('synced');
    expect(await f.aliceLinks()).toEqual(['people/bob-example']);
    expect(await f.isAliceStale()).toBe(false);
  }, 120_000);

  test('pre-fix damaged synthetic brain (wiped link with fresh links_extracted_at) is skipped by extract --stale and recovered by extract links --source db and --source fs on classic and managed Postgres 16', async () => {
    const damageSource = async (f: Awaited<ReturnType<typeof createPgLinkedFixture>>) => {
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
      const staleRun = await extractStaleFromDB(engine, { dryRun: false, jsonMode: true, quiet: true, sourceIdFilter: f.sourceId, catchUp: false });
      expect(staleRun.pagesProcessed).toBe(0);
      expect(await f.aliceLinks()).toEqual(['people/bob-example']);
    };

    // Case A (classic PG16): `gbrain extract links --source db --source-id <id>`
    const fDb = await createPgLinkedFixture();
    await damageSource(fDb);
    const logSpy = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runExtract(engine, ['links', '--source', 'db', '--source-id', fDb.sourceId, '--json'], { remote: false });
    } finally {
      logSpy.mockRestore();
    }
    expect(await fDb.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);

    // Case B (classic PG16): `gbrain extract links --source fs --dir <repo>`
    const fFs = await createPgLinkedFixture();
    await damageSource(fFs);
    const fsRecovered = await runExtractCore(engine, { dir: fFs.repoPath, mode: 'links', sourceId: fFs.sourceId, quiet: true });
    expect(fsRecovered.pages_processed).toBe(4);
    expect(await fFs.aliceLinks()).toEqual(['companies/acme-example', 'people/bob-example']);

    // Case C (managed PG16, persistence_brain.enabled = true): BOTH `extract links --source db` and `--source fs` recover cleanly.
    const fManagedDb = await createPgLinkedFixture();
    const fManagedFs = await createPgLinkedFixture();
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
  }, 120_000);
});
