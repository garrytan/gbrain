/**
 * database_path (config.json, `gbrain init --pglite --path`, a mount's `--db-path`) names the folder of a PGLite
 * brain. Two values that look like one are read as a folder relative to the current directory, so the next command
 * creates it there with a new, empty brain, and each other directory gets another:
 *   - a connection URL, the value database_url takes: `postgresql:/<host>/<database>` appears under the current
 *     directory, and a password in the URL becomes a folder name;
 *   - a leading `~` that no shell expanded (`--path=~/...`, a quoted value, a config.json edited by hand): a folder
 *     named `~` appears under the current directory.
 * PGLiteEngine.connect refuses both before the lock or any folder is created, and `gbrain config set database_path`
 * refuses them when they are set.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { opError } from './ops/contract.ts';

/** A scheme and `//` (`postgresql://`, `postgres://`, `file://`): a URL, never a folder path. */
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Why `path` is not a folder path PGLite can use as given: a URL, an unexpanded `~`, or null when it is one. */
export function misreadDatastorePath(path: string): 'url' | 'tilde' | null {
  const p = path.trim();
  if (URL_SCHEME.test(p)) return 'url';
  return p.startsWith('~') ? 'tilde' : null;
}

/** The home-folder path a `~/...` value meant (the full path to write instead). */
function expandedHomePath(path: string): string {
  return join(homedir(), path.trim().replace(/^~[^/\\]*[/\\]?/, ''));
}

/** What `gbrain config set database_path <value>` prints when it refuses the value, or null for a folder path. */
export function databasePathSetError(value: string): string | null {
  const why = misreadDatastorePath(value);
  if (why === 'url') return '[config] database_path is the folder of a PGLite brain, not a URL. For a Postgres brain: gbrain config set database_url <conn>';
  if (why === 'tilde') return `[config] database_path starts with ~, which is not expanded here. Write the full path, for example: gbrain config set database_path ${expandedHomePath(value)}`;
  return null;
}

/** Throws `config_error` when a PGLite data directory is a URL (reason `path_is_url`, never echoed) or starts with `~` (reason `path_unexpanded_home`). */
export function refuseMisreadDatastorePath(dataDir: string): void {
  const why = misreadDatastorePath(dataDir);
  if (why === 'url') {
    throw opError('config_error',
      'database_path holds a URL, not the folder of a PGLite brain, so gbrain did not create a brain there.',
      'For a Postgres brain, set database_url to that URL instead (gbrain config set database_url); for a PGLite brain, point database_path at a folder.',
      { reason: 'path_is_url' });
  }
  if (why === 'tilde') {
    throw opError('config_error',
      `database_path ${dataDir} starts with ~, which gbrain does not expand: it would be a folder named ~ under the current directory, so gbrain did not create a brain there.`,
      `Write the full path instead, for example ${expandedHomePath(dataDir)}.`,
      { reason: 'path_unexpanded_home' });
  }
}
