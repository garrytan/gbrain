/**
 * State 4 of a swap run: the authority switch and the route probe.
 *
 * Before the switch, nothing may still select the old engine: an engine-selecting variable set in this environment,
 * or a gbrain service definition that sets one, refuses with `route_override` (names only, never values). The switch
 * rewrites the config file atomically (`engine: rust`, `database_path` = the Rust store). Then a fresh process
 * resolves the normal caller route (`gbrain engine status --json --probe`) and must report the Rust engine at that
 * store, opened and answering. If it does not, the config is put back at once, so authority never points at an
 * unverified engine.
 */
import { spawnSync } from '../../core/spawn.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { loadConfigFileOnly, saveConfig, toEngineConfig, type GBrainConfig } from '../../core/config.ts';
import type { EngineConfig } from '../../core/types.ts';
import { resolveServeGbrainCommand } from '../../core/serve-service.ts';
import type { ServiceDefinition } from '../../core/engine-swap/plan.ts';
import { SWAP_RECOVERY, swapRefusal } from '../../core/engine-swap/refusals.ts';
import { swapSourceKind, type SwapSourceKind } from '../../core/engine-swap/source.ts';
import { brainIdentity } from '../../shadow/state.ts';
import { remoteMcpRefusal } from './eligibility.ts';
import type { OperationError } from '../../core/ops/contract.ts';

export interface RouteProbe { effective_engine: string | null; database_path: string | null; ok: boolean }

/** A fresh-process probe of the configured route; tests pass their own. */
export type RouteProber = () => Promise<RouteProbe>;

/** The real probe: a new gbrain process runs `engine status --json --probe` (it opens the brain as any caller would). */
export function subprocessProber(argv: string[] = resolveServeGbrainCommand(), env: NodeJS.ProcessEnv = process.env): RouteProber {
  return async () => {
    const r = spawnSync(argv[0]!, [...argv.slice(1), 'engine', 'status', '--json', '--probe'], { env, encoding: 'utf8', timeout: 120_000 });
    try {
      const doc = JSON.parse(r.stdout) as { effective_engine?: string | null; database_path?: string | null; probe?: { ok?: boolean } };
      return { effective_engine: doc.effective_engine ?? null, database_path: doc.database_path ?? null, ok: doc.probe?.ok === true };
    } catch {
      return { effective_engine: null, database_path: null, ok: false };
    }
  };
}

/** `route_override` when anything still selects the old engine. */
export function routeOverrideRefusal(envNames: readonly string[], services: readonly ServiceDefinition[]): OperationError | null {
  const selecting = envNames.filter(n => n === 'GBRAIN_DATABASE_URL' || n === 'DATABASE_URL');
  const svc = services.filter(s => s.sets.length > 0);
  if (!selecting.length && !svc.length) return null;
  const named = [...selecting.map(n => `variable ${n}`), ...svc.map(s => `${s.kind} service ${s.name} (sets ${s.sets.join(', ')})`)];
  return swapRefusal('route_override', `something still selects the current engine: ${named.join('; ')}.`,
    'A process that starts with that route would keep writing to the old engine after the switch. Remove each named override (or stop that service), then run the swap again.');
}

/** The previous engine the switch replaced. A `database_url` the config file held is never in it: it is kept beside
 * the run record (`previous-route-<run>.json`, 0600, under the gbrain home) and `database_url_saved` says so. */
export interface PreviousAuthority { engine: SwapSourceKind; database_path: string; database_url_saved?: boolean }

/** Where the switch keeps the config file's database_url for one run (never printed, never in the run record). */
export interface SavedRoute { runDir: string; runId: string }

function savedRoutePath(r: SavedRoute): string {
  return join(r.runDir, `previous-route-${r.runId}.json`);
}

/** The brain a config names, as the run identifies it (src/shadow/state.ts brainIdentity; no credentials), or null. */
function sourceIdentity(config: GBrainConfig): string | null {
  const id = brainIdentity(toEngineConfig(config));
  return id ? `${id.engine}:${id.identity}` : null;
}

/** Where the approved brain lives, for the refusal text and the keys to restore: never a user name or password. */
function approvedBrainLabel(config: GBrainConfig): { where: string; keys: string } {
  const id = brainIdentity(toEngineConfig(config));
  if (!id) return { where: 'the approved brain', keys: 'engine and database_path' };
  const kind = id.engine as NonNullable<EngineConfig['engine']>;
  switch (kind) {
    case 'postgres': return { where: `the Postgres database ${id.identity.replace(/^postgres:\/\/[^@/]*@/, '').replace(/^postgres:\/\//, '')}`, keys: 'database_url' };
    case 'pglite': return { where: `the PGLite brain at ${id.identity.replace(/^pglite:/, '')}`, keys: 'engine and database_path' };
    // A Rust brain has no brain identity (brainIdentity), so it never reaches here; it reads as the approved brain.
    case 'rust': return { where: 'the approved brain', keys: 'engine and database_path' };
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

/** `brain_in_use` when the config file no longer names the brain the run verified (an operator repointed it mid-run). */
export function configuredSourceRefusal(approved: GBrainConfig, file: GBrainConfig | null = loadConfigFileOnly()): OperationError | null {
  const expected = sourceIdentity(approved);
  if (file && expected !== null && sourceIdentity(file) === expected) return null;
  const brain = approvedBrainLabel(approved);
  const why = 'The switch would have published this run\'s Rust store over another brain\'s route, so nothing was switched and the config is as it was. The approved brain stays fenced: put its configuration back and run --resume, or leave it fenced and read gbrain engine swap --status.';
  return swapRefusal('brain_in_use',
    `the configured brain changed while this run verified the brain it approved (${brain.where}). Point ${brain.keys} in the config file back at that brain, then run gbrain engine swap --to rust --resume.`, why,
    { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--resume'], consent: [], actor: 'user', requires_exclusive: false, docs: SWAP_RECOVERY.brain_in_use.anchor,
      // engine status is read-only and names a fenced or stopped swap run (refusals.ts ENGINE_STATUS_VERIFY).
      verify: { argv: ['gbrain', 'engine', 'status', '--json'] },
      why: 'The configured brain is not the one this run approved and verified; the approved brain stays fenced until the config names it again.' });
}

/**
 * Switches the config file to the Rust store; returns the previous engine and path (never the database URL). With
 * `approved` (the config the run was approved for), a config file that no longer names that brain is refused before any write.
 */
export function switchAuthority(store: string, saved?: SavedRoute, beforePublish?: (previous: PreviousAuthority) => void, approved?: GBrainConfig): PreviousAuthority {
  const file = loadConfigFileOnly();
  if (!file) throw new Error('no config file to switch');
  const moved = approved ? configuredSourceRefusal(approved, file) : null;
  if (moved) throw moved;
  // The remote callers the Rust engine cannot serve are read from the file this publishes over, so one configured since the
  // last eligibility check is refused here.
  if (approved && file.remote_mcp) throw remoteMcpRefusal();
  // A config with a database_url and no engine is a Postgres brain (swapSourceKind), so record it as one: a resume and
  // a restore reopen what the brain was, never an empty PGLite.
  const previous: PreviousAuthority = { engine: swapSourceKind(file), database_path: String(file.database_path ?? '') };
  const next: Record<string, unknown> = { ...file, engine: 'rust', database_path: resolve(store) };
  if (file.database_url) {
    if (!saved) throw new Error('the config file holds a database_url and the switch has nowhere to keep it');
    mkdirSync(saved.runDir, { recursive: true, mode: 0o700 });
    writeFileSync(savedRoutePath(saved), JSON.stringify({ database_url: file.database_url }), { mode: 0o600 });
    delete next.database_url;
    previous.database_url_saved = true;
  }
  // The caller records the previous route before the config names the store, so a kill right after the publish still
  // knows where authority goes back to.
  beforePublish?.(previous);
  saveConfig(publishOver(file, approved, next));
  return previous;
}

/** The route keys of a config file, compared as written: a file whose brain comes from the environment names no brain on its own. */
const routeKeys = (c: GBrainConfig): string => JSON.stringify([c.engine ?? null, c.database_path ?? null, c.database_url ?? null]);

/**
 * The config to write, read again after the journal write (the fsync is a window in which the operator can edit the file).
 * A file whose route keys (engine, database_path, database_url) changed, or that gained a remote MCP server, is refused: the
 * route read before the journal is stale and publishing it would overwrite the change. Any other setting the operator
 * changed meanwhile is kept: the switch rewrites the two route keys over the file as it is now. The route is compared as
 * written, not by brain identity, so a file that names no brain on its own (failback's switch back) still publishes.
 */
function publishOver(read: GBrainConfig, approved: GBrainConfig | undefined, next: Record<string, unknown>): GBrainConfig {
  const now = loadConfigFileOnly();
  const refusal = !now || routeKeys(now) !== routeKeys(read) ? configuredSourceRefusal(approved ?? read, null)
    : approved && now.remote_mcp ? remoteMcpRefusal() : null;
  if (refusal) throw refusal;
  const fresh: Record<string, unknown> = { ...now, engine: next.engine, database_path: next.database_path };
  if (read.database_url) delete fresh.database_url;
  return fresh as unknown as GBrainConfig;
}

/** Puts the previous engine back (the probe failed or the run is rolled back before success). */
/** The database_url the switch saved for this run (a Postgres brain), or null. Never logged. */
export function savedDatabaseUrl(saved: SavedRoute): string | null {
  const path = savedRoutePath(saved);
  if (!existsSync(path)) return null;
  return (JSON.parse(readFileSync(path, 'utf8')) as { database_url?: string }).database_url ?? null;
}

export function restoreAuthority(previous: PreviousAuthority, saved?: SavedRoute): void {
  const file = loadConfigFileOnly();
  if (!file) return;
  const next: Record<string, unknown> = { ...file, engine: previous.engine, database_path: previous.database_path };
  if (!previous.database_path) delete next.database_path;
  if (previous.database_url_saved) {
    if (!saved || !existsSync(savedRoutePath(saved))) throw new Error('the saved database_url for this run is missing');
    next.database_url = (JSON.parse(readFileSync(savedRoutePath(saved), 'utf8')) as { database_url: string }).database_url;
  }
  saveConfig(next as unknown as GBrainConfig);
}

/** True when the config file already names `store` as a Rust brain (a switch this run published before a kill). */
export function configNamesStore(store: string): boolean {
  const file = loadConfigFileOnly();
  return !!file && file.engine === 'rust' && typeof file.database_path === 'string' && resolve(file.database_path) === resolve(store);
}

/** True when the probe shows the Rust engine at `store`, opened and answering. */
export function probePassed(p: RouteProbe, store: string): boolean {
  return p.ok && p.effective_engine === 'rust' && p.database_path !== null && resolve(p.database_path) === resolve(store);
}
