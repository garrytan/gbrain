/**
 * `folder_env_names`: settings and keys in a folder's `.env` that gbrain does not take (core/env-trust.ts), for the
 * folder doctor runs in, gbrain's own folder (scripts often start it there with `bun src/cli.ts`) and, when cron runs
 * gbrain, the folders cron starts it in: the home folder and every folder a crontab line changes to. Someone who runs gbrain only from cron never sees the line gbrain prints. Names only, never
 * values. Read-only; warns, never fails.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Check } from '../../doctor.ts';
import { BUN_START_FLAGS } from '../../../core/bun-start-flags.ts';
import { parseCwdDotenv, refusedCwdDotenvNames } from '../../../core/env-trust.ts';

export interface FolderEnvInput { cwd: string; configDir: string; crontab: string | null; installDir?: string; env?: Record<string, string | undefined>; home?: string }

const CD = /(?:^|[\s;&|(])cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|)]+))/g;

/** The folders cron starts gbrain in, or none when the crontab never mentions it. */
function cronFolders(crontab: string | null, home: string): string[] {
  if (!crontab) return [];
  const lines = crontab.split('\n').filter((line) => !line.trim().startsWith('#') && /gbrain|src\/cli\.ts/.test(line));
  if (lines.length === 0) return [];
  const named = lines.flatMap((line) => [...line.matchAll(CD)].map((m) => (m[1] ?? m[2] ?? m[3])!.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/, home)));
  return [home, ...named.filter((dir) => dir.startsWith('/'))];
}

export function folderEnvNamesCheck({ cwd, configDir, crontab, installDir = resolve(import.meta.dir, '../../../..'), env = process.env, home = homedir() }: FolderEnvInput): Check | null {
  const own = Object.fromEntries(parseCwdDotenv(configDir).map(([key]) => [key, '']));
  const found = [...new Map([...[...cronFolders(crontab, home), installDir].map((dir) => [dir, own] as const), [cwd, env] as const]
    .filter(([dir]) => dir !== configDir)
    .map(([dir, has]) => [dir, refusedCwdDotenvNames(has, dir)] as const))]
    .filter(([, names]) => names.length > 0).map(([folder, names]) => ({ folder, names }));
  if (found.length === 0) return null;
  const file = join(configDir, '.env');
  const direct = found.some((f) => f.folder === installDir) ? ` Started there as \`bun src/cli.ts\`, gbrain also drops the same setting when it was set before the start; use the gbrain command, or ${BUN_START_FLAGS.join(' ')} after bun.` : '';
  return {
    name: 'folder_env_names', status: 'warn', details: { folders: found, move_to: file }, fix_unavailable_reason: 'operator_judgement',
    message: `gbrain ignores ${found.map((f) => `${f.names.join(', ')} in the .env of ${f.folder}`).join('; ')}. `
      + `A folder's .env can't give gbrain a key or change where it reads and sends. If a setting is yours, move it to ${file} or export it; until then gbrain runs without it.${direct}`,
  };
}
