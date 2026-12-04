import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, fsyncSync, linkSync, unlinkSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';
import type { BrainEngine } from '../engine.ts';
import { configDir } from '../config.ts';
import { flushDirectory } from '../fs-durable.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { localWriterRegistrationPending } from './registration-pending.ts';
import { sha256 } from './digest.ts';
import type { Principal } from './model.ts';
import type { LocalGrant, LocalWriterRow } from '../engine-sql/persistence-state.ts';
import { acquireNativeLock } from './native-lock.ts';
import { engineKey } from '../engine-key.ts';
import { embeddedHostId, embeddedSettingsRecord, isEmbeddedEngine } from '../embedded-engine.ts';

export interface LocalRegistration { id: string; credential: string; lane: 'cli' | 'stdio'; }
export type { LocalGrant, LocalWriterRow };
/** What the local writer registration checks need from the engine: typed reads of the identity and the registration row, and the insert. */
export type LocalWriterEngine = Pick<BrainEngine, 'readPersistenceBrainId' | 'readLocalWriterRow' | 'insertLocalWriterRow'>;
export interface VerifiedLocalWriter { principal: Principal; grant: LocalGrant; remote: boolean; }
const verifiedLocalWriter = new AsyncLocalStorage<VerifiedLocalWriter>();
export function currentVerifiedLocalWriter(): VerifiedLocalWriter | undefined { return verifiedLocalWriter.getStore(); }
/** Only the server's credential verifier enters this context; wire data cannot set trust. */
export async function withVerifiedLocalRegistration<T>(engine: LocalWriterEngine, registration: LocalRegistration,
  run: (writer: VerifiedLocalWriter) => Promise<T>): Promise<T> {
  const writer = await verifyLocalWriter(engine, registration);
  return verifiedLocalWriter.run(writer, () => run(writer));
}
const registrationsFix = () => readFix('Lists this brain\'s local writer registrations with lane, grant and revocation state, read-only.',
  { argv: ['gbrain', 'auth', 'local-writer', 'list', '--json'] });
const doctorFix = (why: string) => readFix(why, { argv: ['gbrain', 'doctor', '--json'] });
function invalidIdentityFile(message: string, path: string, what: string): OperationError {
  return opError('writer_identity_invalid', message,
    `${path} is not a valid ${what} document, so gbrain cannot use it; nothing was changed. Do not delete or regenerate it to force progress: a new identity orphans the ownership and pending writes recorded for the old one. Show the user the path; restoring it from a backup is their decision.`,
    { fix: doctorFix('Checks this installation\'s persistence identity and owner state without changing anything.') });
}
const credentialMismatch = (path: string, id: string, lane: string) => opError('permission_denied', 'Local writer credential does not match this registration.',
  `The private credential in ${path} does not match registration ${id} in this brain's database (the file was copied from another brain or host, or the database was restored), so nothing was registered. Do not overwrite either side: show the user the path; moving the file aside and running gbrain auth local-writer register ${lane} for a new principal is their decision.`,
  { fix: registrationsFix() });
/**
 * Local writer registrations a serve could not write yet because an engine swap fences its Rust store, by brain id
 * (persistence/provider.ts `registerServeLocalWriters`). While a lane is listed, a caller of that lane whose credential
 * file or row is missing is told to retry (writer_registration_pending), never that it is unregistered or revoked.
 */
const pendingRegistrations = new Map<string, Set<'cli' | 'stdio'>>();
export function setLocalWriterRegistrationPending(brain: string, lane: 'cli' | 'stdio', pending: boolean): void {
  const lanes = pendingRegistrations.get(brain) ?? new Set<'cli' | 'stdio'>();
  if (pending) lanes.add(lane); else lanes.delete(lane);
  if (lanes.size > 0) pendingRegistrations.set(brain, lanes); else pendingRegistrations.delete(brain);
}
export function pendingLocalWriterLanes(brain: string): Array<'cli' | 'stdio'> { return [...(pendingRegistrations.get(brain) ?? [])].sort(); }
/**
 * Whether `lane`'s registration on this brain waits on an engine swap fence: in this process (the serve), or, for a
 * CLI-side Rust engine that reaches the serve as its owner client, in the serve, which reports the waiting lanes on its
 * persistence socket (`local_writers_pending`, persistence/ipc.ts). Read only when the file or row is missing, so a
 * registered writer never pays for it. A socket that does not answer, or answers for another brain, means not pending:
 * the caller keeps its old answer.
 */
async function registrationPending(engine: LocalWriterEngine, brain: () => Promise<string>, lane: 'cli' | 'stdio'): Promise<boolean> {
  if (pendingRegistrations.size > 0 && pendingRegistrations.get(await brain())?.has(lane)) return true;
  const client = engine as { kind?: unknown; ownerRole?: unknown; databasePath?: unknown };
  if (client.kind !== 'rust' || client.ownerRole !== 'client' || typeof client.databasePath !== 'string') return false;
  try {
    // Loaded only on this missing-registration path, so a registered writer never loads the owner probe.
    const { residentPersistenceSocketPath } = await import('./resident-owner.ts');
    const { requestPersistenceCapabilities } = await import('./ipc.ts');
    const socketPath = residentPersistenceSocketPath('rust', { engine: 'rust', database_path: client.databasePath });
    if (!socketPath) return false;
    const capability = await requestPersistenceCapabilities(socketPath, 1_000);
    return capability.brain_id.toLowerCase() === (await brain()).toLowerCase() && capability.local_writers_pending?.includes(lane) === true;
  } catch {
    return false;
  }
}
const replacementTaken = (id: string) => opError('permission_denied', 'The replacement local writer is already registered.',
  `The new id or credential minted to replace registration ${id} already belongs to a registration in this brain's database, so nothing changed: no registration was added or revoked and ${id} keeps its state. Run the replacement again; it mints a new id and credential.`,
  { fix: registrationsFix() });
const defaultGrant = (): LocalGrant => ({ sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: null });
export function persistenceHome(): string { return join(configDir(), 'persistence'); }

/** Exclusive create keeps simultaneous installations on one identity without replacing it. */
function privateJson<T>(path: string, create: () => T): T {
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as T;
  return publishPrivateJson(path, create());
}
/** Publishes `value` at `path` unless a file is there already; returns the file's document either way. */
function publishPrivateJson<T>(path: string, value: T): T {
  mkdirSync(persistenceHome(), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd);
    // Publish a fully flushed inode without replacing an existing identity.
    // O_EXCL on the final file alone exposes a partially written JSON document.
    try { linkSync(temporary, path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } finally { closeSync(fd); unlinkSync(temporary); }
}
/**
 * #6317 (I1): where a `host.json` was minted, recorded at mint time only so
 * doctor `host_identity_mismatch` can say which `HOME`/`GBRAIN_HOME` each of
 * two identities came from. Optional on the version-1 document (both readers
 * reject any other version, so the version never changes); a file minted
 * before this release reads as `minted_under: null`, reported as unknown.
 */
export interface HostIdentityMintedUnder extends Record<string, unknown> { home: string | null; gbrain_home: string | null; hostname: string; machine_id: string | null }
export interface HostIdentityFile { version: number; id: string; minted_under?: HostIdentityMintedUnder }
export interface LocalHostIdentity { id: string; path: string; persistence_home: string; minted_under: HostIdentityMintedUnder | null }
const MACHINE_ID_FILES = ['/etc/machine-id', '/var/lib/dbus/machine-id'];
/** The stable machine id of a Linux host (`/etc/machine-id`), or null where none is readable (containers, macOS). */
export function readMachineId(): string | null {
  for (const file of MACHINE_ID_FILES) {
    try { const text = readFileSync(file, 'utf8').trim(); if (/^[0-9a-f]{32}$/i.test(text)) return text.toLowerCase(); } catch { /* next candidate */ }
  }
  return null;
}
function mintedUnderNow(): HostIdentityMintedUnder {
  return { home: process.env.HOME ?? null, gbrain_home: process.env.GBRAIN_HOME ?? null, hostname: hostname(), machine_id: readMachineId() };
}
/**
 * The file identity `readHostIdentity` caches a validated document under: path, device, inode, mtime, ctime and
 * size, so an in-place edit, a rename over the path or another home all miss. Null when the file is absent;
 * undefined for any other stat error, which reads uncached so an unreadable file still fails as before.
 * File timestamps tick coarsely (a few ms on Linux), so a same-size rewrite inside one tick keeps every field:
 * a file modified less than HOST_IDENTITY_RACY_MS ago (or in the future) is read but not cached, as git treats
 * racily clean index entries.
 */
const HOST_IDENTITY_RACY_MS = 2000n;
function hostIdentityKey(path: string): { key: string; settled: boolean } | null | undefined {
  try {
    const stat = statSync(path, { bigint: true });
    const age = BigInt(Date.now()) - stat.mtimeNs / 1_000_000n;
    return { key: [path, stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join('\0'), settled: age >= HOST_IDENTITY_RACY_MS };
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined; }
}
let cachedHostIdentity: { key: string; value: HostIdentityFile } | undefined;
function readHostIdentity(path: string, create: boolean): HostIdentityFile | null {
  const key = hostIdentityKey(path);
  if (key?.settled && cachedHostIdentity?.key === key.key) return cachedHostIdentity.value;
  if (!create && (key === null || key === undefined && !existsSync(path))) return null;
  const value = privateJson<HostIdentityFile>(path, () => ({ version: 1, id: randomUUID(), minted_under: mintedUnderNow() }));
  if (value.version !== 1 || typeof value.id !== 'string') throw invalidIdentityFile('The local writer identity is invalid.', path, 'host identity');
  if (key?.settled) cachedHostIdentity = { key: key.key, value };
  return value;
}
export function localHostId(): string {
  return readHostIdentity(join(persistenceHome(), 'host.json'), true)!.id;
}
/** This process's host identity with its file path and mint metadata (minting the file when absent, as `localHostId` does). */
export function localHostIdentity(): LocalHostIdentity {
  const home = persistenceHome();
  const path = join(home, 'host.json');
  const value = readHostIdentity(path, true)!;
  const minted = value.minted_under;
  return { id: value.id, path, persistence_home: home,
    minted_under: minted && typeof minted === 'object' ? { home: minted.home ?? null, gbrain_home: minted.gbrain_home ?? null, hostname: String(minted.hostname ?? ''), machine_id: minted.machine_id ?? null } : null };
}
export function existingLocalHostId(): string | null {
  return readHostIdentity(join(persistenceHome(), 'host.json'), false)?.id ?? null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const settingsInvalid = (setting: string, why: string) => opError('engine_settings_invalid', `The ${setting} setting is invalid.`, `${why} Nothing was opened or registered.`);
/** Host ids given for an engine (`openEngine`'s `host.id`), keyed by the engine behind a transaction or view. */
const engineHostIds = new WeakMap<object, string>();
/** Records the host id `engine` claims and publishes under; `hostIdFor` answers it from then on and no host.json is read or minted for it. */
export function setEngineHostId(engine: object, id: string): void {
  if (typeof id !== 'string' || !UUID.test(id)) throw settingsInvalid('host.id', 'The persistence tables store host ids as uuid, so host.id must be a UUID.');
  engineHostIds.set(engineKey(engine), id.toLowerCase());
}
function givenHostId(engine: object): string | undefined {
  return engineHostIds.get(engineKey(engine)) ?? embeddedHostId(engine);
}
function engineHostMissing(): OperationError {
  return opError('engine_host_missing', 'This engine was opened from settings with no host identity.',
    'An engine opened with openEngine publishes and claims work only under the host id its host gave at open, and it never reads or mints host.json under the home directory, so nothing that needs a host identity ran. Reopen it with host.id set to a UUID.');
}
/**
 * The host id `engine` claims, publishes and owns worktrees under: the id it was opened with (`openEngine`'s `host.id`,
 * `setEngineHostId`), else this process's file identity `localHostId()`, exactly as before. An embedded engine with no
 * id refuses `engine_host_missing` and never mints a host.json. With no engine, the file identity.
 */
export function hostIdFor(engine?: object): string {
  if (!engine) return localHostId();
  const given = givenHostId(engine);
  if (given) return given;
  if (isEmbeddedEngine(engine)) throw engineHostMissing();
  return localHostId();
}
/** `hostIdFor` without minting: for an engine with no given id, the existing file identity or null (`existingLocalHostId()`). */
export function existingHostIdFor(engine?: object): string | null {
  if (!engine) return existingLocalHostId();
  const given = givenHostId(engine);
  if (given) return given;
  if (isEmbeddedEngine(engine)) throw engineHostMissing();
  return existingLocalHostId();
}
/** The `persistence_home` a consumer heartbeat row records for an identity given at open (no file behind it). */
export const EMBEDDED_PERSISTENCE_HOME = 'embedded';
/** True for a heartbeat `host_json_path` / `persistence_home` value that records an identity given at open, never a path. */
export function isEmbeddedIdentityValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith('embedded');
}
/**
 * The identity paths a consumer heartbeat row carries for `engine`: this process's host.json, its persistence home and
 * where it was minted; for an engine whose identity was given at open, the sentinel `embedded:<host-id>` and
 * `embedded` (no file exists, and none is minted).
 */
export function hostIdentityPathsFor(engine: object): { host_json_path: string; persistence_home: string; minted_under: Record<string, unknown> | null } {
  if (givenHostId(engine) || isEmbeddedEngine(engine)) return { host_json_path: `embedded:${hostIdFor(engine)}`, persistence_home: EMBEDDED_PERSISTENCE_HOME, minted_under: null };
  const id = localHostIdentity();
  return { host_json_path: id.path, persistence_home: id.persistence_home, minted_under: id.minted_under };
}
/**
 * GBRA-156: one operation invocation (a CLI shared operation, an MCP tool call) reads the brain identity and verifies each
 * local writer credential once for its pre-submission checks; `withRequestIdentityMemo` scopes those reads to that one
 * invocation, so the next request reads both again and a credential revoked in between is refused there. A locking
 * verification (`verifyLocalWriter(..., true)`) is never memoized, and the admission transaction keeps its own fence.
 */
const requestIdentity = new AsyncLocalStorage<{ reads: WeakMap<object, Map<string, Promise<unknown>>> }>();
export function withRequestIdentityMemo<T>(run: () => Promise<T>): Promise<T> {
  return requestIdentity.getStore() ? run() : requestIdentity.run({ reads: new WeakMap() }, run);
}
/** A registration, rotation or revocation inside the request: its later checks read again. */
export function forgetRequestIdentity(): void {
  const store = requestIdentity.getStore();
  if (store) store.reads = new WeakMap();
}
function requestMemo<T>(engine: object, key: string, read: () => Promise<T>): Promise<T> {
  const store = requestIdentity.getStore();
  if (!store) return read();
  let reads = store.reads.get(engine);
  if (!reads) store.reads.set(engine, reads = new Map());
  const held = reads.get(key);
  if (held) return held as Promise<T>;
  const value = read();
  reads.set(key, value);
  value.catch(() => { if (reads!.get(key) === value) reads!.delete(key); });
  return value;
}
function brainIdentity(engine: LocalWriterEngine): Promise<string> {
  return requestMemo(engine, 'brain', () => readBrainIdentity(engine));
}
/** The brain's persistence identity, through the typed member; a brain with no persistence row refuses writer_not_initialized. */
export async function readBrainIdentity(engine: Pick<BrainEngine, 'readPersistenceBrainId'>): Promise<string> {
  const brainId = await engine.readPersistenceBrainId();
  if (brainId === null) throw opError('writer_not_initialized', 'Persistence metadata has not been initialized.',
    'This brain\'s database has no persistence metadata row, which the schema migrations create, so no local writer can be registered or verified; nothing changed. Run gbrain doctor --json on the brain host; if it reports pending migrations, bring the schema current with gbrain apply-migrations, then run the command again.',
    { fix: doctorFix('Reports the schema version and any pending migrations of this brain, read-only.') });
  return brainId;
}
export async function registerLocalWriter(engine: BrainEngine, lane: 'cli' | 'stdio', grant = defaultGrant(), replace = false): Promise<LocalRegistration> {
  if (isEmbeddedEngine(engine)) {
    if (replace) throw new OperationError('writer_registration_required', 'A writer given at open is not replaced here.',
      'This engine was opened from settings, so its local writer is the value its host passed (settings.writer); gbrain never mints or rotates a credential file for it. Revoke the registration and reopen the engine with a new writer id and credential.');
    const local = embeddedLocalWriter(engine, lane);
    await registerLocalWriterValue(engine, local, grant);
    return local;
  }
  const brain = await brainIdentity(engine);
  const path = join(persistenceHome(), `${brain}.${lane}.json`);
  if (!replace) return (await ensureLocalWriterRow(engine, lane, grant, brain)).local;
  return withRegistrationLock(brain, lane, async () => {
    if (existsSync(path)) return rotateLocalWriter(engine, lane, grant, path);
    return (await ensureLocalWriterRow(engine, lane, grant, brain, true)).local;
  });
}

async function withRegistrationLock<T>(brain: string, lane: 'cli' | 'stdio', run: () => Promise<T>): Promise<T> {
  const lock = await acquireNativeLock(join(persistenceHome(), 'locks', `${brain}.${lane}.registration.lock`), { timeoutMs: 5000 });
  if (!lock) throw opError('writer_lock_unavailable', 'Local writer registration is busy.',
    `Another process held the ${lane} writer registration lock of this brain for 5 seconds while registering or replacing it, so nothing changed. Check the registrations with the command in fix, then run the registration again only if it is still needed.`,
    { fix: registrationsFix() });
  try { return await run(); } finally { await lock.release(); }
}
/** The registration of `lane`, minted first when it has no credential file; with the row it read (undefined when it inserted it). */
async function ensureLocalWriterRow(engine: BrainEngine, lane: 'cli' | 'stdio', grant: LocalGrant, brain: string, locked = false): Promise<{ local: LocalRegistration; existing?: LocalWriterRow }> {
  const path = join(persistenceHome(), `${brain}.${lane}.json`);
  if (!existsSync(path)) await (locked ? mintLocalWriter(engine, lane, grant, path) : withRegistrationLock(brain, lane, () => mintLocalWriter(engine, lane, grant, path)));
  const local = JSON.parse(readFileSync(path, 'utf8')) as LocalRegistration;
  if (local.lane !== lane || typeof local.credential !== 'string' || typeof local.id !== 'string') throw invalidIdentityFile('Local writer registration is invalid.', path, `${lane} writer registration`);
  const existing = await ensureRegistrationRow(engine, local, grant, () => credentialMismatch(path, local.id, lane));
  return { local, ...(existing ? { existing } : {}) };
}
/**
 * A first registration, under the registration lock: the row goes in before the credential file is published, so a
 * process that stops between the two leaves an unused row nobody holds a credential for, never a file that names a
 * missing row (that file reads as revoked). A file published meanwhile wins; the caller then checks its row.
 */
async function mintLocalWriter(engine: BrainEngine, lane: 'cli' | 'stdio', grant: LocalGrant, path: string): Promise<void> {
  if (existsSync(path)) return;
  const local: LocalRegistration = { id: randomUUID(), credential: randomBytes(32).toString('hex'), lane };
  await ensureRegistrationRow(engine, local, grant, () => credentialMismatch(path, local.id, lane));
  publishPrivateJson(path, local);
}
/**
 * Inserts `local`'s row unless it exists; a revoked row, or one with another lane or credential, refuses. Returns the row it
 * read (undefined when it inserted the registration). Two callers registering the same value at once both read no row and
 * both insert: the insert names no conflict target, because the loser can meet the winner's row on the credential hash's
 * unique index before the id's, and either conflict means the registration may already be there. The loser then reads the
 * row the winner wrote and checks it like any existing one; a credential registered under another id refuses.
 */
async function ensureRegistrationRow(engine: LocalWriterEngine, local: LocalRegistration, grant: LocalGrant, mismatch: () => OperationError): Promise<LocalWriterRow | undefined> {
  const read = () => engine.readLocalWriterRow(local.id);
  const check = (row: LocalWriterRow): LocalWriterRow => {
    if (row.revoked_at != null) throw new OperationError('permission_denied', 'This local writer registration was revoked.', 'Explicitly register a new writer to authorize future work.');
    if (row.lane !== local.lane || row.credential_hash !== sha256(local.credential)) throw mismatch();
    return row;
  };
  const existing = await read();
  // A registered writer is left as it is.
  if (existing) return check(existing);
  const inserted = await engine.insertLocalWriterRow({ id: local.id, lane: local.lane, credentialHash: sha256(local.credential), grant });
  // This request read the registration as missing; its later checks read it again either way.
  forgetRequestIdentity();
  if (inserted) return undefined;
  const raced = await read();
  if (!raced) throw opError('permission_denied', 'This local writer credential is registered under another id.',
    `The credential given for registration ${local.id} already belongs to another registration in this brain's database, so nothing was registered. A credential authorizes one registration: pass that registration's own id, or a new credential.`,
    { fix: registrationsFix() });
  return check(raced);
}
/**
 * Registers a local writer whose credential the host holds as a value: the row in `persistence_local_writers` and no
 * file. Idempotent; a different credential or lane under the same id refuses `permission_denied`, and a revoked
 * registration is never replaced. `openEngine` records `settings.writer` so that engine's writes use it; nothing an
 * MCP or HTTP caller sends reaches this function.
 */
export async function registerLocalWriterValue(engine: LocalWriterEngine, local: LocalRegistration, grant: LocalGrant = defaultGrant()): Promise<void> {
  assertLocalWriterValue(local);
  await ensureRegistrationRow(engine, local, grant, () => opError('permission_denied', 'Local writer credential does not match this registration.',
    `Registration ${local.id} exists in this brain's database with another credential or lane, so nothing was registered. Pass that registration's own credential and lane, or register a new id.`,
    { fix: registrationsFix() }));
}
/** A writer value is a UUID id, a credential of at least 32 characters and a lane, cli or stdio. */
export function assertLocalWriterValue(local: LocalRegistration): void {
  if (!local || typeof local.id !== 'string' || !UUID.test(local.id)) throw settingsInvalid('writer.id', 'A local writer id is a UUID.');
  if (typeof local.credential !== 'string' || local.credential.length < 32) throw settingsInvalid('writer.credential', 'A local writer credential is a string of at least 32 characters.');
  if (local.lane !== 'cli' && local.lane !== 'stdio') throw settingsInvalid('writer.lane', 'A local writer lane is cli or stdio.');
}
/** The writer an embedded engine was opened with, for `lane`; never a credential file. */
function embeddedLocalWriter(engine: object, lane: 'cli' | 'stdio'): LocalRegistration {
  const writer = embeddedSettingsRecord(engine)?.writer;
  if (!writer || writer.lane !== lane) throw new OperationError('writer_registration_required', `This engine was opened from settings with no ${lane} writer.`,
    `An engine opened with openEngine never reads a credential file from the home directory; its unauthenticated writes use the writer its host passed (settings.writer with lane ${lane}). Reopen it with that writer, or call with an authenticated principal.`);
  return { id: writer.id, credential: writer.credential, lane: writer.lane };
}
/**
 * #6712 PR 4b: `registerLocalWriter(engine, lane)` and `withVerifiedLocalRegistration` in one read of the registration:
 * the row the registration check read also verifies it (a row it had to insert is verified by a fresh read). `brainId` is
 * the persistence identity when the caller read it already.
 */
export async function withRegisteredLocalWriter<T>(engine: BrainEngine, lane: 'cli' | 'stdio', run: (writer: VerifiedLocalWriter) => Promise<T>, brainId?: string): Promise<T> {
  if (isEmbeddedEngine(engine)) {
    const local = await registerLocalWriter(engine, lane);
    return withVerifiedLocalRegistration(engine, local, run);
  }
  const brain = brainId ?? await brainIdentity(engine);
  const { local, existing } = await ensureLocalWriterRow(engine, lane, defaultGrant(), brain);
  const writer = existing ? verifiedFromRow(local, existing) : await verifyLocalWriter(engine, local);
  return verifiedLocalWriter.run(writer, () => registeredRow.run({ id: local.id, row: existing }, () => run(writer)));
}
/** The row `withRegisteredLocalWriter` read: it answers the next plain read of that writer's row inside `run`, once. */
const registeredRow = new AsyncLocalStorage<{ id: string; row?: LocalWriterRow }>();
export function takeRegisteredWriterRow(id: string): LocalWriterRow | undefined {
  const seed = registeredRow.getStore();
  if (seed?.id !== id || !seed.row) return undefined;
  const { row } = seed;
  seed.row = undefined;
  return row;
}

/** Commit replacement and revocation together, then atomically publish the private credential. */
async function rotateLocalWriter(engine: BrainEngine, lane: 'cli' | 'stdio', grant: LocalGrant, path: string): Promise<LocalRegistration> {
  const old = JSON.parse(readFileSync(path, 'utf8')) as LocalRegistration;
  // The id must be a UUID before anything is staged: PostgreSQL would reject it at the uuid cast, while Rust would read
  // no row and rotate, leaving the file's registration (if any) active.
  if (old.lane !== lane || typeof old.id !== 'string' || !UUID.test(old.id) || typeof old.credential !== 'string') {
    throw invalidIdentityFile('Local writer registration is invalid.', path, `${lane} writer registration`);
  }
  const next: LocalRegistration = { id: randomUUID(), credential: randomBytes(32).toString('hex'), lane };
  const pending = `${path}.pending.${next.id}`;
  const fd = openSync(pending, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(next)); fsyncSync(fd); } finally { closeSync(fd); }
  flushDirectory(persistenceHome());
  let durable = false;
  try {
    await engine.transaction(async tx => {
      const prior = await tx.readLocalWriterRow(old.id, { lock: 'update' });
      if (prior && (prior.lane !== lane || prior.credential_hash !== sha256(old.credential))) {
        throw credentialMismatch(path, old.id, lane);
      }
      if (!await tx.insertLocalWriterRow({ id: next.id, lane, credentialHash: sha256(next.credential), grant })) throw replacementTaken(old.id);
      await tx.revokeLocalWriterRow(old.id);
    });
    forgetRequestIdentity();
    durable = true;
    linkSync(path, `${path}.revoked.${next.id}`);
    renameSync(pending, path); // readers always see one complete credential document
    flushDirectory(persistenceHome());
    return next;
  } catch (error) {
    if (!durable) unlinkSync(pending);
    else throw new OperationError('writer_identity_publish_failed', 'The replacement writer is durable but its credential file could not be published.',
      `Inspect the preserved private registration files in ${persistenceHome()} before retrying replacement.`);
    throw error;
  }
}
export async function readLocalWriter(engine: LocalWriterEngine, lane: 'cli' | 'stdio'): Promise<LocalRegistration> {
  if (isEmbeddedEngine(engine)) {
    const local = embeddedLocalWriter(engine, lane);
    await registerLocalWriterValue(engine, local);
    await verifyLocalWriter(engine, local);
    return local;
  }
  const brain = await brainIdentity(engine);
  const path = join(persistenceHome(), `${brain}.${lane}.json`);
  if (!existsSync(path)) {
    if (await registrationPending(engine, () => Promise.resolve(brain), lane)) throw localWriterRegistrationPending(lane);
    throw new OperationError('writer_registration_required', 'This installation has no local writer registration.', 'Register it locally, or use authenticated HTTP access.');
  }
  const local = JSON.parse(readFileSync(path, 'utf8')) as LocalRegistration;
  await verifyLocalWriter(engine, local);
  return local;
}
export async function verifyLocalWriter(engine: LocalWriterEngine, local: LocalRegistration, lock = false): Promise<{ principal: Principal; grant: LocalGrant; remote: boolean }> {
  const read = () => engine.readLocalWriterRow(local.id, { lock });
  const row = lock ? await read() : await requestMemo(engine, `writer:${local.id}`, read);
  if (!row && await registrationPending(engine, () => brainIdentity(engine), local.lane)) throw localWriterRegistrationPending(local.lane);
  return verifiedFromRow(local, row);
}
function verifiedFromRow(local: LocalRegistration, row: LocalWriterRow | undefined): { principal: Principal; grant: LocalGrant; remote: boolean } {
  const actual = Buffer.from(sha256(local.credential));
  const expected = Buffer.from(row?.credential_hash ?? '');
  if (!row || row.revoked_at != null || row.lane !== local.lane || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw opError('permission_denied', 'Local writer registration is unavailable or revoked.',
      `Local ${local.lane} writer registration ${local.id} is missing from this brain's database, revoked, or holds a different credential, so this caller is not authorized and nothing ran. Review it with the command in fix; replacing a revoked registration (gbrain auth local-writer register ${local.lane} --replace with the complete intended grant) is the user's decision.`,
      { fix: registrationsFix() });
  }
  return { principal: { kind: row.lane === 'cli' ? 'local_cli' : 'local_stdio', id: local.id }, grant: row.grant_ceiling, remote: row.lane !== 'cli' };
}
export async function revokeLocalWriter(engine: BrainEngine, id: string): Promise<boolean> {
  forgetRequestIdentity();
  return engine.revokeLocalWriterRow(id);
}
