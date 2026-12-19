/**
 * `gbrain init` and `gbrain config set database_url|database_path` save a brain in config.json, but a database URL in
 * the environment (GBRAIN_DATABASE_URL, or a DATABASE_URL that is not a cwd .env value) wins over config.json in every
 * later command. init itself ignores it when an engine flag says otherwise (`--pglite`, `--url`), so without this note
 * it reports a ready brain that no command run in this environment will use; config set reports a change that none
 * of them sees.
 */
import { effectiveEnvDatabaseUrl } from '../core/config.ts';

/** The stderr note for a database URL in the environment that overrides the brain `by` just saved, or null. */
export function envDatabaseOverrideNotice(saved: { pglitePath: string } | { postgresUrl: string }, by: 'init' | 'config' = 'init'): string | null {
  const envUrl = effectiveEnvDatabaseUrl();
  if (!envUrl || ('postgresUrl' in saved && envUrl === saved.postgresUrl)) return null;
  const variable = process.env.GBRAIN_DATABASE_URL ? 'GBRAIN_DATABASE_URL' : 'DATABASE_URL';
  const brain = 'pglitePath' in saved ? `the PGLite brain at ${saved.pglitePath}` : `the Postgres database ${by === 'init' ? 'init just configured' : 'just set'}`;
  return `[${by}] Note: ${variable} is set in this environment and takes precedence over config.json, so commands run here `
    + `keep using that database, not ${brain}. Unset ${variable} (in your shell profile or ~/.gbrain/.env) to use this brain.`;
}
