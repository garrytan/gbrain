/**
 * `gbrain engine shadow stop [--delete]`: removes what shadow mode of the first Rust engine left behind. In a Postgres brain's
 * database that is its triggers, function and side tables (src/core/shadow-leftovers.ts); on this machine it is the brain's folder
 * under `<gbrain home>/shadow/` (src/commands/shadow-home.ts), which only `--delete` removes. It changes no page. Every other
 * `engine shadow` subcommand refuses with `rust_engine_retired`.
 */
import { lstatSync, readlinkSync, rmSync, type Stats } from 'node:fs';
import { loadConfig, toEngineConfig } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { constructEngine } from '../core/engine-construct.ts';
import { dropShadowCapture, dropWriterHooks, isBrainBusy } from '../core/shadow-leftovers.ts';
import { markShadowOff, shadowBrainKey, shadowDirFor } from './shadow-home.ts';
import type { EngineConfig } from '../core/types.ts';
import { refuseRetiredEngineCommand } from './engine-install.ts';

const HELP = [
  'Usage: gbrain engine shadow stop [--delete]',
  '',
  'Shadow mode belonged to the first Rust engine, which is retired. This removes what it left behind and changes no page:',
  "  - a Postgres brain's database: the triggers, function and side tables shadow mode added",
  '  - with --delete, also this machine: the copy of the brain shadow mode kept under <gbrain home>/shadow/',
  '',
  'Stop shadow mode on any machine that still runs an older gbrain on this database first: it would add the triggers again.',
  'Exit codes: 0 done, 1 something could not be removed (run it again), 2 usage error.',
].join('\n');

export interface EngineShadowDeps {
  config?: () => EngineConfig | null;
  openPrimary?: (config: EngineConfig) => Promise<BrainEngine>;
  /** The selected brain id; default: the CLI's resolver. */
  brainId?: () => string;
  out?: (line: string) => void;
  err?: (line: string) => void;
  now?: () => Date;
}

const codeOf = (e: unknown): string => {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unknown';
};

async function openPostgres(config: EngineConfig): Promise<BrainEngine> {
  const engine = await constructEngine(config);
  await engine.connect(config);
  return engine;
}

/** Drops the triggers, function and side tables. Returns false, after saying what stays, when any could not be removed. */
async function cleanDatabase(config: EngineConfig, deps: EngineShadowDeps, out: (l: string) => void, err: (l: string) => void): Promise<boolean> {
  let engine: BrainEngine | null = null;
  let left = 'the writer triggers and the write capture';
  try {
    engine = await (deps.openPrimary ?? openPostgres)(config);
    const hooked = await dropWriterHooks(engine);
    if (hooked > 0) out(`Removed the writer triggers from ${hooked} brain tables.`);
    left = 'the write capture, which keeps copying changed page text into its side table,';
    const capture = await dropShadowCapture(engine);
    if (capture > 0) out(`Removed the write capture (${capture} triggers and its side tables).`);
    return true;
  } catch (e) {
    err(`engine shadow stop: ${left} could not be removed (${codeOf(e)}).`);
    err(isBrainBusy(e)
      ? 'Fix: the brain was busy. Run gbrain engine shadow stop again; what was already removed stays removed.'
      : 'Fix: run gbrain engine shadow stop again when the brain database is reachable and no older gbrain runs shadow mode on it.');
    return false;
  } finally {
    await engine?.disconnect().catch(() => undefined);
  }
}

/** Removes the brain's shadow folder. Returns false, after saying why, when it could not. */
function deleteFolder(dir: string, out: (l: string) => void, err: (l: string) => void): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dir);
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return true;
    err(`engine shadow stop: ${dir} could not be read (${codeOf(e)}), so it was not deleted.`);
    return false;
  }
  if (stat.isSymbolicLink()) {
    err(`engine shadow stop: ${dir} is a symbolic link to ${readlinkSync(dir)}, so nothing was deleted. Delete that folder yourself, then the link.`);
    return false;
  }
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    err(`engine shadow stop: ${dir} could not be fully deleted (${codeOf(e)}); a copy of page text may remain in it.`);
    err('Fix: make it writable by this user and close any older version still using it, then run gbrain engine shadow stop --delete again.');
    return false;
  }
  out(`Deleted ${dir}.`);
  return true;
}

export async function runEngineShadow(args: string[], deps: EngineShadowDeps = {}): Promise<number> {
  const out = deps.out ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const [sub, ...rest] = args;
  if (!sub || args.includes('--help') || args.includes('-h')) {
    out(HELP);
    return sub ? 0 : 1;
  }
  if (sub !== 'stop') return refuseRetiredEngineCommand('engine shadow', args, { out, err });
  if (rest.some((a) => a !== '--delete')) {
    err(`engine shadow stop: the only option is --delete.\n\n${HELP}`);
    return 2;
  }

  const { HOST_BRAIN_ID } = await import('../core/brain-registry.ts');
  const { brainRoutingArgs } = await import('../core/brain-resolver.ts');
  const selected = (deps.brainId ?? (() => brainRoutingArgs()[1] ?? 'unresolved'))();
  if (selected !== HOST_BRAIN_ID) {
    err(`engine shadow stop: shadow mode covered the host brain only, and this command selects the brain ${selected}, so nothing was changed. Run it without --brain and with GBRAIN_BRAIN_ID unset.`);
    return 2;
  }
  const file = deps.config ? null : loadConfig();
  const config = deps.config ? deps.config() : file && toEngineConfig(file);
  const key = config && shadowBrainKey(config);
  if (!config || !key) {
    err('engine shadow stop: no PGLite or Postgres brain is configured here, so there is nothing to clean up.');
    return 2;
  }

  const dir = shadowDirFor(key);
  const wasOn = markShadowOff(dir, (deps.now ?? (() => new Date()))());
  const databaseClean = key.startsWith('postgres-') ? await cleanDatabase(config, deps, out, err) : true;
  const folderClean = rest.includes('--delete') ? deleteFolder(dir, out, err) : true;
  if (databaseClean && folderClean) out(wasOn ? `Shadow mode is off for brain ${key}.` : `Shadow mode was already off for brain ${key}.`);
  return databaseClean && folderClean ? 0 : 1;
}
