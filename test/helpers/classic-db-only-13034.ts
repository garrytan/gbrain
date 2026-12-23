/**
 * Shared test harness for #13034 classic sync storage.db_only regression suites.
 * Keeps each backend test file well under the 180s E2E per-file timeout while
 * running every scenario on both PGLite and PostgreSQL. Synthetic fixtures only.
 */
import { spyOn } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { performSync } from '../../src/commands/sync.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import { isolatedSharedSkillsEngine } from './shared-skills-engine.ts';
import { requirePostgresTestDatabase, type TestBackend } from './test-backends.ts';
import { withEnv } from './with-env.ts';

export const isNonRootPosix = process.platform !== 'win32' && (process.getuid?.() ?? 1) !== 0;

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function commitAll(cwd: string, msg: string): string {
  git(cwd, 'add', '-A');
  git(cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', msg);
  return git(cwd, 'rev-parse', 'HEAD');
}

export function writeMd(root: string, rel: string, title: string, extraFrontmatter = '', body?: string): void {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  const fm = extraFrontmatter ? `${extraFrontmatter.trim()}\n` : '';
  writeFileSync(full, `---\ntype: note\ntitle: ${title}\n${fm}---\n\n${body ?? `Synthetic note for ${title}.`}\n`);
}

export async function captureStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const chunks: string[] = [];
  const errSpy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(' '));
  });
  const writeSpy = spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write);
  try {
    const result = await fn();
    return { result, stderr: chunks.join('\n') };
  } finally {
    errSpy.mockRestore();
    writeSpy.mockRestore();
  }
}

export async function liveSlugs(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`,
    [sourceId],
  );
  return rows.map(r => r.slug);
}

export interface ClassicDbOnlyEnv {
  readonly engine: BrainEngine;
  readonly workDir: string;
  readonly close: () => Promise<void>;
  readonly makeClassicSource: (prefix: string, subdir?: string) => Promise<{ sourceId: string; repo: string; scopeDir: string; home: string }>;
  readonly runClassicSync: (home: string, opts: Parameters<typeof performSync>[1], extraEnv?: Record<string, string | undefined>) => ReturnType<typeof performSync>;
}

export async function openClassicDbOnlyEnv(backend: TestBackend, suiteSuffix: string): Promise<ClassicDbOnlyEnv> {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), `gbrain-13034-${suiteSuffix}-${backend}-`)));
  const handle = databaseUrl
    ? await isolatedPersistencePostgres(databaseUrl)
    : await isolatedSharedSkillsEngine();
  const { engine, close: closeEngine } = handle;
  let seq = 0;

  async function makeClassicSource(prefix: string, subdir?: string): Promise<{ sourceId: string; repo: string; scopeDir: string; home: string }> {
    const id = `${prefix}-${++seq}`;
    const home = join(workDir, `home-${id}`);
    const repo = join(workDir, `repo-${id}`);
    mkdirSync(home, { recursive: true });
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.name', 'Example');
    git(repo, 'config', 'user.email', 'example@example.invalid');
    const scopeDir = subdir ? join(repo, subdir) : repo;
    mkdirSync(scopeDir, { recursive: true });
    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)`,
      [id, scopeDir],
    );
    return { sourceId: id, repo, scopeDir, home };
  }

  function runClassicSync(
    home: string,
    opts: Parameters<typeof performSync>[1],
    extraEnv: Record<string, string | undefined> = {},
  ) {
    return withEnv({ GBRAIN_HOME: home, ...extraEnv }, () =>
      performSync(engine, { noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...opts }),
    );
  }

  return {
    engine,
    workDir,
    close: async () => {
      await closeEngine();
      rmSync(workDir, { recursive: true, force: true });
    },
    makeClassicSource,
    runClassicSync,
  };
}
