/** Whether a database URL in the environment names another database than this machine's own settings (#13376). */
import { readFileSync } from 'node:fs';
import { databaseUrlFingerprint } from './autopilot-heartbeat.ts';
import { effectiveEnvDatabaseUrl, gbrainPath, loadConfigFileOnly } from './config.ts';
import { readGbrainEnvFileValues } from './gbrain-env-file.ts';
import { isPostgresEngineKind } from './vector-index.ts';

const fingerprint = (url: string | null | undefined) => databaseUrlFingerprint(url, process.env);

function sameDatabase(a: string, b: string): boolean {
  if (a.trim() === b.trim()) return true;
  const target = fingerprint(a);
  return target !== null && target === fingerprint(b);
}

/** A settings file that is there but can't be read. A missing one is fine: it names nothing. */
function unreadable(name: string, parse: (text: string) => unknown = () => null): boolean {
  try { parse(readFileSync(gbrainPath(name), 'utf-8')); return false; } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOENT'; } // silent-read-ok: the caller treats an unreadable file as another brain
}

/**
 * A database URL in the environment replaces the one this machine's own settings name. When those settings can't be
 * read there is nothing to compare it with, so it counts as another brain and gets none of the host's sessions.
 */
export function databaseUrlReplacesHostBrain(): boolean {
  const url = effectiveEnvDatabaseUrl();
  if (!url) return false;
  if (unreadable('.env') || unreadable('config.json', JSON.parse)) return true;
  const own = readGbrainEnvFileValues(() => gbrainPath());
  const ownUrl = own.GBRAIN_DATABASE_URL?.trim() || own.DATABASE_URL?.trim();
  if (ownUrl) return !sameDatabase(url, ownUrl);
  const file = loadConfigFileOnly();
  const localEngine = file?.engine !== undefined && !isPostgresEngineKind(file.engine);
  if (file?.database_url && !localEngine) return !sameDatabase(url, file.database_url);
  return Boolean(file?.database_path) || localEngine;
}

/**
 * Where OpenClaw keeps its sessions while the environment names another database, or null when it doesn't. One folder
 * for each database: only that database learns from it, and this machine's own brain never does.
 */
export function separateCorpusDir(): string | null {
  if (!databaseUrlReplacesHostBrain()) return null;
  return gbrainPath('transcripts', 'separate', fingerprint(effectiveEnvDatabaseUrl()) ?? 'unknown');
}
