/**
 * What shadow mode of the first Rust engine left on this machine: one folder per brain under `<gbrain home>/shadow/`, holding
 * `state.json`, a copy of the brain in the Rust engine's own store and any recorded page writes. Shadow mode is retired, so
 * nothing updates that copy and a purge no longer reaches it, except for the recorded page writes (`deleteRecordings`). `gbrain engine shadow stop --delete` removes the folder, doctor's
 * `shadow_leftovers` check reports it, and `gbrain post-upgrade` warns when shadow mode was still on.
 *
 * The folder name is the engine kind plus 12 hex characters of a SHA-256 over the brain's `database_path`, or over the user name,
 * host, port and database name of its `database_url`: the name every release that had shadow mode used.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { configDir } from '../core/config.ts';
import type { EngineConfig } from '../core/types.ts';

type BrainConfig = Pick<EngineConfig, 'engine' | 'database_path' | 'database_url'>;

function identity(config: BrainConfig): string | null {
  const kind = config.engine ?? (config.database_url ? 'postgres' : 'pglite');
  switch (kind) {
    case 'pglite': return config.database_path ? `pglite:${resolve(config.database_path)}` : null;
    case 'postgres': return config.database_url ? postgresIdentity(config.database_url) : null;
    case 'rust': return null;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function postgresIdentity(databaseUrl: string): string | null {
  if (!URL.canParse(databaseUrl)) return null;
  const url = new URL(databaseUrl);
  const user = url.username ? `${decodeURIComponent(url.username)}@` : '';
  return `postgres://${user}${url.hostname}:${url.port || '5432'}/${decodeURIComponent(url.pathname.replace(/^\//, ''))}`;
}

/** The brain's folder name, or null for a config that names no PGLite or Postgres brain. */
export function shadowBrainKey(config: BrainConfig): string | null {
  const id = identity(config);
  return id === null ? null : `${id.slice(0, id.indexOf(':'))}-${createHash('sha256').update(id).digest('hex').slice(0, 12)}`;
}

const shadowRoot = (): string => join(configDir(), 'shadow');
export const shadowDirFor = (key: string): string => join(shadowRoot(), key);

function readState(dir: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch (err) {
    // silent-read-ok: no state file, or one cut off mid-write, records no shadow mode that is on
    if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

/** True when `state.json` in the brain's folder still says shadow mode is on. */
export function shadowMarkedOn(config: BrainConfig): boolean {
  const key = shadowBrainKey(config);
  return key !== null && readState(shadowDirFor(key))?.enabled === true;
}

/** Marks shadow mode off, so a gbrain process of an older release stops mirroring. Returns whether it was on. */
export function markShadowOff(dir: string, now: Date): boolean {
  const state = readState(dir);
  if (state?.enabled !== true) return false;
  const path = join(dir, 'state.json');
  const tmp = `${path}.${process.pid}.tmp`;
  const at = now.toISOString();
  writeFileSync(tmp, JSON.stringify({ ...state, enabled: false, stopped_at: at, writer_coverage_stopped_at: at }, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
  return true;
}

/** Where `gbrain engine shadow capture` of an older release recorded this brain's page writes, or null when there is nothing. */
export function recordingsOf(config: BrainConfig): string | null {
  const key = existsSync(shadowRoot()) ? shadowBrainKey(config) : null;
  const dir = key && join(shadowDirFor(key), 'capture');
  return dir && existsSync(dir) ? dir : null;
}

/** Deletes them all, text of a purged page included: nothing reads a recording any more. Without its state file an older gbrain does not record on. */
export function deleteRecordings(config: BrainConfig): void {
  const dir = recordingsOf(config);
  if (dir) rmSync(dir, { recursive: true, force: true });
}

/** The names of the brain folders under `<gbrain home>/shadow/`, sorted. Reads one directory listing. */
export function shadowFolders(): string[] {
  const root = shadowRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => /^(pglite|postgres)-[0-9a-f]{12}$/.test(name) && !lstatSync(join(root, name)).isFile()).sort();
}
