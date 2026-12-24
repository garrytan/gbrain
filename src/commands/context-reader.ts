/**
 * `gbrain context-reader`: answers page pointers on a PGLite brain while no gbrain server runs.
 *
 * OpenClaw starts a stdio MCP server only at a chat's first tool call, and a PGLite brain can be read only through the
 * process that has it open, so the first questions of a chat got no pointers. The GBrain plugin starts this process for
 * them (src/core/context/local-reader.ts). It binds the same socket a serve binds and answers only what a question
 * needs. Anything else (a compaction's banking with its paid extraction, a hook) finds nobody, as when no server runs.
 *
 * Nobody asked for this open, so it never creates, migrates or repairs a brain, and it opens only a folder a serve
 * vouched for (serve-brain-ref.ts). It stays closed while another gbrain process has or waits for the brain, and leaves
 * within a second when one asks (src/core/pglite-reader-turn.ts), after its last answer and that answer's statistics
 * are written. It ends with its parent: stdin is a pipe whose end is the parent's.
 */
import type { Server } from 'node:net';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveBrainId } from '../core/brain-resolver.ts';
import { loadConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import type { EngineConfig } from '../core/types.ts';
import type { IpcRequest } from '../core/context/resolve-ipc.ts';
import { brainFolder, heldLockFor, pgliteLockDirFor } from '../core/pglite-lock.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import { askedToLeave, READER_ANSWER_CAP_MS, READER_CLOSE_CAP_MS, someoneWaits } from '../core/pglite-reader-turn.ts';

const IDLE_MS = 10 * 60_000;
const ASK_POLL_MS = 100;

/** What the reader prints on stdout: one word its parent reads. */
export type ReaderReply = 'ready' | 'busy' | 'closed';
/** Page pointers, and the two session lookups that only read. */
const answers = (req: IpcRequest): boolean => {
  const { kind = 'resolve', coreOnly, manifestOnly, librarySlugsOnly } = req as { kind?: string; coreOnly?: boolean; manifestOnly?: boolean; librarySlugsOnly?: boolean };
  return kind === 'resolve' || (kind === 'context_pack' && (coreOnly === true || manifestOnly === true) && !librarySlugsOnly);
};
class StayClosed extends Error {
  constructor(readonly reply: Exclude<ReaderReply, 'ready'>, message: string) { super(message); }
}

type QuietOpen = { connectForRestore(config: EngineConfig, opts: { keepRepairEpisode: boolean }): Promise<void> };

/** Every reason not to open the brain that files alone can tell. */
async function assertMayOpen(cfg: GBrainConfig | null): Promise<string> {
  const dataDir = cfg?.engine === 'pglite' && typeof cfg.database_path === 'string' ? cfg.database_path.trim() : '';
  if (!dataDir) throw new StayClosed('closed', 'no PGLite brain is configured');
  if (resolveBrainId(null) !== 'host') throw new StayClosed('closed', 'gbrain\'s tools use a mounted brain here, and page pointers come from the host brain');
  const { probeStatus } = await import('../mcp/status-mode.ts');
  const { graduationHandoffRequested } = await import('../core/persistence/graduation-serve-guard.ts');
  const status = probeStatus();
  if (status) throw new StayClosed(status.reason === 'lock_held' ? 'busy' : 'closed', `the brain cannot be opened now (${status.reason})`);
  if (graduationHandoffRequested(cfg)) throw new StayClosed('busy', 'the brain is moving to Postgres');
  if (someoneWaits(canonicalOf(dataDir))) throw new StayClosed('busy', 'another gbrain process waits for the brain');
  const { servedBrainUnchanged } = await import('./serve-brain-ref.ts');
  if (!servedBrainUnchanged(dataDir)) throw new StayClosed('closed', 'no gbrain server has opened this brain since it was created, replaced or upgraded');
  return dataDir;
}
const canonicalOf = (dataDir: string): string => dirname(pgliteLockDirFor(dataDir));
/**
 * Files that tell whether another brain was copied over this one. PGLite never rewrites the version files; the control
 * file it writes at a close, or after more write log than this process makes (it then only ends early).
 */
function filesInPlace(canonical: string): string {
  return ['PG_VERSION', 'base/1/PG_VERSION', 'base/5/PG_VERSION', 'global/pg_control'].map(name => {
    try { const { ino, ctimeMs } = statSync(join(canonical, name)); return `${ino}:${ctimeMs}`; } catch { return 'gone'; }
  }).join(' ');
}

export async function runContextReader(reply: (word: ReaderReply) => Promise<void> = word => new Promise(done => { process.stdout.write(`${word}\n`, () => done()); })): Promise<number> {
  const leaving = Promise.withResolvers<string>();
  process.stdin.on('end', () => leaving.resolve('its parent ended')).on('close', () => leaving.resolve('its parent ended')).on('error', () => leaving.resolve('its parent ended')).resume();
  // A signal, or a log pipe that broke because the parent was killed, ends it the same way: it closes the brain first.
  registerSignalOwner('context-reader', signal => leaving.resolve(signal));
  process.on('SIGINT', () => leaving.resolve('SIGINT'));
  try {
    const cfg = loadConfig();
    const dataDir = await assertMayOpen(cfg);
    const { constructEngine } = await import('../core/engine-construct.ts');
    const { ONE_SHOT_READ_SHARED_BUFFERS } = await import('../core/engine-connect.ts');
    const { installPgliteCreateGuard } = await import('../core/pglite-create-guard.ts');
    const { servedBrainUnchanged } = await import('./serve-brain-ref.ts');
    // The configured path can start to lead somewhere else (a switched link), so the folder it names now is
    // the brain for all of this: the open, the lock, the socket and its secret.
    const canonical = canonicalOf(dataDir);
    const moved = (): boolean => { try { return canonicalOf(dataDir) !== canonical; } catch { return true; } };
    const fixed: GBrainConfig = { ...cfg!, database_path: canonical };
    const config = { ...toEngineConfig(fixed), pglite_wal_repair: false, pglite_shared_buffers: ONE_SHOT_READ_SHARED_BUFFERS };
    const engine = await constructEngine(config);
    // Runs under the brain's lock, before anything is written: what the checks above saw must still hold.
    let folder: string | undefined;
    const removeGuard = installPgliteCreateGuard(() => {
      if (someoneWaits(canonical)) throw new StayClosed('busy', 'another gbrain process waits for the brain');
      if (!servedBrainUnchanged(canonical)) throw new StayClosed('closed', 'the brain was moved or replaced');
      folder = brainFolder(canonical);
    });
    try { await (engine as unknown as QuietOpen).connectForRestore(config, { keepRepairEpisode: true }); } finally { removeGuard(); }
    let server: Server | null = null, close = (): void => {}, lastAsked = Date.now();
    const token = heldLockFor(canonical)?.ownerToken ?? '';
    // PGLite writes by path. Once the owner puts another brain in this place, one more write or a close would mix the old
    // brain into it, so the reader ends without either. That loses nothing but its last statistics.
    const placed = filesInPlace(canonical);
    const endIfReplaced = (): void => { if (brainFolder(canonical) !== folder || filesInPlace(canonical) !== placed) process.exit(1); };
    const poll = setInterval(() => {
      endIfReplaced();
      if (askedToLeave(canonical, token)) leaving.resolve('another gbrain process asked for the brain');
      else if (moved()) leaving.resolve('the configured path leads to another folder');
      else if (Date.now() - lastAsked > IDLE_MS) leaving.resolve('nobody asked for ten minutes');
    }, ASK_POLL_MS);
    try {
      const { hasPendingMigrations, schemaVersionSeen } = await import('../core/migrate-pending.ts');
      const { LATEST_SCHEMA_VERSION } = await import('../core/schema-migrations/latest.generated.ts');
      if (await hasPendingMigrations(engine) || schemaVersionSeen(engine) !== LATEST_SCHEMA_VERSION) throw new StayClosed('closed', 'the brain\'s schema is not the one this gbrain needs');
      const { resolveMcpStdioSourceScope } = await import('../mcp/server.ts');
      const { bindResolveIpcForServe } = await import('../mcp/resolve-ipc-binding.ts');
      const binding = await bindResolveIpcForServe(engine, (await resolveMcpStdioSourceScope(engine)).sourceId, undefined, { lean: true, config: fixed, accepts: req => { endIfReplaced(); return answers(req); } });
      ({ server, close } = { server: binding.server, close: binding.close });
      if (!server) throw new StayClosed('busy', 'the brain\'s socket is taken');
      server.on('connection', () => { lastAsked = Date.now(); });
      await reply('ready');
      process.stderr.write(`[context-reader] leaving: ${await leaving.promise}\n`);
    } finally {
      clearInterval(poll);
      const answered = server ? new Promise<void>(resolve => { server!.on('close', () => resolve()); }) : undefined;
      close();
      await Promise.race([answered, Bun.sleep(READER_ANSWER_CAP_MS)]);
      setTimeout(() => process.exit(1), READER_CLOSE_CAP_MS);
      endIfReplaced();
      const closing = setInterval(() => { if (brainFolder(canonical) !== folder) process.exit(1); }, 20);
      await engine.disconnect();
      clearInterval(closing);
    }
    return 0;
  } catch (error) {
    const closed = error instanceof StayClosed ? error : (error as { code?: string }).code === 'pglite_busy' ? new StayClosed('busy', 'another gbrain process has the brain') : null;
    await reply(closed?.reply ?? 'closed');
    process.stderr.write(`[context-reader] not started: ${(closed ?? error as Error).message.split('\n')[0]}\n`);
    return closed?.reply === 'busy' ? 75 : 1;
  }
}
