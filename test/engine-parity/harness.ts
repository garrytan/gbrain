/**
 * BrainEngine parity harness: one scenario, every engine arm, same answer.
 *
 * `parityArms(testBackends())` opens one engine per selected backend:
 * PGLite on every run, Postgres too when DATABASE_URL is set, and the Rust
 * engine last when GBRAIN_TEST_RUST_ARM=1 (rust-arm.ts says what it owes
 * each case). The Rust arm slots into `openArm()`/`resetArm()` (the
 * exhaustive switch below): no parity case changes.
 *
 * `const { parityTest } = parityArms(testBackends());` then
 * `parityTest(name, { methods }, scenario)` runs `scenario` on each arm in
 * turn, from a reset brain, and then:
 *   1. fails when a method named in `methods` was not called on the engine
 *      handle (a coverage declaration has to be backed by a real call);
 *   2. fails when two arms returned different observables (`toEqual`).
 * Scenarios assert engine-independent expectations inline and return only
 * stable, comparable data (no timestamps, no generated ids unless reset
 * makes them deterministic). Assertions go through typed BrainEngine
 * methods, never `executeRaw` (D18: the Rust engine has no SQL dialect).
 *
 * A case that needs a capability some arm lacks declares `requires`
 * (arm-capabilities.ts): raw SQL runs on the SQL arms and must be refused by
 * the Rust arm; the Postgres-only schema migration lock runs on Postgres only.
 *
 * A multi-writer conformance case declares `mwCase: 'Cnn'` (a string literal, read statically by coverage.ts too) and takes
 * no `requires`: its row in multi-writer-cases.ts says per arm whether it runs, is n/a or is pending, and a `runs` cell is
 * held to strict acceptance (`checkMwArm`). The Rust arm has two labels, `rust` and, with GBRAIN_TEST_RUST_MU_ARM=1, `rust-mu`
 * (the same arm with the multi-user switch on). A process started with GBRAIN_RUST_MULTIUSER=1 (the self-check lane) labels it
 * `rust-mu-ambient`, which reads the `rust-mu` cell.
 *
 * `methods` is read statically by `test/engine-parity/coverage.ts` to build
 * `test/engine-parity/coverage.tsv`, so it must be an array literal of
 * string literals.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { enableBeliefLedger } from '../../src/core/belief/coverage.ts';
import type { EngineConfig } from '../../src/core/types.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { resetPgliteState, truncateCascade } from '../helpers/reset-pglite.ts';
import { WRITE_GATE_SCAN_BASELINE_KEY } from '../../src/core/write-gate-schema.ts';
import * as persistenceService from '../../src/core/persistence/service.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import type { TestBackend } from '../helpers/test-backends.ts';
import { armHas, isCapabilityRefusal, missingCapability, type EngineCapability, type ParityArmName } from './arm-capabilities.ts';
import type { MwCase, MwCaseId } from './multi-writer-cases.ts';
import { mwEntry } from './multi-writer-entries.ts';
import { appendLedger, cellArm, type LedgerArm, type LedgerLine } from './multi-writer-ledger.ts';
import { checkRustTally } from './rust-tally.ts';
import * as engineCapabilitiesNamespace from '../../src/core/engine-capabilities.ts';
const engineCapabilitiesModule = engineCapabilitiesNamespace as unknown as Record<string, unknown>;
import { itemSetHash } from '../../src/core/generations/publish.ts';
import { IDENTITY_DOWNGRADE_OP } from '../../src/core/persistence/sync-status-sql.ts';
import { OWNER_IPC_REMOTE_DENY } from '../../src/core/rust-engine/owner-ipc/routes.ts';
import {
  archiveRustSource, closeRustBrain, createRustSource, newRustBrain, putRustOpCheckpointRow, rustPageDeletedAt, rustAccessBrain, openRustBrain, DIVERGENCE_NORMALIZERS, readDivergences, removeBrainDir, rustArmRequested, rustMemberCapability, rustRefusal, type DivergenceRow, createRustMember, type MemberSeed, rustMuRoute, rustServedRequested, openRustBrainAt, installMuConnect, type MuConnectable, type RustMuRoute,
  openServedPeer, assertRustCommitLogResolved, assertRustMultiuserResolved, recordServedCalls,
} from './rust-arm.ts';
import { isEngineMember, readStopPins, refusalFacts, rustServes, rustServesCapability, setupRefusalStep, setupStep, today, type StopPin } from './rust-refusals.ts';

/** The backends a parity arm can run on: the SQL ones every suite selects, and the opt-in Rust engine. */
export type ParityBackend = TestBackend | 'rust';

/** A callable BrainEngine member name. */
export type EngineMethod = {
  [K in keyof BrainEngine]-?: NonNullable<BrainEngine[K]> extends (...args: never[]) => unknown ? K : never;
}[keyof BrainEngine];

export interface ParityArm {
  backend: ParityBackend;
  engine: BrainEngine;
  close: () => Promise<void>;
  /** Build a second, not yet connected engine of this arm and the config `connect` takes. */
  unconnected: () => { engine: BrainEngine; config: EngineConfig };
  /** The `rust-mu` route this Rust arm was opened by (a reset reopens by the same route). */
  muRoute?: RustMuRoute;
  /** Connect a second engine on the same brain as `engine` (absent: the arm cannot, as PGLite). */
  sameBrain?: () => Promise<BrainEngine>;
}

/** Per-case facilities beyond the arm's engine. */
export interface ParityContext {
  /**
   * A second engine of the case's arm, not connected yet, with the config to
   * connect it (PGLite: a new in-memory brain; Postgres: the arm's database).
   * Calls on it count toward `methods`. The harness disconnects it after the
   * case, so lifecycle cases (connect, disconnect) never touch the shared arm.
   */
  unconnectedEngine(): { engine: BrainEngine; config: EngineConfig };
  /**
   * A second CONNECTED engine on the same brain as the arm's engine. Postgres: a new PostgresEngine instance pool on the arm's
   * database. Rust: a second RustEngine on the same brain directory, which becomes an owner-socket client of the first. PGLite
   * is one connection: this throws `same_brain_unavailable` (a case that needs it is `n/a` there). Calls on it count toward
   * `methods`; the harness disconnects it when the case ends.
   */
  sameBrainEngine(): Promise<BrainEngine>;
  /**
   * On the served Rust arm (GBRAIN_TEST_RUST_SERVED): a second served client of the same brain server, with its own token
   * (rust-arm.ts openServedPeer), for cases about two protocol v3 connections (multi-writer C21). Every other arm throws
   * `served_peer_unavailable` (a case that needs it is `n/a` there). Calls on it count toward `methods`.
   */
  servedPeerEngine(): Promise<BrainEngine>;
}

export interface ParityCaseOpts {
  /** BrainEngine methods this case covers. Each must be called on every arm. */
  methods: readonly EngineMethod[];
  /**
   * A capability the scenario needs (test/engine-parity/arm-capabilities.ts).
   * Arms with it run the scenario and compare answers. On an arm without it,
   * a `refuses` capability means the scenario must throw the typed
   * `engine_capability_missing` refusal, and an `n/a` capability skips the arm.
   */
  requires?: EngineCapability;
  /**
   * A named stop on the Rust arm: the scenario there ends on an error with this `code` that is not a capability
   * refusal (a refusal the store answers by design until a member lands elsewhere). The error must be an Error whose
   * message carries `pin`, which says why, who owns the gap and how to unpin it, and every member in `methods` must
   * have been called first. Counted as stopped. With a pin, the named stop is the only Rust outcome accepted: a case
   * that returns, or ends on a capability refusal, fails until the pin is removed. The SQL arms still compare.
   * One rule for a known Rust stop: a capability refusal uses the in-test pin (assert the refusal, rethrow it; the
   * sweep-reads case is the example); any other refusal code uses `rustStop`. There is no third form.
   */
  rustStop?: { code: string; pin: string };
  /**
   * Rust only: the case ends write_pending because the coordinator refused one typed capability inside the write and
   * released it to queued (the scenario sees no refusal to throw). It counts as stopped only while the case recorded
   * exactly this refusal and nothing else: every refusal it recorded (at least one) names `capability`, and `member` as
   * the refusal names it (`member=<member> capability=...`), and has `frame` in its stack when given; the terminal outcome
   * is the write_pending result itself (an error with that code, or an assertion rendering `code: "write_pending"`), not
   * another failure that mentions the word. `due` is an ISO date (YYYY-MM-DD) and the pin fails once it has passed. Any other
   * outcome fails and says to update or remove the pin; `site`, `owner` and `due` name the code and the lane whose fix
   * removes it. PGLite and Postgres ignore it.
   */
  rustPendingStop?: { capability: string; member: string; site: string; frame?: string; owner: string; due: string };
  /**
   * Rust only, and only while the Rust store runs multi-user (`rustArmMultiuser() !== 'off'`: either rust-mu route, or a lane
   * that started with the switch on): the case ends on a refusal the multi-user session gate gives by design until its owner's
   * work lands (the case's key is bound to a member that is not the owner, refused `permission_denied` on the served front with the session text). On such a run the scenario must end on
   * a `MultiuserStopError` (the scenario calls `stopOnMemberKeyRefusal` where it sees the refusal) carrying exactly this `code`
   * and `message`, and `noEffect` (when given) must then find that nothing the case would have written exists. The case counts
   * as a known gap of the multi-user run (never as equal), and the pin FAILS when the case does not stop that way (it flips
   * back when keys open: remove the pin) or its `due` date has passed. With the switch off the option does nothing at all.
   * Use `MEMBER_KEY_SERVED_STOP()` for the pin a member-bound fixture key needs on the served arm. A pin with `served: true` is armed only
   * on the served arm (GBRAIN_TEST_RUST_SERVED=1) and one with `served: false` only off it, while the store is multi-user: elsewhere
   * the case runs and compares as before.
   */
  rustMultiuserStop?: { code: string; message: string; owner: string; due: string; noEffect?: (engine: BrainEngine) => Promise<void>; served?: boolean };
  /**
   * A multi-writer conformance case id (`'C04'`, a string literal: coverage.ts reads it statically). The case's row in
   * multi-writer-cases.ts decides per arm whether it runs, is n/a or pending; a `runs` cell is held to strict acceptance
   * (checkMwArm) and the case writes one line per arm to the GBRAIN_TEST_MW_LEDGER ledger. Takes no `requires`.
   */
  mwCase?: MwCaseId | `${MwCaseId}.${string}`;
  /**
   * Served Rust route only: members of `methods` this case reaches in process but not on a served route, because a remote
   * deny pinned for this case (a `member@file` row of test/rust-stop-pins/ naming an OWNER_IPC_REMOTE_DENY member) ends
   * that step there. They are exempt from the called check on a served route only, and only while such a pin is armed.
   */
  servedSkips?: readonly EngineMethod[];
  timeout?: number;
}

export type ParityScenario<T> = (engine: BrainEngine, backend: ParityBackend, ctx: ParityContext) => Promise<T>;

function assertNever(value: never): never {
  throw new Error(`engine-parity: unhandled test backend ${String(value)}`);
}

/**
 * Which multi-user route this process runs the Rust arm by: `off` (plain `rust`), `env` (`rust-mu-env`: the harness set
 * GBRAIN_RUST_MULTIUSER=1 in the process) or `config` (`rust-mu-config`: the environment variable is unset and each brain
 * carries the config row `engine.rust.multiuser`). A scenario that must know which route it runs under reads this, never the
 * environment variable, which the config route leaves unset.
 */
export function rustMultiuserView(env: Record<string, string | undefined> = process.env): 'off' | 'env' | 'config' {
  return rustMuRoute(env) ?? 'off';
}

/**
 * Whether this process was started with the multi-user switch already on (`GBRAIN_RUST_MULTIUSER=1` visible to it when the
 * harness loaded, before any arm set it): a lane that runs the whole suite in multi-user mode (for example with
 * GBRAIN_TEST_KEEP_AMBIENT_ENV=1). Read once at load, so the rust-mu view setting the variable later never counts.
 */
const AMBIENT_MULTIUSER = process.env.GBRAIN_RUST_MULTIUSER === '1';

/**
 * The multi-user mode a Rust brain on this arm must resolve: the rust-mu view's route, else `ambient` when the process
 * started with the switch on, else `off`. A scenario that checks or depends on the store's mode reads this.
 */
export function rustArmMultiuser(env: Record<string, string | undefined> = process.env, ambient = AMBIENT_MULTIUSER): 'off' | 'env' | 'config' | 'ambient' {
  const view = rustMultiuserView(env);
  return view !== 'off' ? view : ambient ? 'ambient' : 'off';
}

/**
 * How this process turns multi-user mode on for the Rust brains a scenario opens itself: `env` (GBRAIN_RUST_MULTIUSER=1, set
 * by the rust-mu env route or present when the process started, the ambient lane), `config` (the brain's config row) or `off`.
 * A scenario that opens its own owner or second opener and asserts the mode it resolved passes this route.
 */
export function rustMultiuserSwitch(env: Record<string, string | undefined> = process.env, ambient = AMBIENT_MULTIUSER): 'off' | 'env' | 'config' {
  const mode = rustArmMultiuser(env, ambient);
  return mode === 'ambient' ? 'env' : mode;
}

/**
 * The mode check for one Rust brain: null when the store resolved what the arm runs (`mode`), else the failure. On a plain
 * run (`off`) a multi-user store is a leak and fails; on the view or an ambient multi-user run a plain store fails.
 */
export function rustArmModeProblem(resolved: boolean | undefined, mode: 'off' | 'env' | 'config' | 'ambient'): string | null {
  if (mode === 'off') return resolved === true ? 'the plain Rust arm ran a multi-user store' : null;
  if (resolved === true) return null;
  return mode === 'ambient'
    ? 'the Rust arm runs with GBRAIN_RUST_MULTIUSER=1 set when the process started, but its store did not resolve multi-user mode'
    : 'the rust-mu arm ran a store that did not resolve multi-user mode';
}

/**
 * The served Rust arm's refusal of a member's key, by design (served/http-session.ts `ownerOnlyGate`; member keys stay off the
 * served wire, MEMBER_KEYS_ON_SERVED_WIRE=false in served/auth.ts): only the brain owner's key opens a served session, so a key
 * bound to any other member gets `permission_denied` with the session text and `front=served owner_member=set credential_member=other`.
 * A case whose meaning needs a member that is not the owner (the owner's writes carry the owner's trust and its reads see private pages)
 * binds its key to a member (bound-key.ts `bindKey`) and carries this pin for the served arm.
 */
export const SESSION_REFUSAL_CODE = 'permission_denied';
export const SESSION_REFUSAL_MESSAGE = 'This credential cannot open a multi-user session on this brain.';
export const MEMBER_KEY_SERVED_DETAIL = 'front=served owner_member=set credential_member=other';

/** The pin for a case whose member key the served front refuses while the store is multi-user (armed on the served arm only); `noEffect` asserts nothing was written. */
export function MEMBER_KEY_SERVED_STOP(noEffect?: (engine: BrainEngine) => Promise<void>): NonNullable<ParityCaseOpts['rustMultiuserStop']> {
  return { code: SESSION_REFUSAL_CODE, message: SESSION_REFUSAL_MESSAGE, owner: 'multi-user sessions: member keys on the network server', due: '2026-12-31', served: true, ...(noEffect && { noEffect }) };
}

/**
 * A multi-user brain refuses an OAuth client-credentials token however the client is bound (`permission_denied`): the host's
 * session gate with `reason=mint`, since the store admits only a bearer it verifies against its own `access_tokens` records
 * (rust/crates/gbrain-store/src/scope.rs; napi `mintScope`) and an OAuth token is not one; the network server's owner-only
 * front (served/http-session.ts) with `OAUTH_TOKEN_SERVED_DETAIL`, since it admits only the owner's own access-token key.
 * This pin is armed on every multi-user arm, served or not.
 */
export const OAUTH_TOKEN_DETAIL = 'reason=mint';
export const OAUTH_TOKEN_SERVED_DETAIL = 'front=served owner_member=set credential_kind=oauth_client';

/** The pin for a case whose OAuth token a multi-user brain cannot verify (armed on every multi-user arm); there is nothing to check for no effect. */
export function OAUTH_TOKEN_HOST_STOP(): NonNullable<ParityCaseOpts['rustMultiuserStop']> {
  return { code: SESSION_REFUSAL_CODE, message: SESSION_REFUSAL_MESSAGE, owner: 'multi-user sessions: OAuth tokens', due: '2026-12-31' };
}

/**
 * The network server's refusal of the twin read a remote get_page makes for a key that reads two or more sources
 * (ops/get-page-twin.ts `readPageTwinCandidates`, kept in OWNER_IPC_REMOTE_DENY until a server guard narrows it to what the
 * caller may read): the served client refuses it before anything is sent, so even the brain owner's own key stops there.
 * Armed on the served arm only, while the store is multi-user.
 */
export const TWIN_READ_SERVED_CODE = 'engine_capability_missing';
export const TWIN_READ_SERVED_MESSAGE = "readPageTwinCandidates cannot run from a second process on this brain: a remote caller's write is not sent to the brain owner, so nothing ran.";

/** The pin for a served get_page that stops on the twin-read refusal (armed on the served arm only); a read, so nothing to check for no effect. */
export function TWIN_READ_SERVED_STOP(): NonNullable<ParityCaseOpts['rustMultiuserStop']> {
  return { code: TWIN_READ_SERVED_CODE, message: TWIN_READ_SERVED_MESSAGE, owner: 'served twin reads: a server guard for readPageTwinCandidates', due: '2026-12-31', served: true };
}

/**
 * Whether `text` is a JSON-RPC tool reply (plain or one SSE `data:` line) whose result is a tool error (`isError: true`) and
 * whose content is the twin-read refusal envelope: its `code` (or `error`) and `message` equal the refusal's, exactly. The
 * reply must be a well-formed JSON-RPC 2.0 response with an `id` and no top-level `error`. Any other reply, a reply that only
 * quotes the refusal in some other field included, is not.
 */
function isTwinReadRefusal(text: string): boolean {
  let body: { jsonrpc?: unknown; id?: unknown; error?: unknown; result?: { isError?: unknown; content?: Array<{ type?: unknown; text?: unknown } | null> } };
  try { body = JSON.parse(text.startsWith('event:') ? (/^data: (.*)$/m.exec(text)?.[1] ?? '') : text); } catch { return false; }
  if (body?.jsonrpc !== '2.0' || !Object.hasOwn(body, 'id') || Object.hasOwn(body, 'error')) return false;
  if (body.result?.isError !== true || !Array.isArray(body.result.content) || body.result.content.length !== 1) return false;
  const only = body.result.content[0];
  if (only === null || typeof only !== 'object' || only.type !== 'text' || typeof only.text !== 'string') return false;
  let envelope: { code?: unknown; error?: unknown; message?: unknown };
  try { envelope = JSON.parse(only.text); } catch { return false; }
  return (envelope?.code ?? envelope?.error) === TWIN_READ_SERVED_CODE && envelope?.message === TWIN_READ_SERVED_MESSAGE;
}

/**
 * Call where a scenario sees a served get_page reply. While the store runs multi-user on the served arm and the reply carries
 * exactly the twin-read refusal (code and message), throw `MultiuserStopError`; `mustNotContain` as in `stopOnMemberKeyRefusal`.
 * Anything else, and any other arm, returns and changes nothing.
 */
export function stopOnTwinReadRefusal(reply: unknown, mustNotContain: readonly string[] = [], mode = rustArmMultiuser(),
  served = rustServedRequested()): void {
  if (mode === 'off' || !served) return;
  const text = typeof reply === 'string' ? reply : JSON.stringify(reply ?? '');
  if (!isTwinReadRefusal(text)) return;
  const leaked = mustNotContain.filter((needle) => text.includes(needle));
  if (leaked.length > 0) throw new Error(`the twin read was refused, yet the reply carries what the call would have returned (${leaked.join(', ')}): ${text.slice(0, 300)}`);
  throw new MultiuserStopError(TWIN_READ_SERVED_CODE, `${TWIN_READ_SERVED_CODE}: ${TWIN_READ_SERVED_MESSAGE}`);
}

/**
 * The `detail` fields a refusal reply's text carries, each read as a JSON string field named `detail` (an envelope, a JSON-RPC
 * `data`, or an object `error`, so a reply with trailing text still reads). The gate is named by this field only, never by the
 * reply's whole text: another field that quotes another gate's detail is an escaped string inside that field and does not match.
 */
function refusalDetails(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/"detail"\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
    try { const d = JSON.parse(m[1]!); if (typeof d === 'string') out.push(d); } catch { /* not a JSON string: no detail */ }
  }
  return out;
}

/**
 * The shared body of the two matchers below: while the store runs multi-user and `reply` carries the session refusal (code, message
 * and `detail`, all present), throw `MultiuserStopError`; `mustNotContain` as in `stopOnMemberKeyRefusal`.
 */
function stopOnSessionRefusal(reply: unknown, detail: string, mustNotContain: readonly string[], mode: ReturnType<typeof rustArmMultiuser>): void {
  if (mode === 'off') return;
  const text = typeof reply === 'string' ? reply : JSON.stringify(reply ?? '');
  if (!text.includes(SESSION_REFUSAL_CODE) || !text.includes(SESSION_REFUSAL_MESSAGE) || !refusalDetails(text).includes(detail)) return;
  const leaked = mustNotContain.filter((needle) => text.includes(needle));
  if (leaked.length > 0) throw new Error(`the session gate refused the key, yet its reply carries what the call would have returned (${leaked.join(', ')}): ${text.slice(0, 300)}`);
  throw new MultiuserStopError(SESSION_REFUSAL_CODE, `${SESSION_REFUSAL_CODE}: ${SESSION_REFUSAL_MESSAGE}`);
}

/**
 * Call where a scenario sees the reply of a call made with an OAuth token; throws `MultiuserStopError` on the refusal of the
 * arm's own gate (see `OAUTH_TOKEN_HOST_STOP`): the served front's OAuth refusal on the served arm, the host's `reason=mint`
 * refusal elsewhere. A refusal from the other gate is not taken, so the case fails when the wrong gate answers.
 */
export function stopOnOauthTokenRefusal(reply: unknown, mustNotContain: readonly string[] = [], mode = rustArmMultiuser(),
  served = rustServedRequested()): void {
  stopOnSessionRefusal(reply, served ? OAUTH_TOKEN_SERVED_DETAIL : OAUTH_TOKEN_DETAIL, mustNotContain, mode);
}

/** Whether `pin` is armed on this run: the store is multi-user, and a served-only pin needs the served arm. */
export function multiuserStopArmed(pin: NonNullable<ParityCaseOpts['rustMultiuserStop']>, mode: 'off' | 'env' | 'config' | 'ambient', served: boolean): boolean {
  return mode !== 'off' && (pin.served === undefined || pin.served === served);
}

/** What a scenario throws when a multi-user store refuses its call by design (see `rustMultiuserStop`). */
export class MultiuserStopError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = 'MultiuserStopError'; this.code = code; }
}

/**
 * Call where a scenario sees the reply of a call to a served tool or route. While the Rust store runs multi-user and the reply
 * is the served front's refusal of a member's key (code, message text and `MEMBER_KEY_SERVED_DETAIL`, all present), throw `MultiuserStopError`
 * (the harness accepts it only for a case that pins it with `MEMBER_KEY_SERVED_STOP`). `mustNotContain` are strings the call would have
 * returned had it run (a page body): the refusal carrying one means the call ran. Anything else, and any run with the switch off,
 * returns and changes nothing.
 */
export function stopOnMemberKeyRefusal(reply: unknown, mustNotContain: readonly string[] = [], mode = rustArmMultiuser()): void {
  stopOnSessionRefusal(reply, MEMBER_KEY_SERVED_DETAIL, mustNotContain, mode);
}

/** The Rust arm: a new brain directory per case (reset), removed when the arm closes. */
async function openRustArm(route?: RustMuRoute): Promise<ParityArm> {
  const opened = await openRustBrain(route);
  const dirs = [opened.dir];
  const arm: ParityArm = {
    backend: 'rust',
    ...(route !== undefined && { muRoute: route }),
    engine: opened.engine as unknown as BrainEngine,
    close: async () => {
      await closeRustBrain(arm.engine);
      for (const dir of [...dirs, (arm.engine as unknown as { databasePath: string }).databasePath]) removeBrainDir(dir);
    },
    unconnected: () => {
      const brain = newRustBrain();
      dirs.push(brain.dir);
      // On the rust-mu view the spare is seeded and its multi-user resolution required when the scenario connects it.
      if (route !== undefined) installMuConnect(brain.engine as unknown as MuConnectable, route, () => removeBrainDir(brain.dir));
      return { engine: brain.engine as unknown as BrainEngine, config: { engine: 'pglite', database_path: brain.dir } as never };
    },
    // The arm's current brain (a reset replaces it): the second engine is an owner-socket client of `arm.engine`.
    sameBrain: async () => (await openRustBrainAt((arm.engine as unknown as { databasePath: string }).databasePath, route)) as unknown as BrainEngine,
  };
  return arm;
}

async function resetRustArm(arm: ParityArm): Promise<void> {
  const previous = arm.engine as unknown as { databasePath: string };
  await closeRustBrain(arm.engine);
  removeBrainDir(previous.databasePath);
  arm.engine = (await openRustBrain(arm.muRoute)).engine as unknown as BrainEngine;
  // The brain directories of every reset are removed here; the arm's own list only holds what `unconnected` made.
}

async function openArm(backend: ParityBackend, muRoute?: RustMuRoute): Promise<ParityArm> {
  switch (backend) {
    case 'rust':
      return openRustArm(muRoute);
    case 'pglite': {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite' } as never);
      await engine.initSchema();
      return { backend, engine, close: () => engine.disconnect(),
        unconnected: () => ({ engine: new PGLiteEngine(), config: { engine: 'pglite' } }),
        sameBrain: async () => { throw Object.assign(new Error('same_brain_unavailable: PGLite is one connection, so no second engine can share its brain'), { code: 'same_brain_unavailable' }); } };
    }
    case 'postgres': {
      const { engine, databaseUrl, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!, 'instance', 4, { collation: 'en_US' });
      return { backend, engine, close,
        unconnected: () => ({ engine: new PostgresEngine(), // An instance pool, never the module-level singleton other code shares.
        config: { engine: 'postgres', database_url: databaseUrl, poolSize: 2 } as EngineConfig }),
        sameBrain: async () => {
          const second = new PostgresEngine(); // A new instance pool on the arm's database.
          await second.connect({ engine: 'postgres', database_url: databaseUrl, poolSize: 2 } as EngineConfig);
          return second;
        } };
    }
    default:
      return assertNever(backend);
  }
}

/** Infrastructure rows every reset keeps (mirrors test/helpers/reset-pglite.ts). */
const PRESERVED_TABLES = ['schema_version', 'page_generation_clock', 'persistence_brain'];

/**
 * The arm's database is its own (isolatedPersistencePostgres), so every other client transaction on it is work this process
 * started and did not finish: a write the previous case's apply mode left draining, say. Deleting rows under it can
 * deadlock (a reset `DELETE FROM sources` against such work failed a case on CI), so wait for those transactions to end.
 * A transaction still open after the bound is a leak: the reset fails and names it, rather than racing it.
 */
async function waitForOpenTransactions(engine: BrainEngine, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const open = await engine.executeRaw<{ pid: number; state: string; query: string }>(
      `SELECT pid, state, left(query, 160) AS query FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND backend_type = 'client backend' AND xact_start IS NOT NULL`,
    );
    if (open.length === 0) return;
    if (Date.now() > deadline) {
      throw new Error(`parity reset: ${open.length} transaction(s) the previous case left open did not end within ${timeoutMs} ms: `
        + open.map(t => `pid ${t.pid} (${t.state}): ${t.query}`).join('; '));
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/**
 * Postgres: the schema's enabled event trigger sends resetPgliteState down its
 * TRUNCATE path (~2.8 s a test). Delete every row under replica role instead
 * (truncateCascade, ~ms); sequences keep counting, so cases never compare ids.
 */
export async function resetPostgres(engine: BrainEngine): Promise<void> {
  await disposePersistenceConsumer(engine);
  await waitForOpenTransactions(engine);
  const tables = await engine.executeRaw<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') AND NOT (c.relname = ANY($1::text[]))`,
    [PRESERVED_TABLES],
  );
  if (tables.length > 0) await truncateCascade(engine, tables.map((t) => t.relname));
  await engine.executeRaw(
    `UPDATE persistence_brain SET brain_id = gen_random_uuid(), enabled = false, activated_at = NULL WHERE singleton = 1`,
  );
  await engine.executeRaw(
    `INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`,
  );
}

/**
 * A fresh SQL brain holds the trust policy generation row its migration seeds (eligibility/generation-schema.ts);
 * the reset empties it like any table, so put the seed back, or `readTrustGeneration` reads a brain no install has.
 */
async function seedTrustPolicyState(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`INSERT INTO trust_policy_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
}

/**
 * Config rows a fresh brain is created with (src/schema.sql seeds them, migration v227 records the write gate's scan
 * baseline; the Rust store writes them on create).
 * The SQL arms' reset empties config, so it puts back what the arm's own fresh brain recorded.
 */
const SEED_CONFIG_KEYS = ['version', 'embedding_model', 'embedding_dimensions', 'chunk_strategy', WRITE_GATE_SCAN_BASELINE_KEY] as const;
const seededConfig = new WeakMap<ParityArm, Array<[string, string]>>();

async function withSeededConfig(arm: ParityArm, reset: () => Promise<void>): Promise<void> {
  let seed = seededConfig.get(arm);
  if (!seed) {
    // The first reset runs on the arm's freshly initialized brain, before any case wrote to it.
    seed = [];
    for (const key of SEED_CONFIG_KEYS) {
      const value = await arm.engine.getConfig(key);
      if (value !== null) seed.push([key, value]);
    }
    seededConfig.set(arm, seed);
  }
  await reset();
  for (const [key, value] of seed) await arm.engine.setConfig(key, value);
}

/**
 * The v322 held flag is a table comment, so the row reset does not clear it: a case that made an owner-only source would
 * leave `gbrain_owner_only_lineage()` true for every later case on the same database, while a reset Rust brain reads false.
 * A reset brain holds no owner-only data, so the comment goes with the rows.
 */
async function clearOwnerOnlyHold(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`COMMENT ON TABLE public.owner_only_marks IS NULL`);
}

/** Return the arm to an empty brain (default source and the seeded config only). Harness-only SQL: cases never use it. */
export async function resetArm(arm: ParityArm): Promise<void> {
  switch (arm.backend) {
    case 'rust':
      await resetRustArm(arm);
      return;
    case 'pglite':
      await withSeededConfig(arm, () => resetPgliteState(arm.engine as PGLiteEngine));
      await clearOwnerOnlyHold(arm.engine);
      await seedTrustPolicyState(arm.engine);
      return;
    case 'postgres':
      await withSeededConfig(arm, () => resetPostgres(arm.engine));
      await clearOwnerOnlyHold(arm.engine);
      await seedTrustPolicyState(arm.engine);
      return;
    default:
      return assertNever(arm.backend);
  }
}

/**
 * Fixture: register a second source (BrainEngine has no typed "create source"
 * method). Harness-only SQL behind the backend switch; a Rust arm supplies its
 * own path here. Cases call this instead of executeRaw.
 */
async function createSourceImpl(engine: BrainEngine, backend: ParityBackend, id: string, config: Record<string, unknown> = {}, localPath?: string): Promise<void> {
  switch (backend) {
    case 'rust':
      await createRustSource(engine, id, config, localPath);
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config, local_path) VALUES ($1, $1, $2::text::jsonb, $3) ON CONFLICT (id) DO NOTHING`,
        [id, JSON.stringify(config), localPath ?? null],
      );
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: seed an access member (enabled, disabled or removed) with the groups it joins. BrainEngine has no member
 * write in this stack, so the SQL arms insert the rows with harness-only SQL and the Rust arm writes the store's
 * member records. A removed member is disabled too and declares no email and joins no group, as a tombstone leaves it.
 */
export async function createMember(engine: BrainEngine, backend: ParityBackend, seed: MemberSeed): Promise<void> {
  switch (backend) {
    case 'rust':
      await createRustMember(engine, seed);
      return;
    case 'pglite':
    case 'postgres': {
      const removed = seed.state === 'removed';
      await engine.executeRaw(
        `INSERT INTO access_members (id, email, kind, disabled_at, tombstoned_at) VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END, CASE WHEN $5::boolean THEN now() END)`,
        [seed.id, removed ? null : seed.email ?? null, seed.kind ?? 'person', seed.state !== undefined, removed],
      );
      for (const group of removed ? [] : seed.groups ?? []) {
        await engine.executeRaw('INSERT INTO access_groups (id) VALUES ($1) ON CONFLICT (id) DO NOTHING', [group]);
        await engine.executeRaw('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2)', [group, seed.id]);
      }
      return;
    }
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: set a page's `updated_at` to an exact microsecond time (`iso`), for cases that need two pages written in the
 * same millisecond. BrainEngine has no write that takes a page time, so the SQL arms set it with harness-only SQL. The
 * Rust store has no such write either: its arm keeps the microsecond time of each write, so a case writes the pages in
 * the order its stamps put them, and the Rust order matches.
 */
export async function stampUpdatedAt(engine: BrainEngine, backend: ParityBackend, sourceId: string, slug: string, iso: string): Promise<void> {
  switch (backend) {
    case 'rust':
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw('UPDATE pages SET updated_at = $3::text::timestamptz WHERE source_id = $1 AND slug = $2', [sourceId, slug, iso]);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: write an op checkpoint row stamped `iso`. BrainEngine's checkpoint writes stamp the database clock, so the
 * SQL arms insert the stamp with harness-only SQL. The Rust store stamps each write with its own clock, as in
 * `stampUpdatedAt`: a case writes its rows in the order their stamps put them, and reads a stamp it asserts back through
 * readOpCheckpointRecord rather than comparing it with `iso`.
 */
export async function writeCheckpointAt(engine: BrainEngine, backend: ParityBackend, op: string, fingerprint: string, keys: unknown[], iso: string): Promise<void> {
  switch (backend) {
    case 'rust':
      await engine.writeOpCheckpointRecord(op, fingerprint, keys);
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw('INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, $4::timestamptz)',
        [op, fingerprint, JSON.stringify(keys), iso]);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: create a source whose last sync finished at `syncedAt` (ISO, ending in Z). BrainEngine has no typed write
 * of a sync time, so the SQL arms insert it with harness-only SQL and the Rust arm passes it to the store's upsert.
 */
export async function createSyncedSource(engine: BrainEngine, backend: ParityBackend, id: string, config: Record<string, unknown>, syncedAt: string): Promise<void> {
  switch (backend) {
    case 'rust':
      await createRustSource(engine, id, config, undefined, syncedAt);
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw(
        `INSERT INTO sources (id, name, config, last_sync_at) VALUES ($1, $1, $2::text::jsonb, $3::text::timestamptz) ON CONFLICT (id) DO NOTHING`,
        [id, JSON.stringify(config), syncedAt],
      );
      return;
    default:
      return assertNever(backend);
  }
}

/** Fixture: archive a source (BrainEngine has no typed "archive source"). Harness-only SQL, as in `createSource`. */
async function archiveSourceImpl(engine: BrainEngine, backend: ParityBackend, id: string): Promise<void> {
  switch (backend) {
    case 'rust':
      await archiveRustSource(engine, id);
      return;
    case 'pglite':
    case 'postgres':
      await engine.executeRaw(`UPDATE sources SET archived = true WHERE id = $1`, [id]);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: start belief-ledger coverage on a source, so its ledger probe reports a coverage event. The ledger has no
 * typed enable method; this runs the production enable path behind the backend switch, as `createSource` does.
 */
async function enableBeliefCoverageImpl(engine: BrainEngine, backend: ParityBackend, sourceId: string): Promise<void> {
  switch (backend) {
    // The Rust arm runs the same production path, a page's baseline included.
    case 'rust':
    case 'pglite':
    case 'postgres':
      await enableBeliefLedger(engine, sourceId);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: put a folder access rule (`kind: 'rule'`) or a pending coverage prefix (`kind: 'pending'`) on `prefix` of a
 * source, so the folder-access reads have something to find. The policy writes have no typed member (they stay raw SQL
 * in policy.ts), so this is harness-only SQL behind the backend switch, and the Rust arm writes its store directly.
 */
async function restrictFolderImpl(
  engine: BrainEngine, backend: ParityBackend, sourceId: string, prefix: string, kind: 'rule' | 'pending',
  opts: { ruleId?: string; readers?: string[] } = {},
): Promise<void> {
  const ruleId = opts.ruleId ?? 'parity-rule';
  const readers = opts.readers ?? ['member:parity'];
  switch (backend) {
    case 'rust':
      await seedAccessPolicy(engine, backend, sourceId);
      if (kind === 'rule') {
        await rustAccessBrain(engine).putAccessRule({ source_id: sourceId, rule_id: ruleId, prefix, readable_by: readers, revision: 1 });
      } else {
        await rustAccessBrain(engine).putAccessPendingCoverage({ source_id: sourceId, prefix, reason: 'pending' });
      }
      return;
    case 'pglite':
    case 'postgres':
      await seedAccessPolicy(engine, backend, sourceId);
      if (kind === 'rule') {
        await engine.executeRaw(`INSERT INTO access_rules (source_id, rule_id, prefix, readable_by, revision) VALUES ($1, $2, $3, $4::text[], 1)`, [sourceId, ruleId, prefix, readers]);
      } else {
        await engine.executeRaw(`INSERT INTO access_pending_coverage (source_id, prefix, reason) VALUES ($1, $2, 'pending')`, [sourceId, prefix]);
      }
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: give a source access state, and record each `revisions` entry as a policy revision (applied or not), so the
 * applied-revision read has something to find. Harness-only SQL behind the backend switch, as in `restrictFolder`.
 */
export async function seedAccessPolicy(
  engine: BrainEngine, backend: ParityBackend, sourceId: string, revisions: ReadonlyArray<{ revision: number; applied: boolean }> = [],
): Promise<void> {
  switch (backend) {
    case 'rust': {
      const brain = rustAccessBrain(engine);
      await brain.putAccessPolicyState(sourceId);
      for (const r of revisions) await brain.putAccessPolicyRevision({ source_id: sourceId, revision: r.revision, applied: r.applied });
      return;
    }
    case 'pglite':
    case 'postgres':
      await engine.executeRaw('INSERT INTO access_policy_state (source_id) VALUES ($1) ON CONFLICT (source_id) DO NOTHING', [sourceId]);
      for (const r of revisions) {
        await engine.executeRaw(
          `INSERT INTO access_policy_revisions (source_id, revision, rules, digest, change_kind, origin, applied_at)
           VALUES ($1, $2, '[]'::jsonb, 'd', 'narrowing', 'parity', ${r.applied ? 'now()' : 'NULL'})`, [sourceId, r.revision]);
      }
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: store one calibration profile for a holder of the default source, so the calibration admin routes have a
 * profile to read. It writes through the typed `insertCalibrationProfile` (rust-engine/main c1c524c7be), which every
 * engine serves, the Rust store included; the backend argument is kept for the callers.
 */
export async function seedCalibrationProfile(engine: BrainEngine, _backend: ParityBackend, holder: string, patterns: readonly [string, string]): Promise<void> {
  await engine.insertCalibrationProfile({
    sourceId: 'default', holder, generatedAt: new Date('2026-10-01T12:00:00Z'), totalResolved: 6, brier: 0.125, accuracy: 0.75,
    partialRate: 0.25, gradeCompletion: 1, domainScorecards: {}, patternStatements: [patterns[0], patterns[1]], voiceGatePassed: true,
    voiceGateAttempts: 1, activeBiasTags: ['overconfidence'], modelId: 'parity-model',
  });
}

/**
 * Fixture: a `page_purges` tombstone, as the page purge sweep (`persistence/page-purge.ts`) and the restore replay
 * (`belief/purge-mirror.ts`) write it inside the write journal's transaction. Neither has a typed writer, so this is
 * harness-only SQL behind the backend switch; `purgedAt` (ISO) replaces the default `now()`, and `requestId` stamps the
 * purge request the row belongs to. `contentHash` may name several hashes (one row each).
 *
 * Without a `purgedAt` the row goes through the typed `upsertPagePurges`, which every arm serves and stamps `now()`: with a
 * `purgedAt` the Rust arm runs the same SQL and stops on the engine's typed raw_sql refusal.
 */
async function recordPagePurgeImpl(
  engine: BrainEngine, backend: ParityBackend, sourceId: string, slug: string, contentHash: string | string[], purgedAt?: string, requestId: string | null = null,
): Promise<void> {
  const hashes = Array.isArray(contentHash) ? contentHash : [contentHash];
  // Without a stamped time every arm stores the tombstone through the typed `upsertPagePurges` the page purge sweep uses.
  if (purgedAt === undefined) {
    await engine.upsertPagePurges({ sourceId, contentHashes: hashes, slug, requestId });
    return;
  }
  switch (backend) {
    case 'rust':
    // falls through: a stamped time has no Rust writer; the SQL below ends in the typed refusal.
    case 'pglite':
    case 'postgres':
      for (const hash of hashes) {
        await engine.executeRaw(
          'INSERT INTO page_purges (source_id, content_hash, slug, request_id, purged_at) VALUES ($1, $2, $3, $4::uuid, COALESCE($5::timestamptz, now())) ON CONFLICT (source_id, content_hash) DO UPDATE SET slug = EXCLUDED.slug, request_id = EXCLUDED.request_id, purged_at = EXCLUDED.purged_at',
          [sourceId, hash, slug, requestId, purgedAt ?? null]);
      }
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: a `page_facts_reconcile` watermark row in any state, including ones the typed `settleFactsReconcile` cannot
 * reach (a reconciled revision older than the page, an attempt older than the reconcile). Harness-only SQL behind the
 * backend switch. `reconciled` and `attempted` name the revision each column holds: the page's `current`
 * `knowledge_revision`, an `older` one, or null.
 */
async function recordFactsReconcileImpl(
  engine: BrainEngine, backend: ParityBackend, sourceId: string, slug: string,
  outcome: 'complete' | 'deferred' | 'invalid' | 'cancelled', reconciled: 'current' | 'older' | null, attempted: 'current' | 'older' | null,
): Promise<void> {
  switch (backend) {
    // The Rust store writes the watermark only through settle and drain: the same SQL stops on the engine's typed raw_sql refusal.
    case 'rust':
    case 'pglite':
    case 'postgres':
      await engine.executeRaw(`INSERT INTO page_facts_reconcile (page_id, reconciled_revision, reconciled_at, outcome, attempted_revision, attempted_at)
        SELECT p.id, CASE $3 WHEN 'current' THEN p.knowledge_revision WHEN 'older' THEN $6::uuid END, now(), $5,
               CASE $4 WHEN 'current' THEN p.knowledge_revision WHEN 'older' THEN $6::uuid END, now()
          FROM pages p WHERE p.source_id = $1 AND p.slug = $2`,
        [sourceId, slug, reconciled, attempted, outcome, '00000000-0000-4000-8000-000000000000']);
      return;
    default:
      return assertNever(backend);
  }
}

/**
 * Fixture: a facts-fence generation of page `slug` that retired the fact `factId`, written through the typed ledger
 * writer the fence publish uses (`activateGenerationRows`, generations/publish.ts `activateGeneration`): it
 * supersedes the page's live generation and records one `retired` item whose preimage is the row as it stood, with the
 * completeness and item set hash `publishFenceGeneration` (generations/fence.ts) writes for a fence that parsed empty.
 * `preimage` overrides the preimage fields. `state: 'held'` records the page's held row instead
 * (`recordHeldGenerationRow`, publish.ts `recordHeld`), which, as in production, records no item.
 */
async function recordFenceRetirementImpl(
  engine: BrainEngine, sourceId: string, slug: string, factId: number,
  opts: { fact: string; visibility: string; state?: 'live' | 'held'; generation?: number; preimage?: Record<string, unknown> },
): Promise<void> {
  const key = { sourceId, kind: 'fact_fence', ownerKey: `page:${slug}` };
  const setHash = itemSetHash([]);
  if (opts.state === 'held') {
    const context = { slug, fence: 'facts', writer: 'parity', read: 'absent', rows: 1, partial: false };
    await engine.transaction(tx => tx.recordHeldGenerationRow(key, { holdId: `parity-hold-${factId}`, runId: null, inputPin: null, inputSize: null,
      setHash, reason: 'fence_absent', context: JSON.stringify(context), proposal: '[]', proposalBytes: 2 }));
    return;
  }
  const preimage = { id: factId, fact: opts.fact, visibility: opts.visibility, row_num: 1, expired_at: null, ...opts.preimage };
  const completeness = { complete: true, writer: 'parity', proof: 'fenceParsedEmpty', fence: null, fence_bytes: null };
  await engine.transaction(async tx => {
    const live = await tx.readLiveGenerationRow(key);
    await tx.activateGenerationRows(key, live?.id ?? null, { generation: opts.generation ?? 1, runId: null, operationId: `parity-fence-${factId}`,
      inputPin: null, inputSize: null, completeness: JSON.stringify(completeness), setHash, restoreOf: null, activationId: null, locator: null },
    [{ item_key: `fact:${factId}`, identity_hash: `fact-identity-${factId}`, action: 'retired', preimage,
      preimage_bytes: Buffer.byteLength(JSON.stringify(preimage), 'utf8'), pending: false }]);
  });
}

/**
 * Fixture: an identity-downgrade record (sync-identity-downgrades.ts) for the soft-deleted page `slug` of `sourceId`, keyed
 * by that page's id, as `recordIdentityDowngrades` writes it through executeRaw. `old_deleted_at` is the page's
 * `deleted_at` as the engine keeps it (Postgres text, or the Rust store's ISO form with microseconds) unless `record` replaces it.
 * Harness-only SQL behind the backend switch; the Rust store takes the row through its checkpoint-row primitive.
 * Returns the old page's id.
 */
export async function recordIdentityDowngrade(
  engine: BrainEngine, backend: ParityBackend, sourceId: string, slug: string, record: Record<string, unknown>,
): Promise<number> {
  const origin = await engine.readPageOrigin({ sourceId, slug });
  if (!origin) throw new Error(`recordIdentityDowngrade: no page ${sourceId}/${slug}`);
  const id = Number(origin.id);
  switch (backend) {
    case 'rust': {
      const full = { source_id: sourceId, old_slug: slug, old_page_id: id, old_deleted_at: await rustPageDeletedAt(engine, sourceId, slug), ...record };
      await putRustOpCheckpointRow(engine, IDENTITY_DOWNGRADE_OP, String(id), [full]);
      return id;
    }
    case 'pglite':
    case 'postgres': {
      const [row] = await engine.executeRaw<{ deleted_at: string | null }>('SELECT deleted_at::text AS deleted_at FROM pages WHERE id = $1', [id]);
      const full = { source_id: sourceId, old_slug: slug, old_page_id: id, old_deleted_at: row?.deleted_at ?? null, ...record };
      await engine.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at) VALUES ($1, $2, $3::text::jsonb, now())
        ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
        [IDENTITY_DOWNGRADE_OP, String(id), JSON.stringify([full])]);
      return id;
    }
    default:
      return assertNever(backend);
  }
}

/**
 * The fixtures above run as setup steps: a typed refusal one raises is tagged (rust-refusals.ts `setupStep`), so the Rust
 * arm fails a case whose setup the engine refused instead of counting it as stopped (checkRustArm).
 */
export const createSource: typeof createSourceImpl = (...args) => setupStep('createSource', () => createSourceImpl(...args));
export const archiveSource: typeof archiveSourceImpl = (...args) => setupStep('archiveSource', () => archiveSourceImpl(...args));
export const enableBeliefCoverage: typeof enableBeliefCoverageImpl = (...args) => setupStep('enableBeliefCoverage', () => enableBeliefCoverageImpl(...args));
export const restrictFolder: typeof restrictFolderImpl = (...args) => setupStep('restrictFolder', () => restrictFolderImpl(...args));
export const recordPagePurge: typeof recordPagePurgeImpl = (...args) => setupStep('recordPagePurge', () => recordPagePurgeImpl(...args));
export const recordFactsReconcile: typeof recordFactsReconcileImpl = (...args) => setupStep('recordFactsReconcile', () => recordFactsReconcileImpl(...args));
export const recordFenceRetirement: typeof recordFenceRetirementImpl = (...args) => setupStep('recordFenceRetirement', () => recordFenceRetirementImpl(...args));

/** Wrap an engine so every direct method call on the handle is recorded. */
export function recordingEngine(engine: BrainEngine, calls: Set<string>, refusals: unknown[] = []): BrainEngine {
  return new Proxy(engine, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      // A Proxy must return a non-configurable, non-writable own property as it is (e.g. `openStore` on a Rust transaction
      // clone, which `rustLeases(tx)` reads); wrapping it throws a TypeError. Such a property is not recorded.
      const own = Object.getOwnPropertyDescriptor(target, prop);
      if (own !== undefined && own.configurable === false && own.writable === false) return value;
      return (...args: unknown[]) => {
        calls.add(prop);
        // The transaction handle is an engine too: record the calls made on it.
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(recordingEngine(tx, calls, refusals)), ...args.slice(1)];
        }
        const result = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (!(result instanceof Promise)) return result;
        // Keep every typed refusal a member raised: a case may catch one and carry on (the Rust arm reads them).
        return result.catch((error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refusals.push(error);
          throw error;
        });
      };
    },
  });
}

/**
 * Every engine object a persistence consumer was started on since the harness last stopped the write queue. The registry
 * in src/core/persistence/service.ts is keyed on the engine object and cannot be listed, so the harness records each
 * start (a pass-through spy on startPersistenceConsumer that calls the real one) and stopWriteQueue stops them all.
 * Test-only: product code is unchanged.
 */
const consumersStarted = new Set<BrainEngine>();
const realStartPersistenceConsumer = persistenceService.startPersistenceConsumer;
spyOn(persistenceService, 'startPersistenceConsumer').mockImplementation((engine, config) => {
  consumersStarted.add(engine);
  return realStartPersistenceConsumer(engine, config);
});

/**
 * Stop the persistence write queue a case started, before the next reset or the arm's close. A write operation starts a
 * consumer keyed on the engine object the case receives (the recording wrapper `given`, which no arm lifecycle or reset
 * knows), and the reset does not stop it: its projection and effect work ran into the next case's reset, a Postgres
 * deadlock on `DELETE FROM sources` in 1 of 10 stress runs of the slug parity file before it stopped the queue by hand.
 * So every case, on every arm, stops the consumer of the wrapper and of the arm's own engine here, in a finally block.
 * Disposing an engine with no consumer does nothing.
 */
async function stopWriteQueue(...engines: BrainEngine[]): Promise<void> {
  let failure: unknown;
  // Also every other engine object a write started a consumer on since the last stop: a wrapper a case built around the
  // engine it received (a Proxy, as keepingRefusals in timeline-add.test.ts) keys a consumer of its own that no arm knows.
  const started = [...consumersStarted];
  consumersStarted.clear();
  for (const engine of new Set([...engines, ...started])) {
    try { await disposePersistenceConsumer(engine); } catch (error) { failure ??= error; }
  }
  if (failure !== undefined) throw failure;
}

/** A second served client of the served arm's brain server (ParityContext.servedPeerEngine); the arm closes it. */
async function servedPeerOf(arm: ParityArm, calls: Set<string>, refusals: unknown[]): Promise<BrainEngine> {
  const peer = arm.backend === 'rust' ? await openServedPeer(arm.engine) : undefined;
  if (!peer) throw Object.assign(new Error(`served_peer_unavailable: the ${arm.backend} arm is not a served client of a brain server`), { code: 'served_peer_unavailable' });
  return recordingEngine(peer as unknown as BrainEngine, calls, refusals);
}

/** A second connected engine on the brain of `arm` (ParityContext.sameBrainEngine): recorded toward `methods`, disconnected with `extra`. */
async function sameBrainOf(arm: ParityArm, extra: BrainEngine[], calls: Set<string>, refusals: unknown[]): Promise<BrainEngine> {
  if (arm.sameBrain === undefined) throw new Error(`same_brain_unavailable: the ${arm.backend} arm cannot connect a second engine to its brain`);
  const engine = await arm.sameBrain();
  extra.push(engine);
  return recordingEngine(engine, calls, refusals);
}

export interface ParitySuite {
  /** Run `scenario` on every arm from a reset brain; compare the returned observables. */
  parityTest<T>(name: string, opts: ParityCaseOpts, scenario: ParityScenario<T>): void;
  /** The open arms (valid inside tests). */
  arms(): readonly ParityArm[];
}

/**
 * Register arm setup/teardown for the current test file and return its
 * `parityTest`. Call once at the top level of a parity file:
 * `const { parityTest } = parityArms(testBackends());`
 * Each file makes the zero-argument `testBackends()` call itself, so
 * `scripts/check-postgres-lane-coverage.ts` sees the file's Postgres arm and
 * requires its row in `test/postgres-unit-arms.txt` (the lane that runs the
 * Postgres arm in CI). `test/engine-parity/coverage.test.ts` pins that call.
 */
export function parityArms(backends: readonly TestBackend[]): ParitySuite {
  let arms: ParityArm[] = [];
  // GBRAIN_TEST_RUST_MU_ARM=1 is the Rust arm with the multi-user switch on (label `rust-mu`); it implies the Rust arm.
  const muRoute = rustMuRoute();
  const selected: ParityBackend[] = [...backends, ...(rustArmRequested() || muRoute !== null ? ['rust' as const] : [])];
  const rustLabel: 'rust' | 'rust-mu-env' | 'rust-mu-config' | 'rust-mu-ambient' = muRoute !== null ? `rust-mu-${muRoute}` : rustArmMultiuser() === 'ambient' ? 'rust-mu-ambient' : 'rust';
  const armLabel = (arm: ParityArm): LedgerArm => (arm.backend === 'rust' ? rustLabel : arm.backend);
  const testFile = callerTestFile(new Error().stack);
  const tally: RustTally = { compared: 0, refused: 0, diverged: 0, standalone: 0, stops: [] };
  const multiuserBefore = { set: false, value: undefined as string | undefined };
  // rust-mu view, and the ambient lane for a file with multi-writer cases: the commit log sub-switch (read only while the store
  // is multi-user, from the environment alone).
  const commitLogBefore = { set: false, value: undefined as string | undefined };
  // Cases this file declared, and the ones the Rust arm skipped on an `n/a` capability (rust-tally.ts).
  let registered = 0;
  let skipped = 0;
  // rust-mu view only: compared cases the matrix runs on `rust` but holds pending on `rust-mu` (counted as the off pin counts them).
  const muGaps: string[] = [];
  // Multi-writer cases this file declared: on the ambient lane they turn the commit log on for the arm's lifetime.
  let mwRegistered = 0;
  const restoreMultiuser = (): void => {
    if (multiuserBefore.set) {
      multiuserBefore.set = false;
      if (multiuserBefore.value === undefined) delete process.env.GBRAIN_RUST_MULTIUSER;
      else process.env.GBRAIN_RUST_MULTIUSER = multiuserBefore.value;
    }
    if (!commitLogBefore.set) return;
    commitLogBefore.set = false;
    if (commitLogBefore.value === undefined) delete process.env.GBRAIN_RUST_COMMIT_LOG;
    else process.env.GBRAIN_RUST_COMMIT_LOG = commitLogBefore.value;
  };
  beforeAll(async () => {
    const opened: ParityArm[] = [];
    try {
      if (muRoute !== null) {
        // Set after the operator-env preload (which strips GBRAIN_* variables), before the Rust arm opens. The env route turns
        // the switch on; the config route leaves it unset, so only the brain's own config row can turn it on.
        multiuserBefore.set = true;
        multiuserBefore.value = process.env.GBRAIN_RUST_MULTIUSER;
        if (muRoute === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
        else delete process.env.GBRAIN_RUST_MULTIUSER;
        // The commit log is a multi-user sub-switch with no config-row route: on both routes it is the environment variable,
        // set here for the arm's lifetime and restored after. Each rust-mu brain proves the log is on (assertRustCommitLogResolved).
        commitLogBefore.set = true;
        commitLogBefore.value = process.env.GBRAIN_RUST_COMMIT_LOG;
        process.env.GBRAIN_RUST_COMMIT_LOG = '1';
      } else if (rustLabel === 'rust-mu-ambient' && mwRegistered > 0) {
        // The ambient lane (the process started with GBRAIN_RUST_MULTIUSER=1) runs the multi-writer rows with the commit log on,
        // as the rust-mu view does: the sub-switch is set for the arm's lifetime and restored after, and the arm's first brain
        // proves both switches resolved below. Other parity files on the lane keep the lane's own environment.
        commitLogBefore.set = true;
        commitLogBefore.value = process.env.GBRAIN_RUST_COMMIT_LOG;
        process.env.GBRAIN_RUST_COMMIT_LOG = '1';
      }
      for (const backend of selected) opened.push(await openArm(backend, backend === 'rust' && muRoute !== null ? muRoute : undefined));
      if (commitLogBefore.set && muRoute === null) {
        for (const arm of opened) if (arm.backend === 'rust') { assertRustMultiuserResolved(arm.engine, 'env'); assertRustCommitLogResolved(arm.engine); }
      }
    } catch (error) {
      for (const arm of opened) await arm.close();
      restoreMultiuser();
      throw error;
    }
    arms = opened;
  }, 120_000);
  afterAll(async () => {
    const closing = arms;
    arms = [];
    for (const arm of closing) await arm.close();
    restoreMultiuser();
    if (closing.some((arm) => arm.backend === 'rust')) {
      const standalone = tally.standalone ?? 0;
      console.log(`[${rustLabel} arm] ${testFile}: ${tally.compared} equal to PGLite, ${tally.refused} stopped on a typed refusal, ${tally.diverged} expected divergences`
        + (standalone > 0 ? `, ${standalone} standalone (invariant only, not compared with PGLite)` : ''));
      // The ledger: each case that stopped, with the member that refused it (the tally above only counts them).
      for (const stop of tally.stops ?? []) console.log(`[${rustLabel} arm] ${testFile} ${stop.caught ? 'caught (answer equal)' : 'stopped'}: "${stop.name}" on ${stop.member} (${stop.capability})${stop.pinned ? ` pinned until ${stop.pinned.due} (${stop.pinned.owner})` : ''}`);
      if (muGaps.length > 0) console.log(`[${rustLabel} arm] ${testFile}: ${muGaps.length} known gap(s), skipped here and not counted as equal: the matrix holds them pending on rust-mu but runs them on rust (the pin check allows for them): ${muGaps.join(', ')}`);
      // The standalone count is summed by checkRustTally itself (rust-tally.ts), so `skipped` stays the skipped cases only.
      // A pinned multi-user stop is a known gap of a multi-user run: skipped for the sum, allowed against the off pin by name,
      // never equal. Any multi-user run (either rust-mu route, or a lane started with the switch on) is held to the off pin this way.
      const mode = rustArmMultiuser();
      const stops = tally.multiuserStops ?? [];
      if (stops.length > 0) console.log(`[${rustLabel} arm] ${testFile}: ${stops.length} case(s) pinned to a refusal the multi-user store gives by design (rustMultiuserStop, not counted as equal; the pin check allows for them): ${stops.join(' | ')}`);
      const better = checkRustTally(testFile, { ...tally, skipped: skipped + stops.length, ...(mode !== 'off' && { muView: true, knownGaps: muGaps.length + stops.length }) }, registered);
      if (better !== null) console.log(better);
    }
  }, 60_000);

  function parityTest<T>(name: string, opts: ParityCaseOpts, scenario: ParityScenario<T>): void {
    registered++;
    if (opts.mwCase !== undefined) {
      mwRegistered++;
      // A multi-writer case no selected arm runs (every cell pending or n/a) must not read as a pass in a plain Bun run: it is
      // registered as a todo that names the owners, and its per-arm ledger lines are still written when the ledger is on.
      const row = mwEntry(opts.mwCase);
      const labels = selected.map((backend) => (backend === 'rust' ? rustLabel : backend) as LedgerArm);
      const plans = labels.map((label) => ({ label, plan: mwArmPlan(row, label) }));
      if (plans.every((p) => p.plan.action === 'skip')) {
        for (const { label, plan } of plans) if (plan.action === 'skip') appendLedger({ case: row.id, arm: label, outcome: plan.outcome, detail: plan.detail });
        if (selected.includes('rust')) skipped++;
        const why = [...new Set(plans.flatMap((p) => (p.plan.action === 'skip' ? [`${p.label}: ${p.plan.detail}`] : [])))].join('; ');
        test.todo(`${name} [no selected arm runs it: ${why}]`, () => {});
        return;
      }
    }
    test(name, async () => {
      expect(arms.length).toBeGreaterThan(0);
      const results: Array<{ backend: ParityBackend; value: T }> = [];
      if (opts.mwCase !== undefined) {
        // A multi-writer conformance case: the matrix row decides per arm, and a `runs` cell is held to strict acceptance.
        const row = mwEntry(opts.mwCase);
        const counts = await runMwCase<T>({ row, name, opts, arms: arms.map((arm) => mwHandle(arm, armLabel(arm), scenario)) });
        skipped += counts.skipped;
        tally.compared += counts.compared;
        tally.standalone = (tally.standalone ?? 0) + counts.standalone;
        // rust-mu view: a compared case the matrix runs on `rust` but holds pending on `rust-mu` is a known gap of the
        // multi-user view, not a regression. It stays skipped (its scenario did not run, so it is never counted as equal);
        // the pin check allows for it by name (rust-tally.ts `knownGaps`), so everything else is still held to the off pin.
        if (rustLabel !== 'rust' && row.reference === 'compare' && mwArmPlan(row, 'rust').action === 'run' && mwArmPlan(row, rustLabel).action === 'skip') muGaps.push(row.id);
        return;
      }
      for (const arm of arms) {
        await resetArm(arm);
        const calls = new Set<string>();
        const refusals: unknown[] = [];
        const extra: BrainEngine[] = [];
        const ctx: ParityContext = {
          unconnectedEngine: () => {
            const { engine, config } = arm.unconnected();
            extra.push(engine);
            return { engine: recordingEngine(engine, calls, refusals), config };
          },
          sameBrainEngine: () => sameBrainOf(arm, extra, calls, refusals),
          servedPeerEngine: () => servedPeerOf(arm, calls, refusals),
        };
        const runs = armHas(arm.backend, opts.requires);
        if (!runs && missingCapability(opts.requires!).kind === 'n/a') {
          if (arm.backend === 'rust') skipped++;
          continue;
        }
        // The engine object the scenario receives. Write operations key their persistence consumer on it, so it is the
        // one the harness stops when the case ends (stopWriteQueue).
        const given = recordingEngine(arm.engine, calls, refusals);
        recordServedCalls(arm.engine, calls, refusals); // a served arm: the members its server runs, and the refusals it catches, count too
        let scenarioFailed = false;
        try {
          if (arm.backend === 'rust') {
            const divergence = readDivergences().find((row) => row.file === testFile && row.name === name);
            const rows = readStopPins().filter((row) => row.file === testFile && row.name === name);
            const pin = rows.find((row) => !row.member.includes('@'));
            const caughtPins = rows.filter((row) => row.member.includes('@'));
            try {
              await checkRustArm({ name, opts, run: () => scenario(given, arm.backend, ctx), calls, refusals,
                reference: results[0], divergence, pin, caughtPins, multiuserMode: rustArmMultiuser(), engine: given, served: rustServedRequested() }, tally);
            } finally {
              for (const engine of extra) await engine.disconnect().catch(() => undefined);
            }
            continue;
          }
          let value: T;
          try {
            if (!runs) {
              // The arm lacks a `refuses` capability: the scenario must stop on the typed refusal.
              const refusal = await scenario(given, arm.backend, ctx).then(() => null, (e: unknown) => e);
              expect({ backend: arm.backend, refused: isCapabilityRefusal(refusal, opts.requires!) })
                .toEqual({ backend: arm.backend, refused: true });
              continue;
            }
            value = await scenario(given, arm.backend, ctx);
          } catch (error) {
            if (error instanceof Error) error.message = `[${arm.backend}] ${error.message}`;
            throw error;
          } finally {
            // A case may already have disconnected it; a second disconnect is harmless or refused.
            for (const engine of extra) await engine.disconnect().catch(() => undefined);
          }
          const missing = opts.methods.filter((m) => !calls.has(m));
          expect({ backend: arm.backend, declaredButNotCalled: missing }).toEqual({ backend: arm.backend, declaredButNotCalled: [] });
          results.push({ backend: arm.backend, value });
        } catch (error) {
          scenarioFailed = true;
          throw error;
        } finally {
          // A failed stop must not hide the case's own failure; on its own it fails the case.
          await stopWriteQueue(given, arm.engine).catch((error: unknown) => { if (!scenarioFailed) throw error; });
        }
      }
      const [first, ...rest] = results;
      for (const other of rest) {
        expect({ backend: other.backend, value: other.value }).toEqual({ backend: other.backend, value: first!.value });
      }
    }, opts.timeout ?? 60_000);
  }

  return { parityTest, arms: () => arms };
}

/** `test/engine-parity/x.test.ts`, the parity file that called `parityArms` (read off the stack), as a divergence row names it. */
function callerTestFile(stack: string | undefined): string {
  const found = /test\/engine-parity\/[\w.-]+\.test\.ts/.exec((stack ?? '').split('\n').slice(2).join('\n'));
  return found?.[0] ?? '';
}

/** What the Rust arm did with each case of one file, printed when the file finishes. */
export interface RustTally {
  compared: number; refused: number; diverged: number;
  /** Multi-writer cases whose row is `standalone`: they passed on their inline invariant alone and are never counted as equal to PGLite. */
  standalone?: number;
  /** Cases that ended on a pinned multi-user stop (`rustMultiuserStop`): known gaps of a multi-user run, never equal and never stopped. */
  multiuserStops?: string[];
  /** The per-case ledger of stopped cases (optional: a caller that only wants the counts leaves it out). */
  stops?: Array<{ name: string; member: string; capability: string; pinned?: StopPin; caught?: true }>;
}

export interface RustCase<T> {
  name: string;
  opts: ParityCaseOpts;
  run: () => Promise<T>;
  calls: Set<string>;
  /** The typed refusals the engine raised during the case, including ones the case caught. */
  refusals: unknown[];
  /** What the first arm returned: the answer the Rust arm is compared with. */
  reference: { backend: ParityBackend; value: T } | undefined;
  divergence: DivergenceRow | undefined;
  /** The row of test/rust-stop-pins/ for this case, when it has one. */
  pin?: StopPin | undefined;
  /** Rows of test/rust-stop-pins/ for refusals the case catches on its way (member `name@src/...` file). */
  caughtPins?: StopPin[];
  /** The multi-user mode the Rust store runs in (`rustArmMultiuser()`); absent means off. Only a mode other than off arms `opts.rustMultiuserStop`. */
  multiuserMode?: 'off' | 'env' | 'config' | 'ambient';
  /** The engine the case ran on, for the pin's `noEffect` check. */
  engine?: BrainEngine;
  /** Whether the Rust arm is the served variant (GBRAIN_TEST_RUST_SERVED=1): a served-only `rustMultiuserStop` pin is armed only then. */
  served?: boolean;
}

/** `member@site` of a caught refusal: the member it names and the first src/ file outside the engine that called it. */
export function caughtSite(error: unknown): string {
  const member = refusalFacts(error).member ?? 'unknown';
  const frames = String((error as { stack?: unknown } | null)?.stack ?? '').split('\n');
  for (const frame of frames) {
    const at = /\/(src\/[^\s:()]+\.ts):\d+/.exec(frame);
    if (!at) continue;
    const file = at[1]!;
    if (file.startsWith('src/core/rust-engine') || file === 'src/core/ops/contract.ts' || file === 'src/core/engine-capability-refusal.ts') continue;
    return `${member}@${file}`;
  }
  return `${member}@unknown`;
}

interface RefusalVerdict {
  /** The member the refusal names (or the setup step, or the capability when it names none). */
  member: string;
  capability: string;
  /** Why the refusal fails the case, or null when it is an honest stop on a member the engine does not serve. */
  failure: string | null;
}

/**
 * Decide what a case's terminal typed refusal means (rust-refusals.ts has the rule). A fixture step the case ran in its
 * setup that the engine refused fails the case when every member the case declares is served (the case's own members
 * never ran: a served member went untested); a case that declares a member the engine refuses is a stop anyway. A
 * refusal by a served member (its own option or input) fails the case; so does a step refusal that names a capability the
 * engine reports as served.
 */
function classifyRefusal<T>(c: RustCase<T>, error: unknown): RefusalVerdict {
  const facts = refusalFacts(error);
  const member = facts.member ?? facts.capability ?? 'an unnamed member';
  const capability = facts.capability ?? 'unknown';
  const pinHint = `fix the member, or pin the case in test/rust-stop-pins/<family>.tsv with an owner and a due date (${c.name})`;
  const step = setupRefusalStep(error);
  if (step !== undefined) {
    const declaredServed = c.opts.methods.filter((m) => rustRefusal(m) === null);
    if (declaredServed.length === c.opts.methods.length) {
      return { member, capability, failure: `[rust] "${c.name}": the setup step ${step} was refused (${facts.text ?? member}, capability ${capability}), so the case never reached its own members ` +
        `(${declaredServed.join(', ')}), which the Rust engine serves; ${pinHint}` };
    }
    return { member, capability, failure: null };
  }
  if (facts.member !== null && rustServes(facts.member)) {
    return { member, capability, failure: `[rust] "${c.name}": the Rust engine serves ${facts.member} but it refused (${facts.text}, capability ${capability}); ${pinHint}` };
  }
  if (facts.member !== null && !isEngineMember(facts.member) && facts.capability !== null && rustServesCapability(facts.capability)) {
    return { member, capability, failure: `[rust] "${c.name}": ${facts.text} was refused for capability ${capability}, which the Rust engine reports as served; ${pinHint}` };
  }
  return { member, capability, failure: null };
}

/** A pin must name the member that refused, and must not be past its due date. */
function checkPin<T>(c: RustCase<T>, member: string): void {
  const pin = c.pin!;
  if (pin.member !== member) {
    throw new Error(`[rust] "${c.name}" has a row in test/rust-stop-pins/ for ${pin.member}, but the refusal names ${member}; update the row`);
  }
  if (pin.due < today()) {
    throw new Error(`[rust] "${c.name}": the stop pin for ${pin.member} (${pin.owner}) was due ${pin.due} and has passed (${pin.reason}); fix the member or move the date`);
  }
}

/**
 * An armed `rustMultiuserStop` pin: the outcome must be the named `MultiuserStopError` (code and message), the pin must not be past due,
 * and `noEffect` (when given) must then find nothing written. Throws otherwise, naming the case and what it ended on.
 */
export async function acceptMultiuserStop(name: string, muPin: NonNullable<ParityCaseOpts['rustMultiuserStop']>, outcome: { value: unknown } | { error: unknown }, engine: BrainEngine | undefined): Promise<void> {
  const where = `[rust] "${name}" has a rustMultiuserStop pin (${muPin.code}, ${muPin.owner}, due ${muPin.due})`;
  if (!('error' in outcome)) throw new Error(`${where} but it returned in multi-user mode; the key is admitted now, so remove the pin and expect equal`);
  const e = outcome.error;
  const named = e instanceof MultiuserStopError && e.code === muPin.code && e.message.includes(muPin.message);
  if (!named) {
    const why = e instanceof Error ? e.message : String(e);
    if (e instanceof Error) { e.message = `${where} but ended on something else (it is not the refusal the pin names, so fix the case or remove the pin): ${why}`; throw e; }
    throw new Error(`${where} but ended on something else: ${why}`);
  }
  if (muPin.due < today()) throw new Error(`${where} has passed its due date (${muPin.owner}); open the key path or move the date`);
  if (muPin.noEffect !== undefined) {
    if (engine === undefined) throw new Error(`${where} has a noEffect check but the case ran with no engine`);
    await muPin.noEffect(engine);
  }
}

/**
 * The Rust arm's check for one case (rust-arm.ts). A case has exactly three acceptable outcomes on Rust:
 *  - it ends on the typed refusal of a capability it reaches (a member Rust does not serve, or an option a served
 *    member declines), or on the error its `rustStop` pin names: counted as refused. A refusal by a member the engine
 *    serves, or by a fixture step of the case's setup whose own members are all served, fails the case with that member
 *    named, unless the case has a row in test/rust-stop-pins/ (owner and due date): such a row stops the case without
 *    hiding the gap;
 *  - it returns the value the reference arm returned: counted as equal;
 *  - it returns a value that differs from the reference in exactly the way its row in test/rust-expected-divergence/
 *    names (a named normaliser maps both sides to one value, and the raw values must still differ so a stale row
 *    fails): counted as diverged.
 * A case with a `rustPendingStop` pin has one outcome instead: write_pending behind exactly the pinned refusal.
 * Anything else fails: a refusal the case caught on its way to some other failure, or to a value, does not make it pass,
 * and a divergence row never excuses a thrown error.
 */
/** A caught-stop pin whose member is a remote deny (owner-ipc/routes.ts OWNER_IPC_REMOTE_DENY): armed on a served route only. */
const isRemoteDenyPin = (p: StopPin): boolean => Object.hasOwn(OWNER_IPC_REMOTE_DENY, p.member.split('@')[0]!);

export async function checkRustArm<T>(c: RustCase<T>, tally: RustTally): Promise<void> {
  let outcome: { value: T } | { error: unknown };
  try {
    outcome = { value: await c.run() };
  } catch (error) {
    outcome = { error };
  }
  const muPin = c.opts.rustMultiuserStop;
  if (muPin !== undefined && c.multiuserMode !== undefined && multiuserStopArmed(muPin, c.multiuserMode, c.served === true)) {
    // A multi-user run of a case pinned to a refusal the multi-user session gives by design: it must end on that refusal and nothing else.
    await acceptMultiuserStop(c.name, muPin, outcome, c.engine);
    (tally.multiuserStops ??= []).push(c.name);
    return;
  }
  const reached = [...new Set([...c.calls, ...c.opts.methods])];
  const refusing = reached.filter((m) => rustRefusal(m) !== null);
  // A refusal is expected from a member Rust does not serve, or from a served member declining one option or input it
  // does not store (its capability is still the member's own); `requires` adds the capability a case needs.
  const capabilities = new Set(reached.map((m) => rustMemberCapability(m)).filter((x): x is string => x !== null));
  if (c.opts.requires !== undefined && !armHas('rust', c.opts.requires)) capabilities.add(c.opts.requires);
  const refusedBy = (e: unknown) => [...capabilities].some((capability) => isCapabilityRefusal(e, capability as EngineCapability));
  const caught = c.refusals.filter(refusedBy).length;
  const pin = c.opts.rustStop;
  if (pin !== undefined && pin.pin.trim() === '') throw new Error(`[rust] "${c.name}": its rustStop needs a pin`);
  if (pin?.code === 'engine_capability_missing') {
    throw new Error(`[rust] "${c.name}": a capability refusal takes the in-test pin (assert the refusal, rethrow it), not rustStop`);
  }
  const namedStop = (e: unknown) => pin !== undefined && e instanceof Error
    && (e as { code?: unknown }).code === pin.code && e.message.includes(pin.pin);

  if (pin !== undefined && !('error' in outcome)) {
    throw new Error(`[rust] ${c.name} has a rustStop pin (${pin.code}) but now returns; remove the pin and expect equal`);
  }
  if (pin !== undefined && 'error' in outcome && !namedStop(outcome.error)) {
    const why = refusedBy(outcome.error) ? 'a typed capability refusal' : 'another error';
    if (outcome.error instanceof Error) {
      outcome.error.message = `[rust] ${c.name} has a rustStop pin (${pin.code}) but ended on ${why}: ${outcome.error.message}`;
      throw outcome.error;
    }
    throw new Error(`[rust] ${c.name} has a rustStop pin (${pin.code}) but ended on ${why}`);
  }

  const pendingPin = c.opts.rustPendingStop;
  const pinText = pendingPin && `${pendingPin.capability} at ${pendingPin.member} (${pendingPin.site}); owner ${pendingPin.owner}, due ${pendingPin.due}`;
  if ('error' in outcome) {
    if (pendingPin && !refusedBy(outcome.error)) {
      checkPendingStop(c.name, pendingPin, pinText!, outcome.error, c.refusals);
      tally.refused++;
      return;
    }
    if (pendingPin) throw new Error(`[rust] "${c.name}" now throws a typed refusal, not write_pending; update or remove its rustPendingStop pin (${pinText})`);
    // Only the terminal outcome counts: a refusal caught earlier does not excuse a different failure.
    if (!refusedBy(outcome.error) && !namedStop(outcome.error)) {
      if (outcome.error instanceof Error) {
        outcome.error.message = `[rust] ${outcome.error.message}${caught > 0 ? ` (the case had caught ${caught} typed refusal(s) before this)` : ''}`;
      }
      throw outcome.error;
    }
    if (pin !== undefined) {
      // A named stop comes after the members the case covers: each must have been called before it.
      const notReached = c.opts.methods.filter((m) => !c.calls.has(m));
      expect({ backend: 'rust', case: c.name, rustStop: pin.code, declaredButNotCalled: notReached })
        .toEqual({ backend: 'rust', case: c.name, rustStop: pin.code, declaredButNotCalled: [] });
    }
    if (c.divergence) {
      throw new Error(`[rust] "${c.name}" has a row in test/rust-expected-divergence/ (${c.divergence.reason}) but now stops on a typed refusal; remove the row`);
    }
    const stop = classifyRefusal(c, outcome.error);
    if (stop.failure !== null) {
      if (c.pin === undefined) throw new Error(stop.failure);
      checkPin(c, stop.member);
    } else if (c.pin !== undefined) {
      throw new Error(`[rust] "${c.name}" has a row in test/rust-stop-pins/ (${c.pin.owner}, due ${c.pin.due}) but its refusal (${stop.member}) is no longer one the pin covers; remove the row`);
    }
    tally.refused++;
    tally.stops?.push({ name: c.name, member: stop.member, capability: stop.capability, ...(stop.failure !== null ? { pinned: c.pin! } : {}) });
    return;
  }
  if (c.pin !== undefined) {
    throw new Error(`[rust] "${c.name}" has a row in test/rust-stop-pins/ (${c.pin.owner}, due ${c.pin.due}) but the case no longer stops on a refusal; remove the row`);
  }

  if (pendingPin) throw new Error(`[rust] "${c.name}" no longer stops; remove its rustPendingStop pin (${pinText})`);
  // It returned. A case that reaches a refusing member, or caught a refusal, must not finish as if nothing happened,
  // unless every refusal it caught is pinned by member and calling file (test/rust-stop-pins/, owner and due date).
  // A remote deny (OWNER_IPC_REMOTE_DENY) fires only on a served route; in process the same member answers, so its pin
  // is armed on a served arm only and an in-process refusal at that site stays unpinned.
  const caughtPins = (c.caughtPins ?? []).filter((p) => c.served || !isRemoteDenyPin(p));
  const sites = c.refusals.filter(refusedBy).map(caughtSite);
  const unpinned = sites.filter((site) => !caughtPins.some((p) => p.member === site));
  for (const p of caughtPins) {
    if (p.due < today()) throw new Error(`[rust] "${c.name}": the stop pin for ${p.member} (${p.owner}) was due ${p.due} and has passed (${p.reason}); fix the member or move the date`);
    if (!sites.includes(p.member)) throw new Error(`[rust] "${c.name}" has a row in test/rust-stop-pins/ for ${p.member} (${p.owner}, due ${p.due}) but no longer catches ${p.member}; remove the row`);
  }
  const pinnedMembers = new Set(caughtPins.map((p) => p.member.split('@')[0]!));
  const stillRefusing = refusing.filter((m) => !pinnedMembers.has(m));
  expect({ backend: 'rust', case: c.name, reachesRefusingMember: stillRefusing.length > 0 && capabilities.size > 0, caughtRefusals: unpinned.length, unpinned: [...new Set(unpinned)] })
    .toEqual({ backend: 'rust', case: c.name, reachesRefusingMember: false, caughtRefusals: 0, unpinned: [] });
  for (const p of caughtPins) tally.stops?.push({ name: c.name, member: p.member, capability: refusalFacts(c.refusals.find((e) => caughtSite(e) === p.member)).capability ?? 'unknown', pinned: p, caught: true });
  const skips = c.served ? (c.opts.servedSkips ?? []) : [];
  if (skips.length > 0 && !caughtPins.some(isRemoteDenyPin)) {
    throw new Error(`[rust] "${c.name}" lists servedSkips (${skips.join(', ')}) but holds no remote-deny pin in test/rust-stop-pins/; remove servedSkips or pin the deny`);
  }
  const missing = c.opts.methods.filter((m) => !c.calls.has(m) && !skips.includes(m));
  expect({ backend: 'rust', declaredButNotCalled: missing }).toEqual({ backend: 'rust', declaredButNotCalled: [] });
  const reference = c.reference!;
  let same = true;
  try {
    expect({ backend: 'rust', value: outcome.value }).toEqual({ backend: 'rust', value: reference.value });
  } catch (error) {
    if (!c.divergence) throw error;
    same = false;
  }
  if (!c.divergence) {
    tally.compared++;
    return;
  }
  if (same) {
    throw new Error(`[rust] "${c.name}" has a row in test/rust-expected-divergence/ (${c.divergence.reason}) but now matches ${reference.backend}; remove the row`);
  }
  const normalize = DIVERGENCE_NORMALIZERS[c.divergence.normalizer];
  if (normalize === undefined) throw new Error(`[rust] "${c.name}": the divergence row names the normaliser "${c.divergence.normalizer}", which does not exist`);
  // Different, but only in what the row names: both sides must agree once that is set aside.
  expect({ backend: 'rust', case: c.name, normalizedBy: c.divergence.normalizer, value: normalize(outcome.value) })
    .toEqual({ backend: 'rust', case: c.name, normalizedBy: c.divergence.normalizer, value: normalize(reference.value) });
  tally.diverged++;
}

/**
 * A terminal outcome that is the write_pending result itself: an error with that code, or the scenario's own assertion
 * rendering it (`code: "write_pending"`). A message that only mentions the word is not one, and the message is read only
 * when the error carries no structured code: an error with another code is that failure, whatever its message renders.
 */
function endedWritePending(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code !== undefined && code !== null) return code === 'write_pending';
  return /\bcode"?:\s*["']write_pending["']/.test(String((error as Error | null)?.message ?? ''));
}

/**
 * A pinned Rust case passes only when its terminal outcome is write_pending, every typed refusal it recorded is the pinned
 * one (at least one), and the pin's due date (ISO YYYY-MM-DD) has not passed.
 */
function checkPendingStop(name: string, pin: NonNullable<ParityCaseOpts['rustPendingStop']>, pinText: string, error: unknown,
  refusals: unknown[]): void {
  const message = String((error as Error | null)?.message ?? error);
  // Date.parse rolls an impossible day over (2099-02-30 reads as 2099-03-02), so the day must read back as itself.
  const day = Date.parse(`${pin.due}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(pin.due) || Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== pin.due) {
    throw new Error(`[rust] "${name}": the rustPendingStop pin for ${pin.member} has a due date that is not an ISO date (${JSON.stringify(pin.due)}); write YYYY-MM-DD`);
  }
  if (pin.due < today()) throw new Error(`[rust] "${name}": the rustPendingStop pin for ${pin.member} (${pin.owner}) was due ${pin.due} and has passed; fix the member or move the date`);
  const detail = (e: unknown) => String((e as { detail?: unknown } | null)?.detail ?? '');
  const isPinned = (e: unknown) => isCapabilityRefusal(e, pin.capability as EngineCapability) && detail(e).includes(`member=${pin.member} capability=${pin.capability}`)
    && (pin.frame === undefined || String((e as Error).stack ?? '').includes(pin.frame));
  const pending = endedWritePending(error);
  const exact = refusals.length > 0 && refusals.every(isPinned);
  if (pending && exact) return;
  throw new Error(`[rust] "${name}" does not stop as its rustPendingStop pin says (${pinText}); update or remove the pin. `
    + `write_pending: ${pending}; only the pinned refusal: ${exact}; typed refusals: ${JSON.stringify([...new Set(refusals.map(detail))])}; error: ${message}`);
}

// ---- multi-writer conformance cases (multi-writer-cases.ts) ----------------------------------------------------

/** What an arm does with a `mwCase` case before running anything: skip it with a ledger outcome, or run it. */
export type MwArmPlan =
  | { action: 'run' }
  | { action: 'skip'; outcome: 'n/a' | 'pending'; detail: string };

/** What the harness reads of a matrix entry: a case row, or a variant of one (multi-writer-entries.ts `MwEntry`). */
export type MwEntryLike = Pick<MwCase, 'cells' | 'reference' | 'needs'> & { id: string };

/** The matrix cell of `row` on `label` (both `rust-mu` routes read the `rust-mu` cell): `runs` runs the case, `n/a` and `pending` skip it. */
export function mwArmPlan(row: MwEntryLike, label: LedgerArm): MwArmPlan {
  const cell = row.cells[cellArm(label)];
  switch (cell.status) {
    case 'runs': return { action: 'run' };
    case 'n/a': return { action: 'skip', outcome: 'n/a', detail: cell.why };
    case 'pending': return { action: 'skip', outcome: 'pending', detail: `${cell.owner}: ${cell.why}` };
    default: return assertNever(cell);
  }
}

/** What one arm of a `mwCase` case hands the runner once it is reset and started. */
export interface MwArmStarted<T> {
  run: () => Promise<T>;
  calls: Set<string>;
  refusals: unknown[];
  capabilities: ReadonlySet<string> | undefined;
  /** End of the arm's case: disconnect what the case connected, stop the write queue (`failed` keeps the case's own error first). */
  finish(failed: boolean): Promise<void>;
}

/** An arm as `runMwCase` sees it: its label and backend, and how to start the case on it (called only when the cell runs). */
export interface MwArmHandle<T> {
  label: LedgerArm;
  backend: ParityBackend;
  /** Added to the detail of this arm's ledger lines (the rust-mu view says when the build does not resolve the switch). */
  note?: () => string | undefined;
  start(): Promise<MwArmStarted<T>>;
}

/** What one `mwCase` case did on the Rust arm, for the tally (rust-tally.ts): skipped cells, compared passes, standalone passes. */
export interface MwCaseCounts { skipped: number; compared: number; standalone: number }

/**
 * Run one `mwCase` case over `arms` in order. An arm whose cell is `n/a` or `pending` is skipped (one ledger line, no reset;
 * on Rust it counts as skipped). An arm whose cell `runs` is started and held to strict acceptance (checkMwArm). The reference
 * is the first arm that ran the case in this process (a `standalone` row never provides one and compares nothing), so with
 * PGLite `n/a` and no Postgres, a Rust arm has none: `prerequisite_missing`. When every arm is skipped the case passes
 * having run nothing, and the ledger holds one `n/a` or `pending` line per arm.
 */
export async function runMwCase<T>(c: { row: MwEntryLike; name: string; opts: ParityCaseOpts; arms: readonly MwArmHandle<T>[]; ledger?: (line: LedgerLine) => void }): Promise<MwCaseCounts> {
  const ledger = c.ledger ?? appendLedger;
  const counts: MwCaseCounts = { skipped: 0, compared: 0, standalone: 0 };
  const results: Array<{ label: LedgerArm; value: T }> = [];
  for (const arm of c.arms) {
    const note = arm.note?.();
    const noted = (line: LedgerLine): void => ledger(note === undefined ? line : { ...line, detail: `${line.detail}; ${note}` });
    const plan = mwArmPlan(c.row, arm.label);
    if (plan.action === 'skip') {
      noted({ case: c.row.id, arm: arm.label, outcome: plan.outcome, detail: plan.detail });
      if (arm.backend === 'rust') counts.skipped++;
      continue;
    }
    const started = await arm.start();
    let failed = false;
    try {
      const reference = results[0] === undefined ? undefined : { label: results[0].label, value: results[0].value };
      const accepted = await checkMwArm({ row: c.row, label: arm.label, backend: arm.backend, name: c.name, opts: c.opts, run: started.run, calls: started.calls,
        refusals: started.refusals, capabilities: started.capabilities, reference, ledger: noted });
      if (accepted.standalone) {
        if (arm.backend === 'rust') counts.standalone++;
      } else {
        if (arm.backend === 'rust') counts.compared++;
        results.push({ label: arm.label, value: accepted.value });
      }
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      await started.finish(failed);
    }
  }
  return counts;
}

/** The harness arm as a `runMwCase` handle: reset it, wrap its engine to record calls, and stop its queue when the case ends. */
function mwHandle<T>(arm: ParityArm, label: LedgerArm, scenario: ParityScenario<T>): MwArmHandle<T> {
  return {
    label, backend: arm.backend,
    start: async () => {
      await resetArm(arm);
      const calls = new Set<string>();
      const refusals: unknown[] = [];
      const extra: BrainEngine[] = [];
      const ctx: ParityContext = {
        unconnectedEngine: () => {
          const { engine, config } = arm.unconnected();
          extra.push(engine);
          return { engine: recordingEngine(engine, calls, refusals), config };
        },
        sameBrainEngine: () => sameBrainOf(arm, extra, calls, refusals),
          servedPeerEngine: () => servedPeerOf(arm, calls, refusals),
      };
      const given = recordingEngine(arm.engine, calls, refusals);
      recordServedCalls(arm.engine, calls, refusals);
      return {
        run: () => scenario(given, arm.backend, ctx), calls, refusals, capabilities: arm.engine.capabilities as ReadonlySet<string> | undefined,
        finish: async (failed: boolean) => {
          // A case may already have disconnected an engine it connected; a second disconnect is harmless or refused.
          for (const engine of extra) await engine.disconnect().catch(() => undefined);
          await stopWriteQueue(given, arm.engine).catch((error: unknown) => { if (!failed) throw error; });
        },
      };
    },
  };
}

/** A `compare` case on a Rust arm that has no reference arm to compare with (no PGLite for the case, no DATABASE_URL). */
class MwPrerequisiteError extends Error {}

export interface MwArmCase<T> {
  row: MwEntryLike;
  label: LedgerArm;
  backend: ParityBackend;
  name: string;
  opts: ParityCaseOpts;
  run: () => Promise<T>;
  calls: Set<string>;
  /** The typed refusals the engine raised during the case, including ones the case caught. */
  refusals: unknown[];
  /** The engine's own capability set (`engine.capabilities`): a Rust label must report what the row `needs`. */
  capabilities: ReadonlySet<string> | undefined;
  /** What the first arm that ran this case in the process returned; undefined when none ran. */
  reference: { label: LedgerArm; value: T } | undefined;
  /** Where each outcome line goes (default: the GBRAIN_TEST_MW_LEDGER file, when set). */
  ledger?: (line: LedgerLine) => void;
}

function isTypedRefusal(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const holders = [error, (error as { detail?: unknown }).detail, (error as { envelope?: unknown }).envelope];
  return holders.some((h) => typeof h === 'object' && h !== null && (h as { code?: unknown }).code === 'engine_capability_missing');
}

/** How a thrown error is named in a strict-acceptance failure. */
function describeMwStop<T>(c: MwArmCase<T>, error: unknown): string {
  const text = String((error as { message?: unknown } | null)?.message ?? error);
  const code = (error as { code?: unknown } | null)?.code;
  const pin = c.opts.rustStop;
  if (pin !== undefined && error instanceof Error && code === pin.code && error.message.includes(pin.pin)) {
    return `a named stop (${pin.code}), which a \`runs\` cell does not accept: ${text}`;
  }
  if (isTypedRefusal(error)) {
    const facts = refusalFacts(error);
    return `a typed capability refusal (${facts.capability ?? 'unnamed capability'}${facts.member === null ? '' : ` at ${facts.member}`}), which a \`runs\` cell does not accept: ${text}`;
  }
  if (code === 'multi_writer_pending' || code === 'pending' || (error instanceof Error && error.name === 'PendingError')) {
    return `a pending error, which a \`runs\` cell does not accept: ${text}`;
  }
  return `an error: ${text}`;
}

/**
 * Strict acceptance of one `mwCase` case on an arm whose matrix cell is `runs`. The case passes only when the whole
 * scenario and its inline asserts complete: a thrown typed capability refusal, a pending error or a named stop fails it
 * (ordinary parity cases keep the refusal handling of checkRustArm), and so does a refusal the scenario caught and carried on
 * from, or a declared member that was never called. On a Rust label a row that `needs` a capability also fails unless the
 * engine itself reports it (`multi_writer` on `rust-mu` once the optimistic transactions land), and a `compare` case with no
 * reference arm records `prerequisite_missing` and fails naming DATABASE_URL. A `standalone` case compares nothing.
 * One ledger line is written for the arm, `fail` before the error is thrown. Returns the value and whether it stood alone.
 */
/**
 * `multi_writer` is a multi-user capability: it lives in `MULTIUSER_CAPABILITIES` (src/core/engine-capabilities.ts), which
 * an engine reports only while the multi-user switch is on, never in `ENGINE_CAPABILITIES` (whose sets stay unchanged with
 * the switch off). A build without that list yet (before the optimistic-transaction work lands) has neither entry.
 */
export function assertMultiuserCapabilityName(name: string, mod: Record<string, unknown> = engineCapabilitiesModule): void {
  const base = (mod.ENGINE_CAPABILITIES ?? []) as readonly string[];
  const multiuser = mod.MULTIUSER_CAPABILITIES as readonly string[] | undefined;
  // `commit_log` is an ordinary engine capability (the Rust engine reports it only while its store keeps a log); the guard below is for multi_writer.
  if (name === 'commit_log') {
    if (!base.includes(name)) throw new Error(`engine-parity: ${name} is not in ENGINE_CAPABILITIES`);
    return;
  }
  if (base.includes(name)) throw new Error(`engine-parity: ${name} is in ENGINE_CAPABILITIES; it belongs in MULTIUSER_CAPABILITIES only`);
  if (multiuser !== undefined && !multiuser.includes(name)) throw new Error(`engine-parity: ${name} is not in MULTIUSER_CAPABILITIES`);
}

export async function checkMwArm<T>(c: MwArmCase<T>): Promise<{ value: T; standalone: boolean }> {
  const ledger = c.ledger ?? appendLedger;
  const id = c.row.id;
  const prefix = `[${c.label}] ${id} "${c.name}"`;
  const isRust = c.backend === 'rust';
  const accept = async (): Promise<{ value: T; standalone: boolean; detail: string }> => {
    if (c.row.cells[cellArm(c.label)].status !== 'runs') throw new Error(`${prefix}: checkMwArm runs only a \`runs\` cell, and the ${c.label} cell is ${c.row.cells[cellArm(c.label)].status}`);
    if (c.opts.requires !== undefined) throw new Error(`${prefix}: an mwCase case takes no \`requires\`; its matrix row decides where it runs`);
    const needs = c.row.needs;
    if (needs !== undefined) {
      assertMultiuserCapabilityName(needs);
      // A SQL engine keeps no commit log: `commit_log` is the Rust engine's own report, so no SQL arm has it.
      const has = isRust ? c.capabilities?.has(needs) === true : needs === 'multi_writer' && armHas(c.backend as ParityArmName, needs);
      if (!has) {
        throw new Error(`${prefix}: the matrix marks this arm \`runs\` and the case needs ${needs}, but ${isRust ? 'the engine does not report it' : 'the arm has no such capability'}`
          + (isRust ? ` (engine.capabilities has ${[...(c.capabilities ?? [])].sort().join(', ') || 'nothing'})` : ''));
      }
    }
    let value: T;
    try {
      value = await c.run();
    } catch (error) {
      throw new Error(`${prefix}: the scenario ended on ${describeMwStop(c, error)}`, { cause: error });
    }
    if (c.refusals.length > 0) {
      const named = [...new Set(c.refusals.map((e) => { const f = refusalFacts(e); return f.member ?? f.capability ?? 'an unnamed member'; }))];
      throw new Error(`${prefix}: the scenario finished, but the engine refused ${named.join(', ')} with a typed capability refusal on the way; a \`runs\` cell takes no refusal, caught or not`);
    }
    const missing = c.opts.methods.filter((m) => !c.calls.has(m));
    if (missing.length > 0) throw new Error(`${prefix}: declared members never called: ${missing.join(', ')}`);
    if (c.row.reference === 'standalone') return { value, standalone: true, detail: 'standalone: inline invariant only, not compared' };
    if (c.reference === undefined) {
      if (isRust) {
        throw new MwPrerequisiteError(`${prefix}: no reference arm ran this \`compare\` case (PGLite is n/a for it and Postgres is not selected); set DATABASE_URL (with GBRAIN_TEST_ALLOW_DATABASE_URL=1) so the Postgres arm runs first`);
      }
      return { value, standalone: false, detail: 'reference arm' };
    }
    try {
      expect({ arm: c.label, value }).toEqual({ arm: c.label, value: c.reference.value });
    } catch (error) {
      if (error instanceof Error) error.message = `${prefix}: differs from the ${c.reference.label} arm, the reference\n${error.message}`;
      throw error;
    }
    return { value, standalone: false, detail: `equal to ${c.reference.label}` };
  };
  try {
    const accepted = await accept();
    ledger({ case: id, arm: c.label, outcome: 'pass', detail: accepted.detail });
    return { value: accepted.value, standalone: accepted.standalone };
  } catch (error) {
    ledger({ case: id, arm: c.label, outcome: error instanceof MwPrerequisiteError ? 'prerequisite_missing' : 'fail',
      detail: String((error as { message?: unknown } | null)?.message ?? error) });
    throw error;
  }
}

/** Sorted copy, for order-free comparisons. */
export function sorted<T>(values: Iterable<T>, key: (v: T) => string = (v) => String(v)): T[] {
  return [...values].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

/** Pick listed keys from a row, mapping Dates to a fixed marker so arms compare. */
export function pick<T extends object, K extends keyof T>(row: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) {
    const v = row[k];
    (out as Record<K, unknown>)[k] = v instanceof Date ? '<date>' : v;
  }
  return out;
}

/** A 1536-d unit vector on axis `idx`: deterministic, engine-independent. */
export function basisEmbedding(idx: number, dim = 1536): Float32Array {
  const emb = new Float32Array(dim);
  emb[idx % dim] = 1;
  return emb;
}
