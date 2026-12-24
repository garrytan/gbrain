/**
 * `gbrain context-reader`: answers page pointers on a PGLite brain while no gbrain server runs.
 *
 * OpenClaw starts a stdio MCP server only at a chat's first tool call, and a PGLite brain can be read only through the
 * process that has it open, so the first questions of a chat got no pointers. The GBrain plugin starts this process for
 * them (src/core/context/local-reader.ts). It binds the same socket a serve binds and nothing else.
 *
 * Nobody asked for this open, so it never creates, migrates or repairs a brain, and it opens only a folder a serve
 * vouched for (serve-brain-ref.ts). It stays closed while another gbrain process has or waits for the brain, and leaves
 * within a second when one asks (src/core/pglite-reader-turn.ts), after its last answer and that answer's statistics
 * are written. It ends with its parent: stdin is a pipe whose end is the parent's.
 */
import type { Server } from 'node:net';
import { dirname } from 'node:path';
import { loadConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import type { EngineConfig } from '../core/types.ts';
import { heldLockFor, pgliteLockDirFor } from '../core/pglite-lock.ts';
import { askedToLeave, READER_LEAVE_CAP_MS, someoneWaits } from '../core/pglite-reader-turn.ts';

const IDLE_MS = 10 * 60_000;
const ASK_POLL_MS = 100;

/** What the reader prints on stdout: one word its parent reads. */
export type ReaderReply = 'ready' | 'busy' | 'closed';
class StayClosed extends Error {
  constructor(readonly reply: Exclude<ReaderReply, 'ready'>, message: string) { super(message); }
}

type QuietOpen = { connectForRestore(config: EngineConfig, opts: { keepRepairEpisode: boolean }): Promise<void> };

/** Every reason not to open the brain that files alone can tell. */
async function assertMayOpen(cfg: GBrainConfig | null): Promise<string> {
  const dataDir = cfg?.engine === 'pglite' && typeof cfg.database_path === 'string' ? cfg.database_path.trim() : '';
  if (!dataDir) throw new StayClosed('closed', 'no PGLite brain is configured');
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

export async function runContextReader(reply: (word: ReaderReply) => Promise<void> = word => new Promise(done => { process.stdout.write(`${word}\n`, () => done()); })): Promise<number> {
  const leaving = Promise.withResolvers<string>();
  process.stdin.on('end', () => leaving.resolve('its parent ended')).on('close', () => leaving.resolve('its parent ended')).on('error', () => leaving.resolve('its parent ended')).resume();
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => leaving.resolve(signal));
  try {
    const cfg = loadConfig();
    const dataDir = await assertMayOpen(cfg);
    const { constructEngine } = await import('../core/engine-construct.ts');
    const { ONE_SHOT_READ_SHARED_BUFFERS } = await import('../core/engine-connect.ts');
    const { installPgliteCreateGuard } = await import('../core/pglite-create-guard.ts');
    const { servedBrainUnchanged } = await import('./serve-brain-ref.ts');
    const config = { ...toEngineConfig(cfg!), pglite_wal_repair: false, pglite_shared_buffers: ONE_SHOT_READ_SHARED_BUFFERS };
    const engine = await constructEngine(config);
    // Runs under the brain's lock, before anything is written: what the checks above saw must still hold, and a reader
    // that had to wait for the lock lets the others go first.
    const opening = performance.now();
    const removeGuard = installPgliteCreateGuard(canonical => {
      if (someoneWaits(canonical) || performance.now() - opening > 1_000) throw new StayClosed('busy', 'another gbrain process waits for the brain');
      if (!servedBrainUnchanged(canonical)) throw new StayClosed('closed', 'the brain was moved or replaced');
    });
    try { await (engine as unknown as QuietOpen).connectForRestore(config, { keepRepairEpisode: true }); } finally { removeGuard(); }
    let server: Server | null = null, close = (): void => {}, lastAsked = Date.now();
    const canonical = canonicalOf(dataDir), token = heldLockFor(dataDir)?.ownerToken ?? '';
    const poll = setInterval(() => {
      if (askedToLeave(canonical, token)) leaving.resolve('another gbrain process asked for the brain');
      else if (Date.now() - lastAsked > IDLE_MS) leaving.resolve('nobody asked for ten minutes');
    }, ASK_POLL_MS);
    try {
      const { hasPendingMigrations, schemaVersionSeen } = await import('../core/migrate-pending.ts');
      const { LATEST_SCHEMA_VERSION } = await import('../core/schema-migrations/latest.generated.ts');
      if (await hasPendingMigrations(engine) || schemaVersionSeen(engine) !== LATEST_SCHEMA_VERSION) throw new StayClosed('closed', 'the brain\'s schema is not the one this gbrain needs');
      const { resolveMcpStdioSourceScope } = await import('../mcp/server.ts');
      const { bindResolveIpcForServe } = await import('../mcp/resolve-ipc-binding.ts');
      const binding = await bindResolveIpcForServe(engine, (await resolveMcpStdioSourceScope(engine)).sourceId, undefined, { lean: true });
      ({ server, close } = { server: binding.server, close: binding.close });
      if (!server) throw new StayClosed('busy', 'the brain\'s socket is taken');
      server.on('connection', () => { lastAsked = Date.now(); });
      await reply('ready');
      process.stderr.write(`[context-reader] leaving: ${await leaving.promise}\n`);
    } finally {
      clearInterval(poll);
      setTimeout(() => process.exit(1), READER_LEAVE_CAP_MS);
      const answered = server ? new Promise<void>(resolve => { server!.on('close', () => resolve()); }) : undefined;
      close();
      await Promise.race([answered, Bun.sleep(1_000)]);
      await engine.disconnect();
    }
    return 0;
  } catch (error) {
    const closed = error instanceof StayClosed ? error : (error as { code?: string }).code === 'pglite_busy' ? new StayClosed('busy', 'another gbrain process has the brain') : null;
    await reply(closed?.reply ?? 'closed');
    process.stderr.write(`[context-reader] not started: ${(closed ?? error as Error).message.split('\n')[0]}\n`);
    return closed?.reply === 'busy' ? 75 : 1;
  }
}
