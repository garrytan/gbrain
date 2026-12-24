/**
 * #12321: `sources` and `files` subcommands honor `--dry-run` (and `--preview`)
 * with zero DB writes and zero filesystem mutations on BOTH PGLite and Postgres.
 *
 * 1. Protects: running `sources purge <id> --confirm-destructive --dry-run`,
 *    `sources purge --dry-run`, `sources archive <id> --dry-run`, `sources remove --dry-run <id>`,
 *    `sources detach --dry-run/--preview`, `sources attach <id> --dry-run`,
 *    `sources unharden <id> --dry-run`, `sources pull --path <dir> --dry-run`,
 *    `files clean <dir> --yes --dry-run`, `files clean <dir> --dry-run`,
 *    `files unmirror <dir> --dry-run`, `files restore <dir> --dry-run`,
 *    `files sync <dir> --dry-run`, and `files upload <file> --dry-run` against a
 *    read-only engine (the handle the CLI opens for `--dry-run` / `--preview`) previews
 *    cleanly with exit 0 and leaves DB rows and disk artifacts untouched.
 * 2. Fails when: any subcommand mutates disk or DB, throws ReadOnlyEngineViolationError,
 *    or misparses `--dry-run` as the positional source ID.
 * 3. Uses real PGLite + isolated Postgres (when DATABASE_URL is set) wrapped in
 *    createReadOnlyEngine, real temp files and real git repos.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';
import { runSources } from '../src/commands/sources.ts';
import { runPull } from '../src/commands/sources-harden.ts';
import { runFiles } from '../src/commands/files.ts';
import { hasExplicitDryRunOrPreviewFlag, firstPositionalArg } from '../src/commands/dry-run-args.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { hardenBrainRepo } from '../src/core/brain-repo-durability.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const tmpRoot = mkdtempSync(join(tmpdir(), 'gbrain-dry-run-12321-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
let seq = 0;

function runGit(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeGitRepoWithOrigin(prefix: string): { work: string; bare: string } {
  const bare = join(tmpRoot, prefix + '-bare-' + (++seq) + '.git');
  const work = join(tmpRoot, prefix + '-work-' + seq);
  mkdirSync(bare, { recursive: true });
  mkdirSync(work, { recursive: true });
  runGit(bare, 'init', '--bare', '-q');
  runGit(work, 'init', '-q', '-b', 'main');
  runGit(work, 'config', 'user.name', 'Alice Example');
  runGit(work, 'config', 'user.email', 'alice-example@example.invalid');
  writeFileSync(join(work, 'note.md'), '# Synthetic note\n\nInitial body.\n');
  runGit(work, 'add', '-A');
  runGit(work, 'commit', '-q', '-m', 'init');
  runGit(work, 'remote', 'add', 'origin', bare);
  runGit(work, 'push', '-q', '-u', 'origin', 'main');
  return { work, bare };
}

async function captureCmd(
  fn: () => Promise<void>,
): Promise<{ logs: string[]; errs: string[]; exit: number | null }> {
  const logs: string[] = [];
  const errs: string[] = [];
  const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => {
    logs.push(a.join(' '));
  });
  const errSpy = spyOn(console, 'error').mockImplementation((...a: unknown[]) => {
    errs.push(a.join(' '));
  });
  let exit: number | null = null;
  const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exit = code ?? 0;
    throw new Error('EXIT:' + (code ?? 0));
  }) as never);
  try {
    await fn();
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('EXIT:')) throw err;
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { logs, errs, exit };
}

async function seedSourceWithPage(
  engine: BrainEngine,
  id: string,
  opts: { localPath?: string | null; archived?: boolean; expired?: boolean } = {},
): Promise<void> {
  await engine.executeRaw(
    "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb) ON CONFLICT (id) DO NOTHING",
    [id, opts.localPath ?? null],
  );
  if (opts.archived || opts.expired) {
    const archivedAt = opts.expired ? "now() - interval '96 hours'" : "now() - interval '1 hour'";
    const expiresAt = opts.expired ? "now() - interval '24 hours'" : "now() + interval '71 hours'";
    await engine.executeRaw(
      'UPDATE sources SET archived = true, archived_at = ' + archivedAt + ', archive_expires_at = ' + expiresAt + ' WHERE id = $1',
      [id],
    );
  }
  await engine.executeRaw(
    "INSERT INTO pages (source_id, slug, type, title, compiled_truth) VALUES ($1, $2, 'note', 'Widget log', 'Synthetic note body.')",
    [id, id + '/widget-log'],
  );
}

beforeAll(async () => {
  await withEnv({ GBRAIN_HOME: join(tmpRoot, 'home'), GBRAIN_PGLITE_SNAPSHOT: undefined }, async () => {
    const lite = new PGLiteEngine();
    await lite.connect({});
    await lite.initSchema();
    engines.push(lite);

    if (process.env.DATABASE_URL) {
      const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
      engines.push(pg.engine);
      closePostgres = pg.close;
    }
  });
}, 180_000);

afterAll(async () => {
  await engines[0]?.disconnect();
  await closePostgres?.();
  rmSync(tmpRoot, { recursive: true, force: true });
});

for (const backend of ['pglite', 'postgres'] as const) {
  const engineOf = () => engines.find((e) => e.kind === backend)!;

  describe('[' + backend + '] #12321 dry-run zero-mutation contract for sources and files', () => {
    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'sources purge <id> --confirm-destructive --dry-run and sources purge --dry-run preview cleanly on read-only engine',
      async () => {
        const engine = engineOf();
        const ro = createReadOnlyEngine(engine, 'connect:read_only');
        const idTarget = 'dr-purge-' + backend + '-' + (++seq);
        const idExpired = 'dr-exp-' + backend + '-' + (++seq);
        await seedSourceWithPage(engine, idTarget, { archived: true });
        await seedSourceWithPage(engine, idExpired, { expired: true });

        const r1 = await captureCmd(() => runSources(ro, ['purge', idTarget, '--confirm-destructive', '--dry-run']));
        expect(r1.exit).toBeNull();
        expect(r1.logs.join('\n')).toContain('dry-run');

        const r2 = await captureCmd(() => runSources(ro, ['purge', '--dry-run', idTarget]));
        expect(r2.exit).toBeNull();
        expect(r2.logs.join('\n')).toContain('dry-run');

        const r3 = await captureCmd(() => runSources(ro, ['purge', idTarget, '--dry-run', '--json']));
        expect(r3.exit).toBeNull();
        const parsed = JSON.parse(r3.logs.join('\n'));
        expect(parsed.dry_run).toBe(true);
        expect(parsed.source_id).toBe(idTarget);

        const r4 = await captureCmd(() => runSources(ro, ['purge', '--dry-run']));
        expect(r4.exit).toBeNull();
        expect(r4.errs.join('\n')).not.toContain('Source "--dry-run" not found');
        expect(r4.logs.join('\n')).toContain(idExpired);

        const rows = await engine.executeRaw<{ id: string }>(
          'SELECT id FROM sources WHERE id IN ($1, $2) ORDER BY id',
          [idTarget, idExpired],
        );
        expect(rows.map((r) => r.id).sort()).toEqual([idExpired, idTarget].sort());
        const pages = await engine.executeRaw<{ slug: string }>(
          'SELECT slug FROM pages WHERE source_id IN ($1, $2)',
          [idTarget, idExpired],
        );
        expect(pages.length).toBe(2);
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'sources archive <id> --dry-run previews cleanly on read-only engine (active & already-archived) and preserves already-archived no-op',
      async () => {
        const engine = engineOf();
        const ro = createReadOnlyEngine(engine, 'connect:read_only');
        const idActive = 'dr-arch-' + backend + '-' + (++seq);
        const idAlready = 'dr-arch-done-' + backend + '-' + (++seq);
        await seedSourceWithPage(engine, idActive);
        await seedSourceWithPage(engine, idAlready, { archived: true });

        const r1 = await captureCmd(() => runSources(ro, ['archive', idActive, '--dry-run']));
        expect(r1.exit).toBeNull();
        expect(r1.logs.join('\n')).toContain(idActive);
        expect(r1.logs.join('\n')).toContain('dry-run');

        const r2 = await captureCmd(() => runSources(ro, ['archive', '--dry-run', idActive, '--json']));
        expect(r2.exit).toBeNull();
        const j = JSON.parse(r2.logs.join('\n'));
        expect(j.dry_run).toBe(true);
        expect(j.already_archived).toBe(false);

        const r3 = await captureCmd(() => runSources(ro, ['archive', idAlready, '--dry-run']));
        expect(r3.exit).toBeNull();
        expect(r3.logs.join('\n')).toContain('already archived');

        const [activeRow] = await engine.executeRaw<{ archived: boolean }>(
          'SELECT archived FROM sources WHERE id = $1',
          [idActive],
        );
        expect(activeRow?.archived).toBe(false);
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'sources remove --dry-run <id> and --preview keep source and pages intact on read-only engine',
      async () => {
        const engine = engineOf();
        const ro = createReadOnlyEngine(engine, 'connect:read_only');
        const id = 'dr-rm-' + backend + '-' + (++seq);
        await seedSourceWithPage(engine, id);

        const r1 = await captureCmd(() => runSources(ro, ['remove', '--dry-run', id]));
        expect(r1.exit).toBeNull();
        expect(r1.logs.join('\n')).toContain('dry-run');

        const r2 = await captureCmd(() => runSources(ro, ['remove', id, '--preview']));
        expect(r2.exit).toBeNull();
        expect(r2.logs.join('\n')).toContain('dry-run');

        const rows = await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id = $1', [id]);
        expect(rows.length).toBe(1);
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'sources attach and detach honor --dry-run and --preview without touching .gbrain-source',
      async () => {
        const engine = engineOf();
        const ro = createReadOnlyEngine(engine, 'connect:read_only');
        const workDir = join(tmpRoot, 'cwd-' + backend + '-' + (++seq));
        mkdirSync(workDir, { recursive: true });
        const dotfile = join(workDir, '.gbrain-source');
        writeFileSync(dotfile, 'other-example\n', 'utf8');

        const prev = process.cwd();
        try {
          process.chdir(workDir);
          const rDetachDr = await captureCmd(() => runSources(ro, ['detach', '--dry-run']));
          expect(rDetachDr.exit).toBeNull();
          expect(existsSync(dotfile)).toBe(true);
          expect(readFileSync(dotfile, 'utf8')).toBe('other-example\n');

          const rDetachPrev = await captureCmd(() => runSources(ro, ['detach', '--preview']));
          expect(rDetachPrev.exit).toBeNull();
          expect(existsSync(dotfile)).toBe(true);

          const rAttachDr = await captureCmd(() => runSources(ro, ['attach', 'default', '--dry-run']));
          expect(rAttachDr.exit).toBeNull();
          expect(readFileSync(dotfile, 'utf8')).toBe('other-example\n');

          const rAttachFlagFirst = await captureCmd(() => runSources(ro, ['attach', '--dry-run', 'default']));
          expect(rAttachFlagFirst.exit).toBeNull();
          expect(readFileSync(dotfile, 'utf8')).toBe('other-example\n');
        } finally {
          process.chdir(prev);
        }
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'sources unharden --dry-run and sources pull --dry-run leave hooks and git checkout unchanged',
      async () => {
        const engine = engineOf();
        const ro = createReadOnlyEngine(engine, 'connect:read_only');
        const id = 'dr-harden-' + backend + '-' + (++seq);
        const { work } = makeGitRepoWithOrigin('pull-' + backend);
        await seedSourceWithPage(engine, id, { localPath: work });

        await withEnv({ GBRAIN_HOME: join(tmpRoot, 'home-harden-' + seq) }, async () => {
          await hardenBrainRepo({ repoPath: work, sourceId: id, installCron: false, verify: false });
          const hookPath = join(work, '.git', 'hooks', 'post-commit');
          expect(existsSync(hookPath)).toBe(true);

          const rUnharden = await captureCmd(() => runSources(ro, ['unharden', id, '--dry-run']));
          expect(rUnharden.exit).toBeNull();
          expect(existsSync(hookPath)).toBe(true);

          const headBefore = runGit(work, 'rev-parse', 'HEAD');
          const rPullDb = await captureCmd(() => runSources(ro, ['pull', id, '--dry-run']));
          expect(rPullDb.exit).toBeNull();
          expect(runGit(work, 'rev-parse', 'HEAD')).toBe(headBefore);

          const rPullPath = await captureCmd(() => runPull(null, ['--path', work, '--dry-run']));
          expect(rPullPath.exit).toBeNull();
          expect(runGit(work, 'rev-parse', 'HEAD')).toBe(headBefore);
        });
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'files clean, unmirror, restore, sync, and upload honor --dry-run without deleting or writing files',
      async () => {
        const engine = engineOf();
        const ro = createReadOnlyEngine(engine, 'connect:read_only');
        const base = join(tmpRoot, 'files-' + backend + '-' + (++seq));
        const assets = join(base, 'assets');
        const mirror = join(base, 'mirror');
        mkdirSync(assets, { recursive: true });
        mkdirSync(mirror, { recursive: true });
        const pointer = join(assets, 'whiteboard.png.redirect.yaml');
        const marker = join(mirror, '.supabase');
        const localBin = join(assets, 'diagram.png');
        writeFileSync(pointer, 'target: demo/whiteboard.png\nstorage_path: demo/whiteboard.png\n');
        writeFileSync(marker, 'bucket: synthetic\n');
        writeFileSync(localBin, 'synthetic-png-bytes');

        const rCleanYes = await captureCmd(() => runFiles(ro, ['clean', assets, '--yes', '--dry-run']));
        expect(rCleanYes.exit).toBeNull();
        expect(existsSync(pointer)).toBe(true);
        expect(rCleanYes.logs.join('\n')).toContain('1');

        const rCleanNoYes = await captureCmd(() => runFiles(ro, ['clean', assets, '--dry-run']));
        expect(rCleanNoYes.exit).toBeNull();
        expect(existsSync(pointer)).toBe(true);

        const rUnmirror = await captureCmd(() => runFiles(ro, ['unmirror', mirror, '--dry-run']));
        expect(rUnmirror.exit).toBeNull();
        expect(existsSync(marker)).toBe(true);

        const rRestore = await captureCmd(() => runFiles(ro, ['restore', assets, '--dry-run']));
        expect(rRestore.exit).toBeNull();
        expect(existsSync(pointer)).toBe(true);

        const rSync = await captureCmd(() => runFiles(ro, ['sync', assets, '--dry-run']));
        expect(rSync.exit).toBeNull();

        const rUpload = await captureCmd(() => runFiles(ro, ['upload', localBin, '--page', 'notes/demo', '--dry-run']));
        expect(rUpload.exit).toBeNull();

        const rMirror = await captureCmd(() => runFiles(ro, ['mirror', assets, '--dry-run']));
        expect(rMirror.exit).toBeNull();
        expect(rMirror.logs.join('\n')).toContain('Dry run');
        expect(existsSync(join(assets, '.supabase'))).toBe(false);

        const rMirrorSrcFirst = await captureCmd(() => runFiles(ro, ['mirror', '--source', 'default', assets, '--preview']));
        expect(rMirrorSrcFirst.exit).toBeNull();
        expect(rMirrorSrcFirst.logs.join('\n')).toContain('Dry run');

        const rUploadRaw = await captureCmd(() => runFiles(ro, ['upload-raw', localBin, '--page', 'notes/demo', '--dry-run']));
        expect(rUploadRaw.exit).toBeNull();
        const rawJson = JSON.parse(rUploadRaw.logs.join('\n'));
        expect(rawJson.dry_run).toBe(true);
        expect(existsSync(localBin + '.redirect.yaml')).toBe(false);

        const smallTxt = join(assets, 'notes.txt');
        writeFileSync(smallTxt, 'synthetic small text');
        const gitSrcId = 'raw-git-' + backend + '-' + (++seq);
        await seedSourceWithPage(engine, gitSrcId, { localPath: base });
        const rUploadRawGit = await captureCmd(() => runFiles(ro, ['upload-raw', smallTxt, '--page', 'notes/demo', '--source', gitSrcId, '--dry-run']));
        expect(rUploadRawGit.exit).toBeNull();
        const rawGitJson = JSON.parse(rUploadRawGit.logs.join('\n'));
        expect(rawGitJson.dry_run).toBe(true);
        expect(rawGitJson.storage).toBe('git');
        expect(existsSync(rawGitJson.path)).toBe(false);
      },
    );

    test.skipIf(backend === 'postgres' && !process.env.DATABASE_URL)(
      'control: without --dry-run, detach, attach, files clean --yes, files unmirror, archive, and purge still act',
      async () => {
        const engine = engineOf();
        const workDir = join(tmpRoot, 'ctrl-' + backend + '-' + (++seq));
        const assets = join(workDir, 'assets');
        const mirror = join(workDir, 'mirror');
        mkdirSync(assets, { recursive: true });
        mkdirSync(mirror, { recursive: true });
        const dotfile = join(workDir, '.gbrain-source');
        const pointer = join(assets, 'slide.png.redirect.yaml');
        const marker = join(mirror, '.supabase');
        const home = join(workDir, 'home');
        const store = join(workDir, 'store');
        const slide = 'synthetic-png-bytes';
        mkdirSync(join(home, '.gbrain'), { recursive: true });
        mkdirSync(join(store, 'demo'), { recursive: true });
        writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'b', localPath: store } }));
        writeFileSync(join(store, 'demo', 'slide.png'), slide);
        writeFileSync(dotfile, 'default\n');
        writeFileSync(pointer, `target: local://b/demo/slide.png\nbucket: b\nstorage_path: demo/slide.png\nhash: sha256:${createHash('sha256').update(slide).digest('hex')}\n`);
        writeFileSync(marker, 'bucket: synthetic\n');

        const prev = process.cwd();
        try {
          process.chdir(workDir);
          const rDetach = await captureCmd(() => runSources(engine, ['detach']));
          expect(rDetach.exit).toBeNull();
          expect(existsSync(dotfile)).toBe(false);

          const rAttach = await captureCmd(() => runSources(engine, ['attach', 'default']));
          expect(rAttach.exit).toBeNull();
          expect(readFileSync(dotfile, 'utf8').trim()).toBe('default');
        } finally {
          process.chdir(prev);
        }

        const rClean = await captureCmd(() => withEnv({ GBRAIN_HOME: home }, () => runFiles(engine, ['clean', assets, '--yes'])));
        expect(rClean.exit).toBeNull();
        expect(existsSync(pointer)).toBe(false);

        const rUnmirror = await captureCmd(() => runFiles(engine, ['unmirror', mirror]));
        expect(rUnmirror.exit).toBeNull();
        expect(existsSync(marker)).toBe(false);

        const idA = 'ctrl-a-' + backend + '-' + (++seq);
        const idP = 'ctrl-p-' + backend + '-' + (++seq);
        await seedSourceWithPage(engine, idA);
        await seedSourceWithPage(engine, idP, { archived: true });

        const rArch = await captureCmd(() => runSources(engine, ['archive', idA]));
        expect(rArch.exit).toBeNull();
        const [aRow] = await engine.executeRaw<{ archived: boolean }>('SELECT archived FROM sources WHERE id = $1', [idA]);
        expect(aRow?.archived).toBe(true);

        const rPurge = await captureCmd(() => runSources(engine, ['purge', idP, '--confirm-destructive']));
        expect(rPurge.exit).toBeNull();
        const pRows = await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE id = $1', [idP]);
        expect(pRows.length).toBe(0);

        // Protected default source must be refused even when flags precede positional id
        const rDefaultPurge = await captureCmd(() => runSources(engine, ['purge', '--confirm-destructive', 'default']));
        expect(rDefaultPurge.exit).toBe(2);
        expect(rDefaultPurge.errs.join('\n')).toContain('default');
      },
    );
  });
}

describe('#12321 CLI flag registry, boolean arg edge cases, and sources harden --preview', () => {
  test('CLI flag registry accepts --preview on files and dry-run arg helpers handle false/0/--', () => {
    expect(validateCommandFlags('files', ['clean', '/tmp', '--preview'])).toBeNull();
    expect(validateCommandFlags('files', ['upload-raw', '/tmp', '--preview'])).toBeNull();
    expect(validateCommandFlags('sources', ['harden', 'demo', '--preview'])).toBeNull();

    expect(hasExplicitDryRunOrPreviewFlag(['--dry-run'])).toBe(true);
    expect(hasExplicitDryRunOrPreviewFlag(['--dry_run'])).toBe(true);
    expect(hasExplicitDryRunOrPreviewFlag(['--dryrun'])).toBe(true);
    expect(hasExplicitDryRunOrPreviewFlag(['--DRY_RUN'])).toBe(true);
    expect(hasExplicitDryRunOrPreviewFlag(['--dry-run', '0'])).toBe(true);
    expect(hasExplicitDryRunOrPreviewFlag(['--dry-run', 'false'])).toBe(true);
    expect(hasExplicitDryRunOrPreviewFlag(['__dry_run'])).toBe(false);
    expect(hasExplicitDryRunOrPreviewFlag(['--', '--dry-run'])).toBe(false);
    expect(hasExplicitDryRunOrPreviewFlag(['--preview'])).toBe(true);
    expect(firstPositionalArg(['--dry-run', 'my-src'])).toBe('my-src');
    expect(firstPositionalArg(['--preview', 'my-src'])).toBe('my-src');
    expect(firstPositionalArg(['--request-id', '00000000-0000-4000-8000-000000000001', 'default'], new Set(['--request-id', '--expected-incarnation', '--brain']))).toBe('default');
    expect(firstPositionalArg(['--brain', 'default', 'my-src'], new Set(['--request-id', '--expected-incarnation', '--brain']))).toBe('my-src');

    const managed = parseSourceLifecycleArgs(['remove', 'notes', '--preview']);
    expect(managed.params.dry_run).toBe(true);
  });

  test('sources harden <id> --preview does not install hooks or cron on a local git repo', async () => {
    const engine = engines[0]!;
    const id = 'harden-prev-' + (++seq);
    const { work } = makeGitRepoWithOrigin('harden-prev');
    await engine.executeRaw(
      "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}'::jsonb)",
      [id, work],
    );
    const ro = createReadOnlyEngine(engine, 'dry-run');
    const res = await captureCmd(() => runSources(ro, ['harden', id, '--preview', '--no-verify']));
    expect(res.exit).toBeNull();
    expect(existsSync(join(work, '.git', 'hooks', 'post-commit'))).toBe(false);
    expect(existsSync(join(work, 'scripts', 'brain-commit-push.sh'))).toBe(false);
  });
});
