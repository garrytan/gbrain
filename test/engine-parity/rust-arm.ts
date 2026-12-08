/**
 * The opt-in Rust arm of the parity suite.
 *
 * `GBRAIN_TEST_RUST_ARM=1` adds a Rust engine to every parity file's arms, loading the addon `bun run rust:build` wrote
 * (or the file GBRAIN_TEST_RUST_ENGINE_ADDON names). With the flag set and no addon the run fails: an arm that was asked for never skips.
 * Without the flag nothing here runs and the parity files compare PGLite (and Postgres) exactly as before.
 *
 * Future dates: the bun clock preload moves only the JavaScript clock; the Rust store and a served child read the real
 * clock. Run a future-date pass under libfaketime (`faketime -f '@2026-12-10 12:00:00' bun test ...`) so they share it.
 *
 * What the Rust arm owes each case:
 *  - A case that only calls members the store serves must return what PGLite returns, unless its row in
 *    `test/rust-expected-divergence/` names how it differs: Rust must still return a value, both answers must be equal
 *    after the row's normaliser, and the raw answers must still differ (when the case starts to match, the row must go).
 *  - A case that reaches a member or an option the Rust engine refuses must END on the typed `engine_capability_missing`
 *    refusal naming that capability. A refusal the case caught on the way to another outcome does not count.
 *  - A case with a `rustStop` pin must END on an Error with the pin's code whose message carries the pin, after calling
 *    every member in `methods`; it counts as stopped. Returning, or ending on a capability refusal, fails (harness.ts).
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { listenServed } from '../../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../../src/core/rust-engine/served/store-returning.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { RUST_ENGINE_MEMBERS } from '../../src/core/rust-engine/members.ts';
import { STORE_MEMBERS } from '../../src/core/rust-engine/store-members/index.ts';
import { openRustEngine, RustEngine } from '../../src/core/rust-engine.ts';
import { liftManagedHoldWhenRequested } from './rust-managed.ts';

export const RUST_ARM_FLAG = 'GBRAIN_TEST_RUST_ARM';

export function rustArmRequested(env: Record<string, string | undefined> = process.env): boolean {
  return env[RUST_ARM_FLAG] === '1';
}

/**
 * `GBRAIN_TEST_RUST_MU_ARM` runs the Rust arm as the `rust-mu` view: the same arm (backend `rust`) with multi-user mode on,
 * by one of the two routes the store resolves at open (interface I-0.v2). It implies the Rust arm.
 *  - `env` (and `1`, an alias): the harness sets `GBRAIN_RUST_MULTIUSER=1` inside the test process before the arm opens (the
 *    operator-env preload strips GBRAIN_* variables, so the switch cannot come from the caller's environment).
 *  - `config`: the environment variable stays unset, and on every fresh Rust brain the arm opens (the first open and each
 *    reset) the harness writes the brain's own config row `engine.rust.multiuser` = `true` through the typed `setConfig`, then
 *    disconnects and reconnects so the store resolves it at open.
 * With the flag unset nothing here or in the harness changes.
 */
export const RUST_MU_ARM_FLAG = 'GBRAIN_TEST_RUST_MU_ARM';
export type RustMuRoute = 'env' | 'config';

/** The route the flag names, or null when the view is off. An unknown value is an error: an arm that was asked for never silently runs as something else. */
export function rustMuRoute(env: Record<string, string | undefined> = process.env): RustMuRoute | null {
  const value = env[RUST_MU_ARM_FLAG];
  if (value === undefined || value === '' || value === '0') return null;
  if (value === '1' || value === 'env') return 'env';
  if (value === 'config') return 'config';
  throw new Error(`${RUST_MU_ARM_FLAG}=${value} is not a route; use env (or 1) or config`);
}

export function rustMuArmRequested(env: Record<string, string | undefined> = process.env): boolean {
  return rustMuRoute(env) !== null;
}

/** The brain's own config row of the multi-user switch (`gbrain_store::MULTIUSER_CONFIG_KEY`). */
export const RUST_MULTIUSER_CONFIG_KEY = 'engine.rust.multiuser';

/** What the store of an engine resolved for multi-user mode (`RustStore.multiuser`, the open info's `multiuser`). */
export type MuResolution = 'on' | 'off' | 'unexposed' | 'client' | 'closed';

/** What the store resolved: true or false, or undefined when the build does not expose it or no store is open here. (Kept for callers that only read it; the rust-mu arm itself requires it, assertRustMultiuserResolved.) */
export function resolvedMultiuser(engine: unknown): boolean | undefined {
  const r = rustMultiuserResolution(engine);
  return r === 'on' ? true : r === 'off' ? false : undefined;
}

export function rustMultiuserResolution(engine: unknown): MuResolution {
  const e = engine as { ownerRole?: unknown; openStoreIfOpen?: (member: string) => unknown; capabilities?: Set<string> };
  if (e.ownerRole === 'client') return 'client';
  // A served client (GBRAIN_TEST_RUST_SERVED) has no store; its capabilities mirror its server's hello, which lists
  // `multi_writer` exactly when the server's store resolved multi-user mode.
  if (e.capabilities instanceof Set && e.capabilities.has('served')) return e.capabilities.has('multi_writer') ? 'on' : 'off';
  const store = e.openStoreIfOpen?.('multiuserSwitch') as { multiuser?: unknown } | null | undefined;
  if (store === null || store === undefined) return 'closed';
  if (typeof store.multiuser !== 'boolean') return 'unexposed';
  return store.multiuser ? 'on' : 'off';
}

/**
 * Assert that the Rust brain `engine` runs in multi-user mode, on the `route` the `rust-mu` view turned it on by. A pass on the
 * view must prove the brain it ran on resolved the switch, so this FAILS when the store resolved it off, and when the build does
 * not expose the resolution at all (no notice-and-pass). A client engine (it reaches a brain another engine owns) has no store of
 * its own and is accepted: the owner's brain is the one that was checked. Call it on any brain a scenario opens itself (a child
 * process brain, a reopened brain) after it connected.
 */
export function assertRustMultiuserResolved(engine: unknown, route: RustMuRoute): void {
  const how = route === 'env' ? 'the environment variable GBRAIN_RUST_MULTIUSER=1' : `the config row ${RUST_MULTIUSER_CONFIG_KEY}`;
  switch (rustMultiuserResolution(engine)) {
    case 'on': case 'client': return;
    case 'off': throw new Error(`[rust-mu-${route}] the store did not resolve multi-user mode although the arm turned it on by ${how}`);
    case 'unexposed': throw new Error(`[rust-mu-${route}] this build does not expose the resolved multi-user switch (RustStore.multiuser), so a rust-mu pass would prove nothing; ${how} was set`);
    case 'closed': throw new Error(`[rust-mu-${route}] no open store to read the multi-user switch from; assert it after connect`);
  }
}

/**
 * Assert that the Rust brain `engine` keeps a commit log on the `rust-mu` view, which turns the sub-switch on
 * (GBRAIN_RUST_COMMIT_LOG=1) for the arm's lifetime: the open store must report `commitLog` and the engine must report the
 * capability `commit_log`. A row that needs the log (C22) would otherwise be refused `engine_capability_missing` at its first
 * member, or worse, pass on a brain that kept none. A client engine has no store of its own and is accepted (the owner was checked).
 */
export function assertRustCommitLogResolved(engine: unknown): void {
  const e = engine as { ownerRole?: unknown; capabilities?: ReadonlySet<string>; openStoreIfOpen?: (member: string) => unknown };
  if (e.ownerRole === 'client') return;
  const store = e.openStoreIfOpen?.('commitLogSwitch') as { commitLog?: unknown } | null | undefined;
  if (store === null || store === undefined) {
    // A served v3 client has no store of its own: the owner it reaches keeps the log, and the client reports the log's
    // capability only when that owner serves it (it is refused commit_log otherwise), so the capability is the proof here.
    if (e.capabilities?.has('served') === true) {
      if (e.capabilities.has('commit_log') !== true) throw new Error('[rust-mu] the served client does not report the capability commit_log: the owner it reaches keeps no commit log');
      return;
    }
    throw new Error('[rust-mu] no open store to read the commit log switch from; assert it after connect');
  }
  if (store.commitLog !== true) throw new Error('[rust-mu] the store keeps no commit log although the arm set GBRAIN_RUST_COMMIT_LOG=1 (the sub-switch is read only while the store is multi-user)');
  if (e.capabilities?.has('commit_log') !== true) throw new Error('[rust-mu] the engine does not report the capability commit_log although its store keeps a commit log');
}

/** The capability a member needs (its row in the member table), or null for a lifecycle member or an unknown name. */
export function rustMemberCapability(method: string): string | null {
  const cls = (RUST_ENGINE_MEMBERS as Record<string, string>)[method];
  return cls === undefined || cls === 'implemented' ? null : cls;
}

/** The capability the Rust engine refuses `method` with, or null when it serves it (the store, or the lifecycle). */
export function rustRefusal(method: string): string | null {
  return Object.hasOwn(STORE_MEMBERS, method) ? null : rustMemberCapability(method);
}

let addon: RustAddon | undefined;

/**
 * The addon file for the arm. bunfig.toml's operator-env preload strips GBRAIN_RUST_ENGINE_ADDON from a test run, so the
 * arm reads GBRAIN_TEST_RUST_ENGINE_ADDON, or else the file `bun run rust:build` writes under rust/target/addon.
 */
export function rustArmAddonPath(env: Record<string, string | undefined> = process.env): string {
  if (env.GBRAIN_TEST_RUST_ENGINE_ADDON) return env.GBRAIN_TEST_RUST_ENGINE_ADDON;
  const target = detectAddonTarget();
  return join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${target ?? 'unsupported'}.node`);
}

/** Loads the arm's addon, once; a missing addon fails the run (an arm that was asked for never skips). */
export async function loadRustArmAddon(): Promise<RustAddon> {
  const path = rustArmAddonPath();
  if (!existsSync(path)) throw new Error(`${RUST_ARM_FLAG}=1 needs the Rust addon, and ${path} does not exist; run bun run rust:build`);
  return (addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: path } }));
}

export interface RustBrainDir { engine: RustEngine; dir: string }

/** A Rust engine on a new brain directory, not connected. `loadRustArmAddon` has run. */
export function newRustBrain(): RustBrainDir {
  if (!addon) throw new Error('loadRustArmAddon has not run');
  // GBRAIN_TEST_RUST_MANAGED=1 lifts the managed_persistence hold on this engine only (rust-managed.ts).
  const engine = liftManagedHoldWhenRequested(openRustEngine({ addon, databasePath: mkdtempSync(join(tmpdir(), 'gbrain-rust-arm-')) }));
  return { engine, dir: engine.databasePath };
}

/** The parts of an engine the multi-user connect needs (a Rust engine, or a fake in a test). */
export interface MuConnectable {
  connect(config: never): Promise<void>;
  disconnect(): Promise<void>;
  setConfig(key: string, value: string): Promise<void>;
}

/**
 * Make `engine.connect` bring the engine up in multi-user mode by `route`, and prove it did. The `env` route needs nothing
 * before connect (the variable is set in the process). The `config` route seeds the brain's own config row first (connect,
 * setConfig through the typed member, disconnect), then connects again so the store resolves it at open. After the connect
 * the resolution is asserted; when it fails the engine is disconnected and `removeDir` removes the brain's directory before the
 * error reaches the caller, who has no other handle to clean up with. Every connect of the engine goes through this, so a spare
 * the scenario connects itself (`unconnectedEngine()`) is seeded and checked like the arm's own brain.
 */
export function installMuConnect(engine: MuConnectable, route: RustMuRoute, removeDir: () => void): void {
  const connect = engine.connect.bind(engine);
  engine.connect = async (config: never): Promise<void> => {
    try {
      await connect(config);
      if (route === 'config') {
        await engine.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
        await engine.disconnect();
        await connect(config);
      }
      assertRustMultiuserResolved(engine, route);
      assertRustCommitLogResolved(engine);
    } catch (error) {
      await engine.disconnect().catch(() => undefined);
      removeDir();
      throw error;
    }
  };
}

/**
 * A Rust engine on a new brain directory, connected. With a `route` (the `rust-mu` view) it runs in multi-user mode by that
 * route and the resolution is required (installMuConnect): a brain that did not resolve it is disconnected and removed before
 * the error is thrown. With GBRAIN_TEST_RUST_SERVED=1, the engine is a served client of that brain.
 */
export async function openRustBrain(route?: RustMuRoute): Promise<RustBrainDir> {
  await loadRustArmAddon();
  // The operator-env preload drops GBRAIN_ switches; the served arm sets the ones it needs from its GBRAIN_TEST_ flags,
  // before the owner opens (its election reads them).
  if (rustServedRequested()) process.env.GBRAIN_RUST_MULTIUSER = '1';
  const brain = rustServedRequested() ? newServedOwnerBrain() : newRustBrain();
  if (route !== undefined) installMuConnect(brain.engine as unknown as MuConnectable, route, () => removeBrainDir(brain.dir));
  await brain.engine.connect({ engine: 'pglite', database_path: brain.dir } as never);
  if (rustServedRequested()) return serveRustBrain(brain);
  return brain;
}

/**
 * The served variant of the Rust arm (`GBRAIN_TEST_RUST_SERVED=1`, which turns multi-user Rust on for the run, so the
 * owner reports `multi_writer` and answers transactions over the wire; serveRustBrain asserts both): the brain's owner
 * runs in this process with a loopback TLS listener (rust-engine/served/listener.ts) and an owner server token, and
 * the engine each case receives is a served client of it (rust-engine/served/engine.ts) that reaches it over protocol
 * v3. The same tally pins and divergence rows apply, so a case that answers differently served fails. Fixtures that
 * write the store directly (`openStore`) use the owner; every case member call goes over the wire.
 */
export const RUST_SERVED_FLAG = 'GBRAIN_TEST_RUST_SERVED';

export function rustServedRequested(env: Record<string, string | undefined> = process.env): boolean {
  return env[RUST_SERVED_FLAG] === '1';
}

let servedTls: { cert: Buffer; key: Buffer } | undefined;

/**
 * The arm's owner server token. The served arm must not write a token row or a config row into the brain each case
 * reads (token and config listings would then differ from PGLite), so the owner checks this one token through the
 * served/auth.ts `verify` and `ownerIds` seams, shaped as the real bearer check answers for an owner server token
 * (test/rust-served-cli.test.ts and test/rust-served-wire.test.ts cover the real token path).
 */
const SERVED_ARM_TOKEN = `gbrain_served_arm_${process.pid}`;
const SERVED_ARM_OWNER = { principal: { kind: 'legacy_token', id: 'served-arm' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };
/**
 * The owner tokens a served arm's server accepts: the arm's own, then one per peer the arm mints (openServedPeer). Each
 * peer token is its own owner principal (`served-arm-peer-<n>`), so its request ids and its transactions are its own.
 */
const servedArmTokens = new Map<string, string>([[SERVED_ARM_TOKEN, 'served-arm']]);
let servedPeerCount = 0;
/**
 * The member keys a case connected with (openServedMember). The real bearer check answers each one, read-only, so the
 * server builds the member's principal and record from the brain's own rows; the member wire is open for these keys alone.
 */
const servedArmMemberKeys = new Set<string>();

function newServedOwnerBrain(): RustBrainDir {
  if (!addon) throw new Error('loadRustArmAddon has not run');
  const engine = openRustEngine({ addon, databasePath: mkdtempSync(join(tmpdir(), 'gbrain-rust-arm-')), servedOptions: {
    verify: {
      verify: async (engine, token) => {
        const id = servedArmTokens.get(token);
        if (id !== undefined) return { ...SERVED_ARM_OWNER, principal: { kind: 'legacy_token', id } };
        if (!servedArmMemberKeys.has(token)) throw new Error('Invalid token');
        const { GBrainOAuthProvider } = await import('../../src/core/oauth-provider.ts');
        const { sqlQueryForEngine } = await import('../../src/core/sql-query.ts');
        return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), engine }).verifyAccessToken(token, { touch: false }) as never;
      },
      ownerIds: async () => new Set(servedArmTokens.values()),
      // Only a key a case connected with (openServedMember) reaches the member check: every arm token is an owner's.
      memberWire: () => true,
    },
  } });
  return { engine, dir: engine.databasePath };
}

/** A self-signed certificate for `localhost`, made once per process with openssl (test-only, never kept). */
function servedArmTls(): { cert: Buffer; key: Buffer } {
  if (servedTls) return servedTls;
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-served-tls-'));
  try {
    const run = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { stderr: 'pipe' });
    if (run.exitCode !== 0) throw new Error(`openssl could not make the served arm's test certificate: ${run.stderr.toString()}`);
    servedTls = { cert: readFileSync(join(dir, 'cert.pem')), key: readFileSync(join(dir, 'key.pem')) };
    return servedTls;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function serveRustBrain(owned: RustBrainDir): Promise<RustBrainDir> {
  const owner = owned.engine;
  const server = owner.ownerServer();
  if (!server?.attachServed) throw new Error('served arm: the Rust owner did not start with protocol v3');
  const tls = servedArmTls();
  const token = SERVED_ARM_TOKEN;
  const listener = await listenServed(server, { host: '127.0.0.1', port: 0, tls });
  const client = openRustEngine({ addon: addon!, databasePath: owned.dir, served: { url: `gbrain+tls://localhost:${listener.port}`, token, ca: tls.cert } });
  await client.connect({ engine: 'rust', database_path: owned.dir } as never);
  // Transactions over the wire need no switch: the multi-user owner reports multi_writer and so offers txn. A served arm
  // whose client could not open one would refuse every client transaction, so the arm fails here instead.
  const servedTxn = (servedConnectionOf(client) as { caps?: ReadonlySet<string> } | undefined)?.caps?.has('txn') === true;
  if (!owner.capabilities.has('multi_writer') || !client.capabilities.has('multi_writer') || !servedTxn) {
    await client.disconnect().catch(() => undefined); await listener.close(); await owner.disconnect();
    throw new Error(`served arm: transactions over the wire are off (owner multi_writer ${owner.capabilities.has('multi_writer')}, client multi_writer ${client.capabilities.has('multi_writer')}, txn ${servedTxn})`);
  }
  Object.defineProperty(client, 'openStore', { value: (member: string) => owner.openStore(member), configurable: true, writable: true });
  // The arm closes the server with the client (closeRustBrain); the client's own disconnect and reconnect stay its own.
  const peers: RustEngine[] = [];
  servedBehind.set(client, async () => {
    for (const peer of peers.splice(0)) await peer.disconnect().catch(() => undefined);
    await listener.close(); await owner.disconnect();
  });
  Object.defineProperty(client, SERVED_OWNER, { value: owner, configurable: true, enumerable: false });
  servedSinks.set(owner, wrapOwnerMembers(owner));
  Object.defineProperty(client, SERVED_PEER, { configurable: true, enumerable: false, value: async (): Promise<RustEngine> => {
    const peerToken = `${SERVED_ARM_TOKEN}_peer_${++servedPeerCount}`;
    servedArmTokens.set(peerToken, `served-arm-peer-${servedPeerCount}`);
    const peer = openRustEngine({ addon: addon!, databasePath: owned.dir, served: { url: `gbrain+tls://localhost:${listener.port}`, token: peerToken, ca: tls.cert } });
    await peer.connect({ engine: 'rust', database_path: owned.dir } as never);
    Object.defineProperty(peer, 'openStore', { value: (member: string) => owner.openStore(member), configurable: true, writable: true });
    peers.push(peer);
    return peer;
  } });
  Object.defineProperty(client, SERVED_MEMBER, { configurable: true, enumerable: false, value: async (key: string): Promise<RustEngine> => {
    servedArmMemberKeys.add(key);
    const member = openRustEngine({ addon: addon!, databasePath: owned.dir, served: { url: `gbrain+tls://localhost:${listener.port}`, token: key, ca: tls.cert } });
    await member.connect({ engine: 'rust', database_path: owned.dir } as never);
    peers.push(member);
    return member;
  } });
  Object.defineProperty(client, SERVED_PEER_CREDENTIALS, { configurable: true, enumerable: false, value: (): ServedPeerCredentials => {
    const peerToken = `${SERVED_ARM_TOKEN}_peer_${++servedPeerCount}`;
    servedArmTokens.set(peerToken, `served-arm-peer-${servedPeerCount}`);
    return { url: `gbrain+tls://localhost:${listener.port}`, token: peerToken, ca: tls.cert.toString('utf8') };
  } });
  return { engine: client, dir: owned.dir };
}

/** The server behind a served arm engine, closed after the engine (closeRustBrain). */
const servedBehind = new WeakMap<object, () => Promise<void>>();
/**
 * The owner engine behind a served arm engine (the same process), for test-only state a case sets on its engine. A symbol
 * property, not a side table, so the harness's recording proxy (which forwards property reads) finds it.
 */
const SERVED_OWNER: unique symbol = Symbol('gbrain.test.served-owner') as never;
/** The owner engine a served arm engine reaches, or undefined for any other engine. */
export function servedOwnerOf(engine: object): object | undefined { return (engine as Record<symbol, object | undefined>)[SERVED_OWNER]; }

/**
 * Take `capability` off a Rust arm engine as a case's premise ("an engine whose store does not report it"). On the served arm
 * the client's capabilities only mirror its owner's hello and every store call is answered by the owner, so the capability
 * comes off the owner too: taking it off the client alone builds a state no served client can reach.
 */
export function dropArmCapability(engine: object, capability: string): void {
  (engine as { capabilities: Set<string> }).capabilities.delete(capability);
  (servedOwnerOf(engine) as { capabilities?: Set<string> } | undefined)?.capabilities?.delete(capability);
}

const SERVED_PEER: unique symbol = Symbol('gbrain.test.served-peer') as never;
const SERVED_PEER_CREDENTIALS: unique symbol = Symbol('gbrain.test.served-peer-credentials') as never;
const SERVED_MEMBER: unique symbol = Symbol('gbrain.test.served-member') as never;

/** What another process needs to reach the served arm's brain server as its own served client: the URL, a fresh token, the CA. */
export interface ServedPeerCredentials { url: string; token: string; ca: string }

/**
 * Credentials for one more served client of the served arm's brain server, for a client in another process (C18's writer
 * processes): a fresh token the server admits like the arm's own. Undefined for any other engine.
 */
export function servedPeerCredentials(engine: object): ServedPeerCredentials | undefined {
  const mint = (engine as Record<symbol, (() => ServedPeerCredentials) | undefined>)[SERVED_PEER_CREDENTIALS];
  return mint ? mint() : undefined;
}

/** A served v3 client of a brain server, opened from its credentials (servedPeerCredentials) in another process. The caller disconnects it. */
export async function openServedClientAt(dir: string, served: ServedPeerCredentials): Promise<RustEngine> {
  const loaded = await loadRustArmAddon();
  const engine = openRustEngine({ addon: loaded, databasePath: dir, served: { url: served.url, token: served.token, ca: Buffer.from(served.ca, 'utf8') } });
  await engine.connect({ engine: 'rust', database_path: dir } as never);
  return engine;
}

/**
 * The members the served arm's owner engine runs for a case count as the case's calls: a remote whole operation (put_page
 * from an agent-facing caller, run_doctor) runs its members on the server, never on the client the case holds. The owner
 * engine's members are wrapped once (recording into the current case's sets), and each case names its sets
 * (recordServedCalls). A typed refusal an owner member raises for a caller in src/ outside the engine (a doctor check on
 * the server, which may catch it and carry on) counts as the case's refusal too, as on the embedded arm; a refusal of a
 * member call a client sent over the wire is the client's own (its recording engine keeps it), so it is not kept twice.
 */
/** True when a src/ file outside the engine called the refusing member (harness.ts caughtSite names a site for it). */
function calledFromSrc(error: unknown): boolean {
  return String((error as { stack?: unknown } | null)?.stack ?? '').split('\n').some(frame => {
    const file = /\/(src\/[^\s:()]+\.ts):\d+/.exec(frame)?.[1];
    return file !== undefined && !file.startsWith('src/core/rust-engine') && file !== 'src/core/ops/contract.ts' && file !== 'src/core/engine-capability-refusal.ts';
  });
}
type ServedSink = { current: Set<string> | null; refusals: unknown[] | null };
const servedSinks = new WeakMap<object, ServedSink>();
function wrapOwnerMembers(owner: RustEngine): ServedSink {
  const sink: ServedSink = { current: null, refusals: null };
  const record = owner as unknown as Record<string, unknown>;
  const keep = (error: unknown) => {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing' && calledFromSrc(error)) sink.refusals?.push(error);
    throw error;
  };
  for (const member of Object.keys(RUST_ENGINE_MEMBERS)) {
    const value = record[member];
    if (typeof value !== 'function') continue;
    Object.defineProperty(owner, member, { configurable: true, writable: true, enumerable: false, value: function (this: unknown, ...args: unknown[]) {
      sink.current?.add(member);
      let result: unknown;
      try { result = (value as (...a: unknown[]) => unknown).apply(this === undefined ? owner : this, args); } catch (error) { return keep(error); }
      return result instanceof Promise ? result.catch(keep) : result;
    } });
  }
  return sink;
}
/** Records into `calls` (and `refusals`) the members the served arm's server runs from now on (no-op for any other engine). */
export function recordServedCalls(engine: object, calls: Set<string>, refusals: unknown[]): void {
  const sink = servedSinks.get((engine as Record<symbol, object | undefined>)[SERVED_OWNER] ?? {});
  if (sink) { sink.current = calls; sink.refusals = refusals; }
}
/**
 * A second served client of the same brain server as the served arm engine `engine`: a new protocol v3 connection with
 * its own owner token (its own principal, request ids and transactions), for multi-client cases (multi-writer C21). It
 * closes with the arm (closeRustBrain). Undefined for any engine that is not a served arm engine.
 */
export async function openServedPeer(engine: object): Promise<RustEngine | undefined> {
  const mint = (engine as Record<symbol, (() => Promise<RustEngine>) | undefined>)[SERVED_PEER];
  return mint ? mint() : undefined;
}

/**
 * A served client of the same brain server as the served arm engine `engine`, connected with a member's own key `key`
 * (a key the case minted and bound to a member of the brain): every call it sends runs as that member, under the record
 * the server builds for the key, never under one the client sent. It closes with the arm (closeRustBrain). Undefined for
 * any engine that is not a served arm engine.
 */
export async function openServedMember(engine: object, key: string): Promise<RustEngine | undefined> {
  const connect = (engine as Record<symbol, ((key: string) => Promise<RustEngine>) | undefined>)[SERVED_MEMBER];
  return connect ? connect(key) : undefined;
}

/** Disconnects an arm engine and, for the served variant, the listener and owner behind it. */
export async function closeRustBrain(engine: { disconnect(): Promise<void> }): Promise<void> {
  try { await engine.disconnect(); } finally { await servedBehind.get(engine)?.(); }
}

/**
 * A second connected Rust engine on an existing brain directory. While the directory's first engine is open, connect
 * elects the first as the owner and this one becomes its client over the owner socket (test/rust-engine-store.test.ts,
 * "a second engine on an open brain directory becomes a client of the first"). The caller disconnects it and never removes
 * the directory.
 */
export async function openRustBrainAt(dir: string, route?: RustMuRoute): Promise<RustEngine> {
  const loaded = await loadRustArmAddon();
  const engine = openRustEngine({ addon: loaded, databasePath: dir });
  await engine.connect({ engine: 'pglite', database_path: dir } as never);
  if (route !== undefined) {
    // The brain was seeded by the arm that created it; a client reaches that owner, an owner resolves it from the brain itself.
    try { assertRustMultiuserResolved(engine, route); assertRustCommitLogResolved(engine); } catch (error) { await engine.disconnect().catch(() => undefined); throw error; }
  }
  return engine;
}

export function removeBrainDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

/** Fixture: register a source on the Rust brain (BrainEngine has no typed "create source"). */
export async function createRustSource(engine: unknown, id: string, config: Record<string, unknown>, localPath?: string, lastSyncAt?: string): Promise<void> {
  await (engine as RustEngine).openStore('createSource').brain.upsertSource({ id, name: id, config, local_path: localPath ?? null, ...(lastSyncAt ? { last_sync_at: lastSyncAt } : {}) });
}

/** Fixture: archive a source on the Rust brain (BrainEngine has no typed "archive source"). */
export async function archiveRustSource(engine: unknown, id: string): Promise<void> {
  await (engine as RustEngine).openStore('archiveSource').brain.setSourceArchived(id, true);
}

/** Fixture: put a whole op checkpoint row on the Rust brain (the identity-downgrade recorder writes it through executeRaw). */
export async function putRustOpCheckpointRow(engine: unknown, op: string, fingerprint: string, completedKeys: unknown[]): Promise<void> {
  await (engine as RustEngine).openStore('putOpCheckpointRow').brain.putOpCheckpointRow(op, fingerprint, completedKeys);
}

/** Fixture: a page's `deleted_at` as the Rust store keeps it (ISO with microseconds; the engine member hands back a Date). */
export async function rustPageDeletedAt(engine: unknown, sourceId: string, slug: string): Promise<string | null> {
  const row = await (engine as RustEngine).openStore('readPageOrigin').brain.readPageOrigin({ sourceId, slug }) as { deleted_at: string | null } | null;
  return row?.deleted_at ?? null;
}

/** Fixture: the Rust brain's access-rule store (the policy writes have no typed BrainEngine member). */
export function rustAccessBrain(engine: unknown) {
  return (engine as RustEngine).openStore('accessRules').brain;
}

/** Fixture: record a page purge on the Rust brain (the store's `page_purges` ledger has no typed BrainEngine writer). */
export async function recordRustPagePurge(engine: unknown, sourceId: string, hashes: string[], slug: string, requestId: string | null): Promise<void> {
  await (engine as RustEngine).openStore('recordPagePurge').brain.recordPagePurge(sourceId, hashes, slug, requestId);
}

/** A member the fixture seeds: an id, an optional email, a kind and groups, enabled unless `state` says otherwise. */
export interface MemberSeed { id: string; email?: string; kind?: 'person' | 'audience'; groups?: readonly string[]; state?: 'disabled' | 'removed' }

/** Fixture: seed an access member on the Rust brain through the store's typed member writes (BrainEngine has no typed member write here). */
export async function createRustMember(engine: unknown, seed: MemberSeed): Promise<void> {
  const brain = (engine as RustEngine).openStore('createMember').brain;
  await brain.insertAccessMember({ id: seed.id, displayName: null, email: seed.email ?? null, kind: seed.kind ?? 'person', groups: [...(seed.groups ?? [])] });
  if (seed.state === 'disabled') await brain.setAccessMemberDisabled(seed.id, true);
  if (seed.state === 'removed') await brain.tombstoneAccessMember(seed.id);
}

export interface DivergenceRow { file: string; name: string; normalizer: string; reason: string }

/**
 * What a divergence row may set aside, by name. The Rust arm accepts a differing answer only when both sides are equal
 * after the row's normaliser, so a row states exactly how the engines differ and nothing else.
 */
export const DIVERGENCE_NORMALIZERS: Record<string, (value: unknown) => unknown> = {
  // Keyword ranking is BM25 (design D5): scores differ and ties order differently. Set aside the score and the order
  // of the rows; the same pages must still be found.
  'ranking-order-and-score': (value) => {
    if (Array.isArray(value)) {
      const items = value.map((item) => DIVERGENCE_NORMALIZERS['ranking-order-and-score']!(item));
      return items.every((item) => item !== null && typeof item === 'object' && 'slug' in (item as object))
        ? [...items].sort((a, b) => String((a as { slug: unknown }).slug).localeCompare(String((b as { slug: unknown }).slug)))
        : items;
    }
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).filter(([key]) => key !== 'score').map(([key, item]) => [key, DIVERGENCE_NORMALIZERS['ranking-order-and-score']!(item)]));
    }
    return value;
  },
  // A guarded write under a source scope that is not JSON: Postgres raises 22P02 at the trigger's ::jsonb cast, Rust
  // refuses it as no source (managed_writer_guard:allowlist). Set aside which refusal; the write must still be refused.
  'scope-cast-refusal': (value) => {
    if (value === null || typeof value !== 'object' || !('refused' in value)) return value;
    const v = value as { refused: unknown };
    return { ...v, refused: v.refused === null ? null : 'refused' };
  },
  // GST-5166 on Rust (known gap, part 8): a slot ends at the next slotted value, not at a later unslotted transition, so
  // the end dates differ. Set aside the date of each end (a YYYY-MM-DD string); which stints end must still match.
  'slot-end-presence': (value): unknown => {
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return 'ended';
    if (Array.isArray(value)) return value.map((item) => DIVERGENCE_NORMALIZERS['slot-end-presence']!(item));
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, DIVERGENCE_NORMALIZERS['slot-end-presence']!(item)]));
    }
    return value;
  },
};

const DIVERGENCE_DIR = join(import.meta.dir, '..', 'rust-expected-divergence');

/**
 * The rows of every `test/rust-expected-divergence/<family>.tsv` (one file per family, so families never edit the same
 * file): `file<TAB>case name<TAB>normaliser<TAB>reason`; `#` starts a comment.
 */
export function readDivergences(dir = DIVERGENCE_DIR): DivergenceRow[] {
  return readdirSync(dir).filter((name) => name.endsWith('.tsv')).sort().flatMap((name) => {
    const path = join(dir, name);
    return readFileSync(path, 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#')).map((line) => {
      const [file, caseName, normalizer, reason] = line.split('\t');
      if (!file || !caseName || !normalizer || !reason) throw new Error(`${path}: a row needs file, case name, normaliser and reason, tab separated: ${line}`);
      return { file, name: caseName, normalizer, reason };
    });
  });
}
