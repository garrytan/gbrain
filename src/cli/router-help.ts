/**
 * Usage for router commands when help is requested (#6114). cli.ts calls
 * this before dispatch, so a help request reaches only the router's
 * `printUsage`, never a subcommand, a thin-client route or the engine.
 */
import { ROUTERS } from './subcommands.ts';

export interface RouterModule {
  SUBCOMMANDS: readonly string[];
  printUsage(): void;
}

/** The router modules, one per ROUTERS entry (the help gate checks they match). */
export const ROUTER_MODULES: Readonly<Record<string, () => Promise<RouterModule>>> = {
  episodes: () => import('../commands/episodes.ts'),
  library: () => import('../commands/library.ts'),
  pages: () => import('../commands/pages.ts'),
  cache: () => import('../commands/cache.ts'),
  integrity: () => import('../commands/integrity.ts'),
  hook: () => import('../commands/hook.ts'),
  search: () => import('../commands/search.ts'),
  'edge-proposals': () => import('../commands/edge-proposals.ts'),
  'memory-proposals': () => import('../commands/memory-proposals.ts'),
  schema: () => import('../commands/schema.ts'),
  config: () => import('../commands/config.ts'),
  quarantine: () => import('../commands/quarantine.ts'),
  core: () => import('../commands/core.ts'),
  loops: () => import('../commands/loops.ts'),
  batch: () => import('../commands/batch.ts'),
  household: () => import('../commands/household.ts'),
  guests: () => import('../commands/guests.ts'),
  people: () => import('../commands/people.ts'),
  claims: () => import('../commands/claims.ts'),
  beliefs: () => import('../commands/beliefs.ts'),
  correct: () => import('../commands/correct.ts'),
  rules: () => import('../commands/rules.ts'),
};

/**
 * Prints the router's usage and returns true. `search` prints its dashboard
 * usage only for its dashboard subcommands; `search --help` alone keeps the
 * search operation's help.
 */
export async function printRouterHelp(command: string, subArgs: readonly string[]): Promise<boolean> {
  const router = ROUTERS[command];
  const load = ROUTER_MODULES[command];
  if (!router || !load) return false;
  if (!router.bareHelpFirst && !router.subcommands.includes(subArgs[0] ?? '')) return false;
  (await load()).printUsage();
  return true;
}
