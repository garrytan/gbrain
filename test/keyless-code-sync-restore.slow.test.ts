/**
 * A code repository synced into a keyless brain, end to end through the CLI, as an agent's sync orchestrator runs it:
 * \`sources add\`, \`sync --strategy code\`, \`reindex-code --yes\` and \`sources attach\`. On a keyless brain the reindex used
 * to stop on "This brain has no explicit embedding model", so the checkout was never pinned. And a brain restored
 * together with its checkout at the same paths (a snapshot restore, a container rebuilt from a copy) used to block every
 * later sync with recovery_required until a two-step host-admin self-transfer ran.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve(import.meta.dir, '..', 'src', 'cli.ts');
const root = mkdtempSync(join(tmpdir(), 'gbrain-keyless-code-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(cwd: string, home: string, ...args: string[]) {
  const r = spawnSync(process.execPath, ['--no-env-file', CLI, ...args], { cwd, encoding: 'utf8', timeout: 180_000,
    env: { ...process.env, GBRAIN_HOME: home, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined } });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}
function git(cwd: string, ...args: string[]) {
  const r = spawnSync('git', ['-c', 'user.name=Example', '-c', 'user.email=example@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
}
function commit(repo: string, file: string, body: string) {
  mkdirSync(join(repo, 'src'), { recursive: true });
  writeFileSync(join(repo, 'src', file), body);
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', file);
}

describe('keyless code sync, pin and restore', () => {
  test('a keyless brain indexes, reindexes and pins a code checkout, and keeps syncing after a restore', () => {
    const base = join(root, 'machine'), home = join(base, 'brain-home'), repo = join(base, 'work', 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-q');
    commit(repo, 'alpha.ts', 'export function alpha(name: string) {\n  return name;\n}\n');
    expect(run(base, home, 'init', '--pglite', '--no-embedding', '--json').status).toBe(0);
    expect(run(base, home, 'sources', 'add', 'code-example', '--path', repo, '--federated').status).toBe(0);
    expect(run(base, home, 'sync', '--strategy', 'code', '--source', 'code-example', '--no-pull').status).toBe(0);

    const reindex = run(base, home, 'reindex-code', '--source', 'code-example', '--yes');
    expect(reindex.out).not.toContain('no explicit embedding model');
    expect(reindex.status).toBe(0);
    expect(reindex.out).toContain('Embeddings are disabled on this brain');
    expect(reindex.out).toMatch(/reindex-code: \d+ reindexed, \d+ skipped, 0 failed/);
    expect(run(repo, home, 'sources', 'attach', 'code-example').status).toBe(0);
    expect(existsSync(join(repo, '.gbrain-source'))).toBe(true);

    const snapshot = join(root, 'snapshot.tar');
    expect(spawnSync('tar', ['-C', base, '-cpf', snapshot, 'brain-home', 'work']).status).toBe(0);
    rmSync(join(base, 'brain-home'), { recursive: true });
    rmSync(join(base, 'work'), { recursive: true });
    expect(spawnSync('tar', ['-C', base, '-xpf', snapshot]).status).toBe(0);
    commit(repo, 'beta.ts', 'export const beta = 2;\n');
    const after = run(base, home, 'sync', '--strategy', 'code', '--source', 'code-example', '--no-pull');
    expect(after.out).not.toContain('recovery_required');
    expect(after.status).toBe(0);
    expect(after.out).toContain('was restored or recreated at its recorded path');
  }, 600_000);
});
