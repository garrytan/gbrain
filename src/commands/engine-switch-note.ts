/**
 * Pointing config.json at the other engine (`gbrain config set database_url|database_path`, `gbrain init --url`,
 * `--supabase` or `--pglite`) does not move the brain config.json named: its pages stay where they are, and nothing uses
 * them any more. `gbrain migrate --to <engine>` moves the brain config.json names, so it can move the old one only while
 * config.json still names it; after the switch it answers "Already using <engine> engine. Nothing to migrate." The note
 * names the old brain and that order: point config.json back, then migrate.
 */
import type { GBrainConfig } from '../core/config.ts';

type Prior = Partial<Pick<GBrainConfig, 'engine' | 'database_path' | 'database_url'>> | null | undefined;

/** How to move the old brain into the new engine, keyed by the old engine; a missing key gets the note without a route. */
const MOVE_BACK: Record<string, (prior: NonNullable<Prior>, next: { pglitePath: string } | { postgresUrl: string }) => string | null> = {
  pglite: (prior, next) => 'postgresUrl' in next && prior.database_path
    ? `If it holds pages you want in Postgres, point config.json back at it (gbrain config set database_path ${prior.database_path}) `
      + 'and run gbrain migrate --to postgres (docs/guides/move-to-postgres.md).'
    : null,
  postgres: (_prior, next) => 'pglitePath' in next
    ? `If it holds pages you want in PGLite, set database_url back to that database (gbrain config set database_url <its URL>) `
      + `and run gbrain migrate --to pglite --path ${next.pglitePath}.`
    : null,
};

/** The stderr note when `by` points config.json from `prior`'s engine to the other one, or null when the engine stays. */
export function engineSwitchNote(prior: Prior, next: { pglitePath: string } | { postgresUrl: string }, by: 'init' | 'config'): string | null {
  const from = prior?.engine;
  const to = 'postgresUrl' in next ? 'postgres' : 'pglite';
  if (!prior || !from || from === to) return null;
  const old = prior.database_url ? `The ${from} database config.json named` : `The ${from} brain${prior.database_path ? ` at ${prior.database_path}` : ''}`;
  const route = MOVE_BACK[from]?.(prior, next);
  return `[${by}] Note: ${old} was not moved, and config.json no longer points at it.${route ? ` ${route}` : ''}`;
}
