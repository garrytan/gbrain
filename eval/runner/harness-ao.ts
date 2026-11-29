/**
 * Install Auto-Ontology for the BEAM lane's ao-graph and ao-vector harness providers.
 *
 * The ontology-sql preregistration runs Auto-Ontology's chat-history memory as cells of the pinned
 * agent-memory harness (eval/harness-provider/mpw/ao_provider.py). Auto-Ontology pins its own dependency
 * tree, which cannot share the harness venv, so it gets its own: this fetches the commit named in
 * eval/harness-provider/auto-ontology.lock.json into .harness/auto-ontology/<commit>/src, installs its uv.lock
 * there with uv sync --frozen (every wheel hash-checked against that lock) into .harness/auto-ontology/<commit>/venv,
 * adds the lock's extra requirements with --require-hashes, and writes ready.json. The provider refuses with
 * AO_NOT_INSTALLED until ready.json matches the lock's sha256. Nothing from Auto-Ontology is copied into this
 * repository.
 *
 * It makes no model call and reads no key; uv and git fetch packages and the pinned commit only.
 *
 *   bun run harness:ao install    install (idempotent) and print the paths
 *   bun run harness:ao --check    exit 1 unless the install matches the lock
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HARNESS_HOME, PROVIDER_DIR } from './harness-env.ts';

export const AO_LOCK_PATH = join(PROVIDER_DIR, 'auto-ontology.lock.json');

export interface AoLock {
  format: 'gbrain-evals-auto-ontology-lock';
  schema_version: 1;
  repo: string;
  commit: string;
  python: string;
  install: string;
  extra_requirements: Array<{ name: string; version: string; hashes: string[]; why?: string }>;
}

export interface AoInstall { commit: string; lock_sha256: string; home: string; src: string; venv: string; python: string }

export class AoInstallError extends Error {
  constructor(readonly code: 'AO_LOCK_INVALID' | 'AO_NOT_INSTALLED' | 'AO_INSTALL_FAILED', message: string, readonly fix: string) {
    super(`${code}: ${message} Fix: ${fix}`);
  }
}

export function readAoLock(path = AO_LOCK_PATH): { lock: AoLock; sha256: string } {
  const bytes = readFileSync(path);
  const lock = JSON.parse(bytes.toString('utf8')) as AoLock;
  if (lock.format !== 'gbrain-evals-auto-ontology-lock' || lock.schema_version !== 1 || !/^[0-9a-f]{40}$/.test(lock.commit ?? '')) {
    throw new AoInstallError('AO_LOCK_INVALID', `${path} is not a schema 1 Auto-Ontology lock with a full commit sha.`, 'restore the file from git');
  }
  for (const r of lock.extra_requirements) {
    if (!/^[\w.-]+$/.test(r.name) || !/^[\w.+-]+$/.test(r.version) || !r.hashes.length || r.hashes.some(h => !/^[0-9a-f]{64}$/.test(h))) {
      throw new AoInstallError('AO_LOCK_INVALID', `extra requirement ${r.name} needs an exact version and sha256 hashes.`, 'restore the file from git');
    }
  }
  return { lock, sha256: createHash('sha256').update(bytes).digest('hex') };
}

function run(cmd: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): string {
  const proc = Bun.spawnSync(cmd, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdout: 'pipe', stderr: 'pipe' });
  if (proc.exitCode !== 0) {
    throw new AoInstallError('AO_INSTALL_FAILED', `${cmd.join(' ')} failed (exit ${proc.exitCode}): ${proc.stderr.toString().slice(-2000)}`,
      'fix the error above and rerun bun run harness:ao install');
  }
  return proc.stdout.toString();
}

export function aoInstallPaths(lock: AoLock, sha256: string, home = HARNESS_HOME): AoInstall {
  const root = join(home, 'auto-ontology', lock.commit);
  const venv = join(root, 'venv');
  return { commit: lock.commit, lock_sha256: sha256, home: root, src: join(root, 'src'), venv, python: join(venv, 'bin', 'python') };
}

export function ensureAutoOntology(options: { log?: (l: string) => void; checkOnly?: boolean; home?: string } = {}): AoInstall {
  const log = options.log ?? (l => process.stderr.write(l + '\n'));
  const { lock, sha256 } = readAoLock();
  const paths = aoInstallPaths(lock, sha256, options.home);
  const readyPath = join(paths.home, 'ready.json');
  if (existsSync(readyPath) && existsSync(paths.python)) {
    const ready = JSON.parse(readFileSync(readyPath, 'utf8')) as { lock_sha256: string };
    if (ready.lock_sha256 === sha256) return paths;
  }
  if (options.checkOnly) throw new AoInstallError('AO_NOT_INSTALLED', `Auto-Ontology ${lock.commit.slice(0, 12)} is not installed under ${paths.home}.`, 'bun run harness:ao install');
  rmSync(readyPath, { force: true });
  const head = existsSync(join(paths.src, '.git')) ? Bun.spawnSync(['git', '-C', paths.src, 'rev-parse', 'HEAD']).stdout.toString().trim() : '';
  if (head !== lock.commit) {
    rmSync(paths.src, { recursive: true, force: true });
    mkdirSync(paths.src, { recursive: true });
    log(`[ao] fetching ${lock.commit.slice(0, 12)} from ${lock.repo} into ${paths.src}`);
    run(['git', 'init', '-q'], { cwd: paths.src });
    run(['git', 'fetch', '-q', '--depth', '1', lock.repo, lock.commit], { cwd: paths.src });
    run(['git', 'checkout', '-q', '--detach', lock.commit], { cwd: paths.src });
  }
  const got = run(['git', 'rev-parse', 'HEAD'], { cwd: paths.src }).trim();
  if (got !== lock.commit) throw new AoInstallError('AO_INSTALL_FAILED', `checkout is ${got}, expected ${lock.commit}.`, `delete ${paths.src} and rerun`);
  const dirty = run(['git', 'status', '--porcelain', '--untracked-files=no'], { cwd: paths.src }).trim();
  if (dirty) throw new AoInstallError('AO_INSTALL_FAILED', `the checkout at ${paths.src} has local changes.`, `delete ${paths.src} and rerun`);
  log(`[ao] installing Auto-Ontology's uv.lock into ${paths.venv} (${lock.install})`);
  run(['uv', 'sync', '-q', '--frozen', '--no-dev', '--python', lock.python], { cwd: paths.src, env: { UV_PROJECT_ENVIRONMENT: paths.venv } });
  const req = join(paths.home, 'extra-requirements.txt');
  writeFileSync(req, lock.extra_requirements.map(r => `${r.name}==${r.version} ${r.hashes.map(h => `--hash=sha256:${h}`).join(' ')}`).join('\n') + '\n');
  run(['uv', 'pip', 'install', '-q', '--require-hashes', '--python', paths.python, '-r', req]);
  run([paths.python, '-c', 'import auto_ontology.conversations.semantic, auto_ontology.retrieval.conversation, pg0']);
  writeFileSync(readyPath, JSON.stringify({ lock_sha256: sha256, commit: lock.commit, python: paths.python, src: paths.src, installed_at: new Date().toISOString() }, null, 2) + '\n');
  return paths;
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(ensureAutoOntology({ checkOnly: process.argv.includes('--check') }), null, 2));
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
