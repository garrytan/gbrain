/**
 * Retrieval Reflex — resolve IPC (issue #1981, D9=C) + turn-context IPC v2
 * (agent-bootstrap plan: ENG-3, A9, S3#6, G11, CX2-10).
 *
 * PGLite is single-connection: `gbrain serve` holds the one connection for its
 * lifetime, so the context engine cannot open its own and must NOT shell out to
 * a subprocess (that would force-steal the lock past the 5-min staleness window
 * and crash the brain — see plan D9 rejected option). Instead, `serve`
 * optionally listens on a local unix-domain socket and answers NARROW requests
 * using the connection it already owns. Both ends are gbrain code; raw SQL
 * never crosses the wire (closes the trust hole).
 *
 * Protocol: newline-delimited JSON. One request line, one response line.
 * Requests form a discriminated union on `kind`; ABSENT kind means 'resolve'
 * so every v1 client keeps working against a v2 server unchanged [ENG-3]:
 *
 *   resolve (v1, secret-free):
 *     req:  { kind?: 'resolve', candidates, priorContextText?, maxPointers?, sourceId? }
 *     resp: { ok: true, block: PointerBlock | null } | { ok: false, error }
 *
 *   turn_context (v2, secret-gated [S3#6], source-bound [CX2-10]):
 *     req:  { kind: 'turn_context', protocol: 2, secret, window, priorContextText?,
 *             sessionId?, sourceId?, maxBytes? }
 *     resp: { ok, protocol: 2, block?, degradedReason?, error? }
 *
 * The protocol:2 echo on every turn_context response is the stale-serve
 * detector [A9]: a v1 server answers a turn_context request as a resolve
 * request (`{ok:true, block:null}`, no echo) and the client degrades to a
 * typed { degraded: 'stale_serve' } instead of trusting the empty block.
 *
 *   sync_start / sync_status / sync_abort (secret-gated, protocol:2):
 *     serve-delegated sync — a `gbrain sync` CLI that finds a live serve
 *     holding the PGLite lock delegates the run through these kinds instead
 *     of failing on LiveServeLockError. Wire shapes + option validation live
 *     in sync-ipc.ts; execution lives in serve-sync-runner.ts. Start+poll
 *     (never a held-open connection): every request stays one line / one
 *     response, and an old serve answers `unknown_kind:sync_start` so the
 *     client degrades to the documented stop-the-serve refusal.
 *
 *   sync_nudge (secret-gated, protocol:2, versioned) — GBRA-133 PR 2a: record a
 *     wanted marker (sync trigger, a busy delegated sync) and nudge the serve's
 *     commit notifier; acknowledged with the marker. Wire shapes in sync-ipc.ts.
 *
 *   sweep_start / sweep_status (secret-gated, protocol:2) — #677:
 *     serve-delegated maintenance sweep, the same start+poll shape as the
 *     sync kinds (no abort — a sweep is a bounded run). Wire shapes in
 *     sweep-ipc.ts; execution in serve-sweep-runner.ts; CLI half in
 *     commands/sweep-delegate.ts.
 *
 * Local-only (unix socket in a 0700 dir on the brain's data dir, socket mode
 * 0600 set before readiness is announced) — no network surface.
 */

import type { OwnSessionClaim } from './own-session.ts';
import { databaseIdentity } from '../database-target.ts';
import net from 'node:net';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync,
  unlinkSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { configDir } from '../config.ts';
import { isRustNext } from '../rust-next/kind.ts';
import { assertValidPgliteDatabasePathForConfig, inspectPgliteDatabasePath } from '../pglite-path-inspect.ts';
import { claimLocalIpcBinding, isWindowsIpcPipe, localIpcSocketPath, prepareLocalIpcPath, unixSocketProbeState } from './ipc-path.ts';
import type { EntityCandidate } from './entity-salience.ts';
import type { WindowTurn } from './entity-salience.ts';
import type { PointerBlock } from './retrieval-reflex.ts';
import type { TurnContextResult } from './turn-context.ts';
import type { PolicyHookRequest, PolicyHookResponse } from './policy-hook-ipc.ts';
import type {
  SyncAbortRequest,
  SyncAbortResponse,
  SyncNudgeRequest,
  SyncNudgeResponse,
  SyncStartRequest,
  SyncStartResponse,
  SyncStatusRequest,
  SyncStatusResponse,
} from './sync-ipc.ts';
import type {
  SweepStartRequest,
  SweepStartResponse,
  SweepStatusRequest,
  SweepStatusResponse,
} from './sweep-ipc.ts';

const SOCK_NAME = '.gbrain-resolve.sock';
const SECRET_NAME = '.gbrain-ipc-secret';
/** Per-kind budgets [G11]: resolve keeps its legacy 250ms client timeout. */
const CLIENT_TIMEOUT_MS = 250;
/** turn_context does real assembly work — wider client budget (still <1s). */
export const TURN_CONTEXT_CLIENT_TIMEOUT_MS = 600;
/** Server-side self-budget for turn_context assembly (< client timeout). */
export const TURN_CONTEXT_SERVER_BUDGET_MS = 400;
/**
 * Remote Postgres turn_context budgets (#11278): after >20s idle_timeout the
 * pool closes idle sockets, so the next hook pays cold DNS + TCP/TLS + pooler
 * auth plus remote query RTT. Kept safely under the 3s UserPromptSubmit cap.
 */
export const REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS = 1200;
export const REMOTE_TURN_CONTEXT_CLIENT_TIMEOUT_MS = 1500;
/**
 * v0.45.7 ambient recall — context_pack budgets. Packs build entity CARDS
 * (heavier than turn_context's three arms), and their consumer is the
 * session-start hook (1.5s self-deadline, 5s harness timeout), so they get a
 * wider budget. The server passes its budget into the assembler as a
 * wall-clock deadline, so overrun returns a PARTIAL pack (degradedReason
 * 'deadline'), never an empty hard failure (eng 4A).
 */
export const CONTEXT_PACK_CLIENT_TIMEOUT_MS = 1000;
/** Assembler deadline. Backstop = +200; client 1000 leaves a real transport
 * margin (adversarial review: 800+200 == client timeout was zero margin). */
export const CONTEXT_PACK_SERVER_BUDGET_MS = 600;
/** Server-side budget for OpenClaw coreOnly IPC fetches (#12048), matching CORE_FETCH_TIMEOUT_MS. */
export const CORE_ONLY_SERVER_BUDGET_MS = 2500;
/** Remote Postgres context_pack budgets (#11278), under the 5s SessionStart cap. */
export const REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS = 1800;
export const REMOTE_CONTEXT_PACK_CLIENT_TIMEOUT_MS = 2400;
/**
 * Delegated-sync kinds are O(1) in-memory registrations/reads — no assembly
 * work, so no server-side budget race. start is a touch wider: its handler
 * validates options and registers the job before answering, and a serve loop
 * mid-import can sit on a long WASM statement before dispatching.
 */
export const SYNC_START_CLIENT_TIMEOUT_MS = 1500;
export const SYNC_STATUS_CLIENT_TIMEOUT_MS = 1000;
export const SYNC_ABORT_CLIENT_TIMEOUT_MS = 1000;
/**
 * Delegated-sweep kinds (#677) — same O(1) register/read shape as the sync
 * kinds, same budgets.
 */
export const SWEEP_START_CLIENT_TIMEOUT_MS = 1500;
export const SWEEP_STATUS_CLIENT_TIMEOUT_MS = 1000;
/** The policy hook's socket budget; the hook's own deadline (policy/hook.ts HOOK_DEADLINE_MS) bounds the whole call. */
export const POLICY_HOOK_CLIENT_TIMEOUT_MS = 2000;
const MAX_MSG_BYTES = 256 * 1024;

/** Marker the client returns when no server is reachable (vs. a real null result). */
export const IPC_UNAVAILABLE = Symbol('ipc-unavailable');

// ── Request / response types (discriminated union, named responses) ───────

export interface ResolveRequest {
  /** Absent kind means 'resolve' — v1 clients never send it (back-compat). */
  kind?: 'resolve';
  candidates: EntityCandidate[];
  priorContextText?: string;
  maxPointers?: number;
  /**
   * Optional source claim. On a server started with opts.boundSourceId, any
   * OTHER value is rejected with 'source_mismatch' [CX2-10] — same binding as
   * turn_context. Unbound (legacy positional) servers pass it through.
   */
  sourceId?: string;
  /** v0.43 (#2095, codex D7): suppression mode — 'slug-only' under windowing. */
  suppression?: 'slug-and-title' | 'slug-only';
  /**
   * 2026-08 fix wave: the volunteer stage's wide ungated pool resolve. The
   * binding's onDelivered skips delivery logging for probe requests (the pool
   * is not injected pointers; gated survivors log via volunteer-events). An
   * older serve ignores the field — accepted minor mixed-version stat noise.
   */
  probe?: 'volunteer';
  /**
   * v0.46.15: lexical-arms kill switch. Either side may disable: a client
   * `false` wins; otherwise the server applies its own file-config gate.
   */
  lexicalArms?: boolean;
  /** Ask for these pages by exact slug instead of `candidates` (reflex.ts pagesStillShown). An older serve ignores it and finds nothing. */
  slugs?: string[];
}

export interface TurnContextRequest {
  kind: 'turn_context';
  /** Protocol version claim; the server echoes it so clients can detect a stale serve [A9]. */
  protocol: 2;
  /** Shared secret from `<dataDir>/.gbrain-ipc-secret` [S3#6]. resolve stays secret-free. */
  secret: string;
  /** Recent conversation turns, oldest → newest (trimmed oldest-first to fit the message cap [G11]). */
  window: WindowTurn[];
  priorContextText?: string;
  sessionId?: string;
  /** Optional source claim — the server REJECTS any value other than its bound source [CX2-10]. */
  sourceId?: string;
  /** Authorized project scope for project-scoped bounded memory items (GBEV-333). */
  project?: string;
  maxBytes?: number;
  /**
   * Event-attribution channel for the delivery-point feedback loop (harness
   * hook adapters): the server logs the delivered block's volunteered pages /
   * pointers to context_volunteer_events under this channel so
   * `volunteer-context --stats` and the volunteer_channels doctor check see
   * per-harness firing. Validated server-side against the known channel set;
   * absent/unknown → 'claude-code' (the only harness bootstrap registers
   * hooks for today). Additive: old servers ignore it (no logging — the
   * pre-feedback-loop status quo).
   */
  channel?: string;
  /** Additive: the hook's claim that this is the brain owner's own session (own-session.ts); the serve decides. An older serve ignores it. */
  ownSession?: OwnSessionClaim;
}

/**
 * v0.45.7 ambient recall — boundary context pack over IPC. Two modes:
 *   - assembly (default): the server resolves standing entities (request
 *     `entities` + window extraction + the session row's banked set), assembles
 *     a pack (cards + open threads + hot facts + since-delta vs the session
 *     cursor), advances the cursor, and returns the injectable block.
 *   - bankOnly: PreCompact banking — extract entities from `window`, merge
 *     them into the session row's standing set, return an empty block. The
 *     post-compaction SessionStart (source=compact) then serves a warm pack.
 * Same secret + source-binding posture as turn_context. World-only unless the
 * hook claims the brain owner's own session (`ownSession`) and the serve agrees.
 */
export interface ContextPackRequest {
  kind: 'context_pack';
  protocol: 2;
  secret: string;
  sessionId?: string;
  sourceId?: string;
  /** Authorized project scope for project-scoped bounded memory items (GBEV-333). */
  project?: string;
  /** Explicit standing entities (names/slugs); merged with the session row's banked set. */
  entities?: string[];
  /** Recent turns for entity extraction (compact banking / cold-start fallback). */
  window?: WindowTurn[];
  maxBytes?: number;
  /** Trigger discriminator ('session-start:<source>' | 'compact-bank').
   * RESERVED: carried on the wire for future server-side telemetry; no
   * server-side consumer yet (the hook-side heartbeat is the current
   * observability channel). */
  trigger?: string;
  /** PreCompact banking mode: persist entities, skip assembly. */
  bankOnly?: boolean;
  /**
   * Cathedral 5 (additive, bankOnly companion): BASENAME of a corpus segment
   * this hook just banked — serve schedules a prompt checkpoint harvest of it
   * (fire-and-forget; the ack never waits on the LLM). Version-skew tolerant
   * BY DESIGN: an old serve destructures known fields and ignores this one
   * (today's behavior); the sweep backstop still extracts the segment.
   */
  flushCorpusFile?: string;
  /**
   * Cathedral 5 (additive, read-only): return the session's checkpoint
   * manifest links — no assembly, no cursor advance, no banking. Used by the
   * OpenClaw assemble poll.
   */
  manifestOnly?: boolean;
  /** Additive, read-only: return only the slugs of the reference libraries this serve's agent may read now. */
  librarySlugsOnly?: boolean;
  /** librarySlugsOnly companion: also return who may read them over a connection, as digests. */
  libraryAccess?: boolean;
  /** librarySlugsOnly companion: the caller's GBRAIN_ENFORCED_MEMBER, answered as that member and never as the owner. */
  enforcedMember?: string;
  /**
   * Always-loaded core (additive, read-only): return only the core block for
   * the session source — no assembly, no cursor advance, no banking. Used by
   * the OpenClaw assemble lane. An older serve ignores it and assembles.
   */
  coreOnly?: boolean;
  /** Three-features PR 1 (coreOnly companion): the lane still owes this session the at_risk block; an older serve ignores it. */
  atRisk?: boolean;
  /**
   * #5575 ENG-11 (additive, coreOnly companion): the trust cache identity of
   * the client's memoized core block. When the serve's current identity
   * matches, it answers `coreTrust.unchanged` without assembling. An older
   * serve ignores it and returns the full block without an identity.
   */
  coreIdentity?: string;
  /**
   * Onboarding PR 2 (additive): the named SessionStart sections this client composes and acknowledges itself
   * (session-start-sections.ts). With it the serve returns them in `block.sections` instead of folding nightly
   * learning into the text, and may add the first-session section. An older serve ignores it; a client without it
   * (an older hook) never gets the first-session section, because it could not acknowledge one.
   */
  sections?: string[];
  /** Onboarding PR 2 (additive): the harness whose hook asks (claude-code, codex), for the import the section names. */
  harness?: string;
  /** Additive: the hook's claim that this is the brain owner's own session (own-session.ts); the serve decides. An older serve ignores it. */
  ownSession?: OwnSessionClaim;
  /** Additive: the hook can't tell whose session this is, so a session start says that private notes were left out. */
  ownSessionUnsure?: boolean;
  /**
   * Onboarding PR 2 (additive, bankOnly companion): the emission receipt for a section the hook's final payload
   * still held after trimming and wrote. An older serve ignores it.
   */
  sectionAck?: { section: string; receipt: string };
}

export type IpcRequest =
  | ResolveRequest
  | TurnContextRequest
  | ContextPackRequest
  | SyncStartRequest
  | SyncStatusRequest
  | SyncAbortRequest
  | SyncNudgeRequest
  | SweepStartRequest
  | SweepStatusRequest
  | PolicyHookRequest;

export interface ResolveResponse {
  ok: boolean;
  block?: PointerBlock | null;
  error?: string;
}

export interface TurnContextResponse {
  ok: boolean;
  /** Always 2 on a v2 server. A response WITHOUT this echo is a stale (v1) serve [A9]. */
  protocol: 2;
  block?: TurnContextResult | null;
  degradedReason?: string;
  error?: string;
}

export interface ContextPackResponse {
  ok: boolean;
  /** Always 2 on a v2 server (stale-serve detector, same as turn_context [A9]). */
  protocol: 2;
  block?: TurnContextResult | null;
  degradedReason?: string;
  error?: string;
}

export type ResolveHandler = (req: ResolveRequest) => Promise<PointerBlock | null>;
export type TurnContextHandler = (req: TurnContextRequest) => Promise<TurnContextResult | null>;
/**
 * `progress.assembled` is set by a handler once its pack is assembled; the transport's backstop returns that pack
 * (marked `server_budget`) instead of nothing when the handler's later work (core, session state, brief) runs past it.
 */
export type ContextPackHandler = (req: ContextPackRequest, progress?: { assembled?: TurnContextResult | null; timedOut?: boolean }) => Promise<TurnContextResult | null>;

export type SyncStartIpcHandler = (req: SyncStartRequest) => SyncStartResponse | Promise<SyncStartResponse>;
export type SyncStatusIpcHandler = (req: SyncStatusRequest) => SyncStatusResponse | Promise<SyncStatusResponse>;
export type SyncAbortIpcHandler = (req: SyncAbortRequest) => SyncAbortResponse | Promise<SyncAbortResponse>;
export type SyncNudgeIpcHandler = (req: SyncNudgeRequest) => SyncNudgeResponse | Promise<SyncNudgeResponse>;
export type SweepStartIpcHandler = (req: SweepStartRequest) => SweepStartResponse | Promise<SweepStartResponse>;
export type SweepStatusIpcHandler = (req: SweepStatusRequest) => SweepStatusResponse | Promise<SweepStatusResponse>;
export type PolicyHookIpcHandler = (req: PolicyHookRequest) => PolicyHookResponse | Promise<PolicyHookResponse>;

/** Handler MAP replacing the single closure [ENG-3]. */
export interface IpcHandlers {
  resolve: ResolveHandler;
  turn_context?: TurnContextHandler;
  context_pack?: ContextPackHandler;
  sync_start?: SyncStartIpcHandler;
  sync_status?: SyncStatusIpcHandler;
  sync_abort?: SyncAbortIpcHandler;
  sync_nudge?: SyncNudgeIpcHandler;
  sweep_start?: SweepStartIpcHandler;
  sweep_status?: SweepStatusIpcHandler;
  /** GST-4183 3c-B: the harness policy hook's authoritative answer (policy/hook-serve.ts). */
  policy_hook?: PolicyHookIpcHandler;
}

export interface IpcServerOpts {
  /**
   * v0.43 (#2095, red-team): fired ONLY after the resolve response was
   * successfully written to the client — the accept-side seam for
   * reflex-channel feedback logging. A block the client never received
   * (timeout, dead socket) was never injected into a prompt and must not
   * count as "volunteered".
   */
  onDelivered?: (block: PointerBlock, req: ResolveRequest) => void;
  /**
   * turn_context sibling of onDelivered — fired ONLY after an ok
   * turn_context response with a non-empty block was successfully written to
   * the client. This is the #2095 feedback-loop seam for the hook lane: the
   * callback logs the block's post-trim volunteered pages + pointers to
   * context_volunteer_events under req.channel. Same red-team rule as
   * onDelivered: a block the client's budget abandoned was never injected
   * and must not be counted.
   */
  onTurnContextDelivered?: (result: TurnContextResult, req: TurnContextRequest) => void;
  /**
   * context_pack sibling of onTurnContextDelivered (wave 5 D5): fired ONLY
   * after an ok context_pack response with a non-empty block was written —
   * the SessionStart brief's delivery seam (telemetry + repeat ledger).
   */
  onContextPackDelivered?: (result: TurnContextResult, req: ContextPackRequest) => void;
  /**
   * The server's registered source [CX2-10]. turn_context requests naming a
   * DIFFERENT sourceId are rejected with 'source_mismatch'; the handler always
   * assembles against the bound source regardless.
   */
  boundSourceId?: string;
  /**
   * Shared secret value for turn_context [S3#6] (from ensureIpcSecret).
   * When a turn_context handler is registered without a secret, every
   * turn_context request is rejected 'unauthorized' (fail closed).
   */
  secret?: string;
  /** Optional server-side turn_context budget override (defaults to TURN_CONTEXT_SERVER_BUDGET_MS). */
  turnContextBudgetMs?: number;
  /** Optional server-side context_pack budget override (defaults to CONTEXT_PACK_SERVER_BUDGET_MS). */
  contextPackBudgetMs?: number;
}

/** Canonical socket path for a PGLite data dir. */
export function resolveSocketPath(dataDir: string): string {
  return localIpcSocketPath(join(assertValidPgliteDatabasePathForConfig(dataDir), SOCK_NAME));
}

// -- Engine-uniform paths (#4245, TODOS "engine-uniform IPC listener") --

/**
 * IPC home for brains with no data dir: `~/.gbrain/run` (GBRAIN_HOME
 * honored via configDir). Created 0700 by the server bind / secret
 * provision paths — never world-visible.
 */
export function ipcRunDir(): string {
  return join(configDir(), 'run');
}

/** First 12 hex chars of sha256(value) — path key that never embeds the URL's credentials. */
function hash12(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/**
 * What a Postgres brain's socket and secret file names are hashed from. `database`: the database itself
 * (database-target.ts), so a serve started with GBRAIN_DATABASE_URL and a hook reading config.json meet whatever
 * connection options either URL carries. `url-text`: the URL as written, the only name releases before it used; a
 * serve binds it too and a client tries it second, so the two releases still find each other when the texts are equal.
 */
export type IpcNaming = 'database' | 'url-text';
export const IPC_NAMINGS: readonly IpcNaming[] = ['database', 'url-text'];

function postgresKey(databaseUrl: string, naming: IpcNaming): string {
  return hash12((naming === 'database' ? databaseIdentity(databaseUrl, processEnv()) : null) ?? databaseUrl);
}

/** Minimal config slice the engine-uniform path resolvers key on (loadConfig's shape). */
export interface IpcPathConfig {
  engine?: 'postgres' | 'pglite' | 'rust';
  database_path?: string;
  database_url?: string;
}

/**
 * Canonical socket path for a brain CONFIG (engine-uniform, #4245).
 * PGLite keeps the data-dir socket when it fits the Unix byte budget;
 * longer paths use the shared private fallback. Postgres gets
 * `~/.gbrain/run/resolve-<hash12(database identity)>.sock` (`IpcNaming`) so two
 * brains on one machine never share a socket. Returns null when the config carries no
 * keying material (no config at all, thin-client remote, or a postgres
 * config with no URL) — callers degrade, never guess.
 *
 * Engine is checked FIRST: a postgres config carrying a LEFTOVER
 * database_path must not key off the path — there is no PGLite brain (and
 * no serve) behind it (v0.45.7 gate, preserved).
 *
 * Multi-serve note (#5042): on Postgres every serve binds the resolve
 * socket of its own bound source (`sourceId` → `resolve-<database>-
 * <hash12(source)>.sock`), so serves for different sources of one database
 * coexist. Without `sourceId` this returns the legacy URL-only path, which a
 * serve also binds when it is free (first LIVE provider wins; a later serve
 * defers instead of unlinking it, #4896). The persistence socket ignores
 * `sourceId`: it routes to the single resident owner, so it stays
 * brain-keyed. Bound-source rejection [CX2-10] still applies per request.
 *
 * #7612: `read` is the socket a lean serve (a read-only stdio serve on
 * Postgres, which registers no delegated sync, nudge or sweep kind) binds
 * instead of the two above, keyed like the source socket. It answers only
 * resolve, turn_context and context_pack, so it never takes the
 * delegation-capable sockets from a read-write serve. PGLite has none (a
 * PGLite serve is never lean).
 */
function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[(.*)\]$/, '$1');
  if (!h || h.startsWith('/') || h === 'localhost') return true;
  if (net.isIP(h) === 4) return h.startsWith('127.');
  if (net.isIP(h) === 6) {
    if (h === '::1' || /^(0{1,4}:){7}0{0,3}1$/.test(h)) return true;
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    return !!mapped && mapped[1].startsWith('127.');
  }
  return false;
}

function stripHostPort(entry: string): string {
  const e = entry.trim();
  if (e.startsWith('[')) return e.slice(1, e.indexOf(']') > 0 ? e.indexOf(']') : undefined);
  return (e.match(/:/g) ?? []).length === 1 ? e.slice(0, e.indexOf(':')) : e;
}

const processEnv = (): Record<string, string | undefined> => process.env;

/**
 * True when a Postgres URL dials any non-loopback host, matching postgres.js
 * dial-host precedence (authority host list, else PGHOST, else localhost).
 * Engine-free so hooks never pull in postgres or engine modules.
 */
export function isRemotePostgresUrl(
  url: string | null | undefined,
  env: Record<string, string | undefined> = processEnv(),
): boolean {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;
  const afterScheme = trimmed.indexOf('://') >= 0 ? trimmed.slice(trimmed.indexOf('://') + 3) : '';
  const authority = afterScheme.split(/[?/#]/)[0] ?? '';
  let urlHost = '';
  try { urlHost = decodeURIComponent(authority.slice(authority.lastIndexOf('@') + 1)); } catch { urlHost = authority.slice(authority.lastIndexOf('@') + 1); }
  const raw = urlHost || env.PGHOST || 'localhost';
  if (raw.startsWith('/')) return false;
  const hosts = raw.split(',').map(stripHostPort).filter(Boolean);
  return hosts.length > 0 && hosts.some((h) => !isLoopbackHost(h));
}

/** True when a brain config targets a non-loopback Postgres server. */
export function isRemotePostgresConfig(
  cfg: IpcPathConfig | null | undefined,
  env: Record<string, string | undefined> = processEnv(),
): boolean {
  if (!cfg?.engine) return false;
  switch (cfg.engine) {
    case 'postgres': return isRemotePostgresUrl(cfg.database_url, env);
    case 'pglite':
    case 'rust': return false;
    default: { const unreachable: never = cfg.engine; return unreachable; }
  }
}

/** Remote-Postgres-aware client timeouts and hook deadlines (#11278). */
export function hookBudgetsForConfig(
  cfg: IpcPathConfig | null | undefined,
  local: { sessionStartMs: number; userPromptMs: number },
  env: Record<string, string | undefined> = processEnv(),
): {
  sessionStartMs: number;
  userPromptMs: number;
  turnContextClientMs: number;
  contextPackClientMs: number;
} {
  if (!isRemotePostgresConfig(cfg, env)) {
    return {
      sessionStartMs: local.sessionStartMs,
      userPromptMs: local.userPromptMs,
      turnContextClientMs: TURN_CONTEXT_CLIENT_TIMEOUT_MS,
      contextPackClientMs: CONTEXT_PACK_CLIENT_TIMEOUT_MS,
    };
  }
  return {
    sessionStartMs: Math.max(local.sessionStartMs, 3000),
    userPromptMs: Math.max(local.userPromptMs, 1800),
    turnContextClientMs: REMOTE_TURN_CONTEXT_CLIENT_TIMEOUT_MS,
    contextPackClientMs: REMOTE_CONTEXT_PACK_CLIENT_TIMEOUT_MS,
  };
}

function validLocalIpcDataDir(cfg: IpcPathConfig): string | null {
  if (typeof cfg.database_path !== 'string') return null;
  const trimmed = cfg.database_path.trim();
  if (!trimmed) return null;
  if (inspectPgliteDatabasePath(trimmed) !== null) return null;
  return trimmed;
}

export function resolveSocketPathForConfig(cfg: IpcPathConfig | null | undefined, kind: 'resolve' | 'persistence' | 'read' = 'resolve', sourceId?: string, naming: IpcNaming = 'database'): string | null {
  if (!cfg) return null;
  if (cfg.engine === 'pglite') {
    const dir = validLocalIpcDataDir(cfg);
    return dir && kind !== 'read' ? localIpcSocketPath(join(dir, `.gbrain-${kind}.sock`)) : null;
  }
  if (cfg.engine === 'postgres' && typeof cfg.database_url === 'string' && cfg.database_url) {
    const sourceKey = kind !== 'persistence' && sourceId ? `-${hash12(sourceId)}` : '';
    return localIpcSocketPath(join(ipcRunDir(), `${kind}-${postgresKey(cfg.database_url, naming)}${sourceKey}.sock`));
  }
  // One serve answers for every source: the request names the one to look in first.
  if (isRustNext(cfg) && cfg.database_path && kind === 'resolve') return localIpcSocketPath(join(ipcRunDir(), `resolve-${hash12(cfg.database_path)}.sock`));
  return null;
}

/** Where a client reaches this brain's serve, and the secret that socket's serve asks for (null when no serve ever made one). */
export interface HookIpc {
  socket: string;
  secret: string | null;
}

/**
 * The resolve socket a hook calls (#5042): its own source's socket
 * (`GBRAIN_SOURCE`, else `default`) when a serve listens there, then a lean
 * serve's read socket for that source (#7612), else the legacy socket without
 * a source (an older serve, or a serve bound to a source the hook does not
 * name). Each is looked for under both names (`IpcNaming`), and the secret is
 * the one kept under the name that was found. A delegation client
 * (`delegation: true`) skips the read socket: a lean serve registers no
 * delegated kind. PGLite has a single path (one serve per data dir).
 */
export async function hookIpcForConfig(cfg: IpcPathConfig | null | undefined, sourceId: string | undefined, opts: { delegation?: boolean } = {}): Promise<HookIpc | null> {
  const legacy = resolveSocketPathForConfig(cfg);
  if (!legacy) return null;
  const secret = (naming: IpcNaming) => readIpcSecretForConfig(cfg, naming);
  if (cfg?.engine === 'postgres') {
    const source = sourceId || 'default';
    const tiers: Array<(naming: IpcNaming) => string | null> = [
      naming => resolveSocketPathForConfig(cfg, 'resolve', source, naming),
      ...(opts.delegation ? [] : [(naming: IpcNaming) => resolveSocketPathForConfig(cfg, 'read', source, naming)]),
      naming => resolveSocketPathForConfig(cfg, 'resolve', undefined, naming),
    ];
    for (const tier of tiers) {
      for (const naming of IPC_NAMINGS) {
        const socket = tier(naming);
        if (socket && await socketHasLiveListener(socket)) return { socket, secret: secret(naming) };
      }
    }
  }
  // None is live. A secret left by an earlier serve still says this brain has been served; it goes with the socket of its own name.
  const own = secret('database');
  const old = own ? null : secret('url-text');
  return old ? { socket: resolveSocketPathForConfig(cfg, 'resolve', undefined, 'url-text') ?? legacy, secret: old } : { socket: legacy, secret: own };
}

export async function hookResolveSocketForConfig(cfg: IpcPathConfig | null | undefined, sourceId: string | undefined, opts: { delegation?: boolean } = {}): Promise<string | null> {
  return (await hookIpcForConfig(cfg, sourceId, opts))?.socket ?? null;
}

/**
 * Canonical shared-secret path for a brain config — same engine-uniform
 * keying as resolveSocketPathForConfig (data dir on PGLite, a run-dir file named
 * after the database on Postgres). Null = no keying material.
 */
export function ipcSecretPathForConfig(cfg: IpcPathConfig | null | undefined, naming: IpcNaming = 'database'): string | null {
  if (!cfg) return null;
  if (cfg.engine === 'pglite') {
    const dir = validLocalIpcDataDir(cfg);
    return dir ? ipcSecretPath(dir) : null;
  }
  if (cfg.engine === 'postgres' && typeof cfg.database_url === 'string' && cfg.database_url) {
    return join(ipcRunDir(), `secret-${postgresKey(cfg.database_url, naming)}`);
  }
  if (isRustNext(cfg) && cfg.database_path) return join(ipcRunDir(), `secret-${hash12(cfg.database_path)}`);
  return null;
}

/**
 * Server-side (engine-uniform): ensure the secret at the config-keyed path.
 * Null = no keying material (caller starts no listener); throws only when
 * the file can neither be read nor created (turn_context disabled, never
 * "skip auth" — same contract as ensureIpcSecret).
 */
export function ensureIpcSecretForConfig(cfg: IpcPathConfig | null | undefined, naming: IpcNaming = 'database'): string | null {
  const p = ipcSecretPathForConfig(cfg, naming);
  if (!p) return null;
  return ensureIpcSecretAtPath(p);
}

/** Client-side (engine-uniform): read the config-keyed secret; null when absent. */
export function readIpcSecretForConfig(cfg: IpcPathConfig | null | undefined, naming: IpcNaming = 'database'): string | null {
  const p = ipcSecretPathForConfig(cfg, naming);
  if (!p) return null;
  try {
    const s = readFileSync(p, 'utf8').trim();
    return s || null;
  } catch {
    return null;
  }
}

// ── Shared secret [S3#6] ──────────────────────────────────────────────────

/** Canonical shared-secret file path for a PGLite data dir. */
export function ipcSecretPath(dataDir: string): string {
  return join(dataDir, SECRET_NAME);
}

/**
 * Server-side: read the shared secret, creating a fresh 32-byte random hex
 * secret at `<dataDir>/.gbrain-ipc-secret` (mode 0600) if absent. Throws only
 * when the file can neither be read nor created (callers treat that as
 * "turn_context disabled", never as "skip auth").
 */
export function ensureIpcSecret(dataDir: string): string {
  return ensureIpcSecretAtPath(ipcSecretPath(assertValidPgliteDatabasePathForConfig(dataDir)));
}

/** Path-keyed body shared by the data-dir and config-keyed secret provisioners. */
function ensureIpcSecretAtPath(p: string): string {
  try {
    const existing = readFileSync(p, 'utf8').trim();
    if (existing) {
      try { chmodSync(p, 0o600); } catch { /* best effort */ }
      return existing;
    }
  } catch { /* absent or unreadable — create below */ }
  const secret = randomBytes(32).toString('hex');
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 });
  writeFileSync(p, secret + '\n', { mode: 0o600 });
  try { chmodSync(p, 0o600); } catch { /* best effort */ }
  return secret;
}

/** Client-side: read the shared secret; null when absent (no server has created it). */
export function readIpcSecret(dataDir: string): string | null {
  if (typeof dataDir !== 'string' || inspectPgliteDatabasePath(dataDir) !== null) return null;
  try {
    const s = readFileSync(ipcSecretPath(dataDir.trim()), 'utf8').trim();
    return s || null;
  } catch {
    return null;
  }
}

/** Constant-time secret comparison (length mismatch short-circuits — leaks length only). */
function secretMatches(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== 'string' || !candidate || !expected) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

// ── Clients ───────────────────────────────────────────────────────────────

/**
 * v1 client: ship candidates to a running serve, get pointers back. Returns
 * IPC_UNAVAILABLE when no server is listening (caller falls through the ladder);
 * a real PointerBlock | null otherwise. Never throws — fail-soft to UNAVAILABLE.
 */
export async function resolveViaIpc(
  socketPath: string,
  req: ResolveRequest,
  opts: { timeoutMs?: number } = {},
): Promise<PointerBlock | null | typeof IPC_UNAVAILABLE> {
  const resp = await roundTrip(socketPath, JSON.stringify(req), opts.timeoutMs ?? CLIENT_TIMEOUT_MS);
  if (resp === IPC_UNAVAILABLE) return IPC_UNAVAILABLE;
  if (resp && (resp as ResolveResponse).ok) return (resp as ResolveResponse).block ?? null;
  return IPC_UNAVAILABLE;
}

/** Client-facing turn_context request shape (kind/protocol are filled in by the helper). */
export type TurnContextClientRequest = Omit<TurnContextRequest, 'kind' | 'protocol'>;

/**
 * Typed degraded marker for a v1 server answering a v2 request [A9] — the
 * response parsed but carried no protocol echo, so its (empty) block must
 * not be trusted as "nothing relevant".
 */
export interface TurnContextStaleServe {
  degraded: 'stale_serve';
}

export type TurnContextIpcResult =
  | TurnContextResponse
  | TurnContextStaleServe
  | typeof IPC_UNAVAILABLE;

/**
 * v2 client: request an assembled turn-context block from a running serve.
 * Mirrors resolveViaIpc's fail-soft style — socket/timeout/parse trouble is
 * IPC_UNAVAILABLE, a protocol-less response is { degraded: 'stale_serve' },
 * everything else is the server's typed TurnContextResponse (including
 * ok:false rejections like 'unauthorized' / 'source_mismatch', which callers
 * may want to surface). Never throws.
 *
 * [G11] The request is clamped below the 256KB message cap before send by
 * trimming window turns oldest-first.
 */
export async function requestTurnContext(
  socketPath: string,
  req: TurnContextClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<TurnContextIpcResult> {
  const full: TurnContextRequest = {
    kind: 'turn_context',
    protocol: 2,
    ...req,
    window: Array.isArray(req.window) ? [...req.window] : [],
  };
  let line = JSON.stringify(full);
  // Trim to the message cap [G11] in priority order: the ADVISORY dedupe
  // payload (priorContextText) is dropped BEFORE any essential window turn —
  // evicting the window first would silently hollow out candidate extraction
  // (empty blocks with ok:true) to preserve a hint. Then window turns,
  // oldest-first.
  if (Buffer.byteLength(line, 'utf8') + 1 > MAX_MSG_BYTES && full.priorContextText) {
    delete full.priorContextText;
    line = JSON.stringify(full);
  }
  while (Buffer.byteLength(line, 'utf8') + 1 > MAX_MSG_BYTES && full.window.length > 0) {
    full.window.shift();
    line = JSON.stringify(full);
  }
  if (Buffer.byteLength(line, 'utf8') + 1 > MAX_MSG_BYTES) return IPC_UNAVAILABLE;

  const resp = await roundTrip(socketPath, line, opts.timeoutMs ?? TURN_CONTEXT_CLIENT_TIMEOUT_MS);
  if (resp === IPC_UNAVAILABLE) return IPC_UNAVAILABLE;
  if (!resp || typeof resp !== 'object') return IPC_UNAVAILABLE;
  // Stale-serve detection [A9]: no protocol echo → a v1 server handled this
  // as a resolve request; its block is meaningless for turn_context.
  if ((resp as { protocol?: unknown }).protocol !== 2) return { degraded: 'stale_serve' };
  return resp as TurnContextResponse;
}

/** Client-facing context_pack request shape (kind/protocol filled in by the helper). */
export type ContextPackClientRequest = Omit<ContextPackRequest, 'kind' | 'protocol'>;

export type ContextPackIpcResult =
  | ContextPackResponse
  | TurnContextStaleServe
  | typeof IPC_UNAVAILABLE;

/**
 * v0.45.7 client: request a boundary context pack (or a PreCompact entity bank)
 * from a running serve. Same fail-soft ladder as requestTurnContext: transport
 * trouble → IPC_UNAVAILABLE; missing protocol echo → stale_serve; otherwise
 * the server's typed response. Never throws. Window trims oldest-first under
 * the message cap [G11].
 */
export async function requestContextPack(
  socketPath: string,
  req: ContextPackClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<ContextPackIpcResult> {
  const full: ContextPackRequest = {
    kind: 'context_pack',
    protocol: 2,
    ...req,
    ...(req.window ? { window: [...req.window] } : {}),
  };
  let line = JSON.stringify(full);
  while (
    Buffer.byteLength(line, 'utf8') + 1 > MAX_MSG_BYTES &&
    Array.isArray(full.window) &&
    full.window.length > 0
  ) {
    full.window.shift();
    line = JSON.stringify(full);
  }
  if (Buffer.byteLength(line, 'utf8') + 1 > MAX_MSG_BYTES) return IPC_UNAVAILABLE;

  const resp = await roundTrip(socketPath, line, opts.timeoutMs ?? CONTEXT_PACK_CLIENT_TIMEOUT_MS);
  if (resp === IPC_UNAVAILABLE) return IPC_UNAVAILABLE;
  if (!resp || typeof resp !== 'object') return IPC_UNAVAILABLE;
  if ((resp as { protocol?: unknown }).protocol !== 2) return { degraded: 'stale_serve' };
  return resp as ContextPackResponse;
}

// ── Delegated-sync clients ────────────────────────────────────────────────

/** Client-facing shapes (kind/protocol filled in by the helpers). */
export type SyncStartClientRequest = Omit<SyncStartRequest, 'kind' | 'protocol'>;
export type SyncStatusClientRequest = Omit<SyncStatusRequest, 'kind' | 'protocol'>;
export type SyncAbortClientRequest = Omit<SyncAbortRequest, 'kind' | 'protocol'>;

export type SyncStartIpcResult = SyncStartResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;
export type SyncStatusIpcResult = SyncStatusResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;
export type SyncAbortIpcResult = SyncAbortResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;
export type SyncNudgeClientRequest = Omit<SyncNudgeRequest, 'kind' | 'protocol'>;
export type SyncNudgeIpcResult = SyncNudgeResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;

/**
 * Delegated-sync clients: same fail-soft ladder as requestTurnContext —
 * transport trouble → IPC_UNAVAILABLE; a response without the protocol echo
 * (a pre-delegation serve answered `unknown_kind:*` or treated the line as a
 * resolve request) → { degraded: 'stale_serve' }; otherwise the server's
 * typed response, INCLUDING ok:false rejections ('busy', 'unauthorized',
 * 'unknown_job', …) that the sync CLI turns into remediation text. Never throw.
 */
export async function requestSyncStart(
  socketPath: string,
  req: SyncStartClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<SyncStartIpcResult> {
  const line = JSON.stringify({ kind: 'sync_start', protocol: 2, ...req } satisfies SyncStartRequest);
  return syncRoundTrip<SyncStartResponse>(socketPath, line, opts.timeoutMs ?? SYNC_START_CLIENT_TIMEOUT_MS);
}

export async function requestSyncStatus(
  socketPath: string,
  req: SyncStatusClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<SyncStatusIpcResult> {
  const line = JSON.stringify({ kind: 'sync_status', protocol: 2, ...req } satisfies SyncStatusRequest);
  return syncRoundTrip<SyncStatusResponse>(socketPath, line, opts.timeoutMs ?? SYNC_STATUS_CLIENT_TIMEOUT_MS);
}

export async function requestSyncAbort(
  socketPath: string,
  req: SyncAbortClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<SyncAbortIpcResult> {
  const line = JSON.stringify({ kind: 'sync_abort', protocol: 2, ...req } satisfies SyncAbortRequest);
  return syncRoundTrip<SyncAbortResponse>(socketPath, line, opts.timeoutMs ?? SYNC_ABORT_CLIENT_TIMEOUT_MS);
}

/** GBRA-133 PR 2a: record a wanted marker through the serve (same fail-soft ladder; an older serve reads stale_serve). */
export async function requestSyncNudge(
  socketPath: string,
  req: SyncNudgeClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<SyncNudgeIpcResult> {
  const line = JSON.stringify({ kind: 'sync_nudge', protocol: 2, ...req } satisfies SyncNudgeRequest);
  return syncRoundTrip<SyncNudgeResponse>(socketPath, line, opts.timeoutMs ?? SYNC_START_CLIENT_TIMEOUT_MS);
}

// ── Delegated-sweep clients (#677) — same fail-soft ladder as sync ─────────

export type SweepStartClientRequest = Omit<SweepStartRequest, 'kind' | 'protocol'>;
export type SweepStatusClientRequest = Omit<SweepStatusRequest, 'kind' | 'protocol'>;

export type SweepStartIpcResult = SweepStartResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;
export type SweepStatusIpcResult = SweepStatusResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;

export async function requestSweepStart(
  socketPath: string,
  req: SweepStartClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<SweepStartIpcResult> {
  const line = JSON.stringify({ kind: 'sweep_start', protocol: 2, ...req } satisfies SweepStartRequest);
  return syncRoundTrip<SweepStartResponse>(socketPath, line, opts.timeoutMs ?? SWEEP_START_CLIENT_TIMEOUT_MS);
}

export async function requestSweepStatus(
  socketPath: string,
  req: SweepStatusClientRequest,
  opts: { timeoutMs?: number } = {},
): Promise<SweepStatusIpcResult> {
  const line = JSON.stringify({ kind: 'sweep_status', protocol: 2, ...req } satisfies SweepStatusRequest);
  return syncRoundTrip<SweepStatusResponse>(socketPath, line, opts.timeoutMs ?? SWEEP_STATUS_CLIENT_TIMEOUT_MS);
}

export type PolicyHookIpcResult = PolicyHookResponse | TurnContextStaleServe | typeof IPC_UNAVAILABLE;

/** GST-4183 3c-B: ask the serve for the policy hook's answer. Never throws; trouble is IPC_UNAVAILABLE or stale_serve. */
export async function requestPolicyHook(
  socketPath: string,
  req: Omit<PolicyHookRequest, 'kind' | 'protocol'>,
  opts: { timeoutMs?: number } = {},
): Promise<PolicyHookIpcResult> {
  const line = JSON.stringify({ kind: 'policy_hook', protocol: 2, ...req } satisfies PolicyHookRequest);
  return syncRoundTrip<PolicyHookResponse>(socketPath, line, opts.timeoutMs ?? POLICY_HOOK_CLIENT_TIMEOUT_MS);
}

async function syncRoundTrip<Resp extends { ok: boolean; protocol: 2 }>(
  socketPath: string,
  line: string,
  timeoutMs: number,
): Promise<Resp | TurnContextStaleServe | typeof IPC_UNAVAILABLE> {
  if (Buffer.byteLength(line, 'utf8') + 1 > MAX_MSG_BYTES) return IPC_UNAVAILABLE;
  const resp = await roundTrip(socketPath, line, timeoutMs);
  if (resp === IPC_UNAVAILABLE) return IPC_UNAVAILABLE;
  if (!resp || typeof resp !== 'object') return IPC_UNAVAILABLE;
  if ((resp as { protocol?: unknown }).protocol !== 2) return { degraded: 'stale_serve' };
  return resp as Resp;
}

/** One request line out, one response line back. Fail-soft to IPC_UNAVAILABLE. */
function roundTrip(
  socketPath: string,
  requestLine: string,
  timeoutMs: number,
): Promise<unknown | typeof IPC_UNAVAILABLE> {
  try { socketPath = prepareLocalIpcPath(socketPath); }
  catch { return Promise.resolve(IPC_UNAVAILABLE); }
  // POSIX fast-path only: a Unix domain socket is a real filesystem entry, so
  // existsSync() lets the common "no server running" case skip a syscall.
  // On win32, Bun binds a plain path as a real AF_UNIX socket (afunix.sys
  // reparse-point file) that Bun's existsSync()/statSync() cannot see, so
  // existsSync() is always false here even while a live server is listening
  // and a real connection would succeed. Gating on it on Windows made every
  // IPC call fail closed unconditionally (verified: a listen()+connect()
  // round trip against the same plain path succeeds on Bun 1.3.14 / Windows
  // 11, while existsSync() on that path returns false throughout). Skip the
  // pre-check there and let the connection-level error/timeout handlers
  // below do the real "no server" detection.
  if (process.platform !== 'win32' && !existsSync(socketPath)) {
    return Promise.resolve(IPC_UNAVAILABLE);
  }
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const finish = (v: unknown | typeof IPC_UNAVAILABLE) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* noop */ }
      resolve(v);
    };
    const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 1;
    const sock = new net.Socket();
    sock.setTimeout(ms);
    sock.setEncoding('utf8');
    sock.once('connect', () => {
      if (settled) return;
      try { sock.write(requestLine + '\n'); } catch { finish(IPC_UNAVAILABLE); }
    });
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > MAX_MSG_BYTES) return finish(IPC_UNAVAILABLE);
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try {
        return finish(JSON.parse(buf.slice(0, nl)));
      } catch {
        return finish(IPC_UNAVAILABLE);
      }
    });
    // Any error (ENOENT, ECONNREFUSED, stale socket), timeout, or close before
    // a response → treat as unavailable, fall through the ladder.
    sock.on('timeout', () => finish(IPC_UNAVAILABLE));
    sock.on('error', () => finish(IPC_UNAVAILABLE));
    sock.on('close', () => finish(IPC_UNAVAILABLE));
    try { sock.connect(socketPath); } catch { finish(IPC_UNAVAILABLE); }
  });
}

// ── Server ────────────────────────────────────────────────────────────────

/**
 * Server: start an IPC listener on `socketPath`. Probes the path for an owner
 * first — unless the connect is hard-refused (nothing listens), returns null
 * and leaves the socket untouched: a serve that accepts, or one too busy to
 * accept within the probe budget, is the IPC provider (#4896). Only a dead
 * owner's leftover entry is cleaned up; then hardens the parent dir to 0700, and chmods
 * the socket 0600 BEFORE announcing readiness [S3#6]. Returns the net.Server
 * (caller closes on shutdown). Errors are swallowed (best-effort feature) —
 * returns null if the socket can't be bound.
 *
 * Two call shapes [ENG-3]:
 *   - legacy positional: (socketPath, resolveHandler, onDelivered?) — v1
 *     callers unchanged.
 *   - handler map: (socketPath, { resolve, turn_context? }, opts?) — v2.
 */
export async function startResolveIpcServer(
  socketPath: string,
  handler: ResolveHandler,
  onDelivered?: (block: PointerBlock, req: ResolveRequest) => void,
): Promise<net.Server | null>;
export async function startResolveIpcServer(
  socketPath: string,
  handlers: IpcHandlers,
  opts?: IpcServerOpts,
): Promise<net.Server | null>;
export async function startResolveIpcServer(
  socketPath: string,
  handlerOrHandlers: ResolveHandler | IpcHandlers,
  onDeliveredOrOpts?: ((block: PointerBlock, req: ResolveRequest) => void) | IpcServerOpts,
): Promise<net.Server | null> {
  const handlers: IpcHandlers =
    typeof handlerOrHandlers === 'function' ? { resolve: handlerOrHandlers } : handlerOrHandlers;
  const opts: IpcServerOpts =
    typeof onDeliveredOrOpts === 'function'
      ? { onDelivered: onDeliveredOrOpts }
      : onDeliveredOrOpts ?? {};

  const binding = await claimLocalIpcBinding(socketPath).catch(() => null);
  if (!binding) return null;
  socketPath = binding.socketPath;

  // Only a provably dead owner is displaced (#4896 — a transient serve used
  // to unlink the long-lived one's socket and take the pathname with it on
  // exit). 'live' AND 'unknown' (probe timed out: a serve whose event loop
  // is busy) both defer — this serve runs without IPC rather than risk it.
  // The native claim serializes this probe and stale cleanup with binding.
  if ((await probeSocketOwner(socketPath)) !== 'dead') { await binding.release(); return null; }
  // Bun 1.3.11 cannot stat a stale Windows AF_UNIX reparse point. The native
  // binding verifies its exact tag and deletes through that same handle.
  // A denied or unexpected leaf never authorizes stale cleanup.
  if (binding.removeStaleWindowsSocket) {
    try { binding.removeStaleWindowsSocket(); }
    catch { await binding.release(); return null; }
  } else if (!isWindowsIpcPipe(socketPath)) try { unlinkSync(socketPath); } catch { /* nothing stale, or not ours to remove */ }

  return new Promise((resolve) => {
    const server = net.createServer((conn) => {
      let buf = '';
      // One request per connection: once a line is being handled, later data
      // events are ignored. Without this, bytes arriving after the newline
      // while the async handler is mid-await would re-find the SAME first
      // line and process it concurrently — duplicate handler work, duplicate
      // response writes, and duplicated delivery-point event logging.
      let handled = false;
      conn.setEncoding('utf8');
      conn.on('data', async (chunk: string) => {
        if (handled) return;
        buf += chunk;
        if (buf.length > MAX_MSG_BYTES) { conn.destroy(); return; }
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        handled = true;
        const line = buf.slice(0, nl);
        let resp: string;
        let delivered: { block: PointerBlock; req: ResolveRequest } | null = null;
        let deliveredTurnContext: { result: TurnContextResult; req: TurnContextRequest } | null = null;
        let deliveredPack: { result: TurnContextResult; req: ContextPackRequest } | null = null;
        try {
          const parsed = JSON.parse(line) as IpcRequest;
          const kind = (parsed as { kind?: unknown }).kind ?? 'resolve';
          if (kind === 'resolve') {
            const req = parsed as ResolveRequest;
            // [CX2-10] Same source binding as turn_context: a bound server
            // serves ITS registered source only — a resolve request naming a
            // different source is rejected, never re-routed. Unbound servers
            // (legacy positional callers) keep the v1 pass-through behavior.
            if (req.sourceId && opts.boundSourceId && req.sourceId !== opts.boundSourceId) {
              resp = JSON.stringify({ ok: false, error: 'source_mismatch' } satisfies ResolveResponse);
            } else {
              const block = await handlers.resolve(req);
              const out: ResolveResponse = { ok: true, block };
              resp = JSON.stringify(out);
              if (block) delivered = { block, req };
            }
          } else if (kind === 'turn_context') {
            const req = parsed as TurnContextRequest;
            const tcResp = await handleTurnContext(req, handlers, opts);
            resp = JSON.stringify(tcResp);
            // Feedback-loop seam: only an ok response carrying a non-empty
            // block counts as a candidate delivery (rejections, degraded-null
            // and empty blocks injected nothing).
            if (tcResp.ok && tcResp.block && tcResp.block.text) {
              deliveredTurnContext = { result: tcResp.block, req };
            }
          } else if (kind === 'context_pack') {
            const req = parsed as ContextPackRequest;
            const cpResp = await handleContextPack(req, handlers, opts);
            resp = JSON.stringify(cpResp);
            if (cpResp.ok && cpResp.block && cpResp.block.text) deliveredPack = { result: cpResp.block, req };
          } else if (kind === 'sync_start') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as SyncStartRequest, handlers.sync_start, opts),
            );
          } else if (kind === 'sync_status') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as SyncStatusRequest, handlers.sync_status, opts),
            );
          } else if (kind === 'sync_abort') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as SyncAbortRequest, handlers.sync_abort, opts),
            );
          } else if (kind === 'sync_nudge') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as SyncNudgeRequest, handlers.sync_nudge, opts),
            );
          } else if (kind === 'sweep_start') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as SweepStartRequest, handlers.sweep_start, opts),
            );
          } else if (kind === 'sweep_status') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as SweepStatusRequest, handlers.sweep_status, opts),
            );
          } else if (kind === 'policy_hook') {
            resp = JSON.stringify(
              await handleSyncKind(parsed as PolicyHookRequest, handlers.policy_hook, opts),
            );
          } else {
            resp = JSON.stringify({ ok: false, error: `unknown_kind:${String(kind)}` });
          }
        } catch (e) {
          resp = JSON.stringify({ ok: false, error: (e as Error).message });
        }
        try {
          conn.write(resp + '\n');
          // Write accepted — the client (250ms budget) may still have hung
          // up, but this is the closest observable delivery point.
          if (delivered && opts.onDelivered) {
            try { opts.onDelivered(delivered.block, delivered.req); } catch { /* telemetry only */ }
          }
          if (deliveredTurnContext && opts.onTurnContextDelivered) {
            try { opts.onTurnContextDelivered(deliveredTurnContext.result, deliveredTurnContext.req); } catch { /* telemetry only */ }
          }
          if (deliveredPack && opts.onContextPackDelivered) {
            try { opts.onContextPackDelivered(deliveredPack.result, deliveredPack.req); } catch { /* telemetry only */ }
          }
        } catch { /* client gone — do NOT log undelivered pointers */ }
        conn.end();
      });
      conn.on('error', () => { try { conn.destroy(); } catch { /* noop */ } });
    });
    let listened = false;
    server.once('close', () => { void binding.release(); });
    server.on('error', (e: NodeJS.ErrnoException) => {
      if (processEnv().GBRAIN_DEBUG === '1') {
        process.stderr.write(`[resolve-ipc] listen failed (${e.code ?? 'unknown'}) at ${socketPath}\n`);
      }
      if (server.listening) server.close();
      else if (!listened) void binding.release();
      resolve(null);
    });
    try { server.listen(socketPath, () => {
      listened = true;
      // Mode set BEFORE readiness is announced (the resolve() below) [S3#6].
      try { if (process.platform !== 'win32') chmodSync(socketPath, 0o600); }
      catch { server.close(); resolve(null); return; }
      resolve(server);
    }); } catch { if (!listened) void binding.release(); resolve(null); }
  });
}

/** turn_context server path: auth [S3#6] → source binding [CX2-10] → budgeted assembly [G11]. */
async function handleTurnContext(
  req: TurnContextRequest,
  handlers: IpcHandlers,
  opts: IpcServerOpts,
): Promise<TurnContextResponse> {
  if (!handlers.turn_context) {
    return { ok: false, protocol: 2, error: 'unsupported_kind' };
  }
  if (req.protocol !== 2) {
    return { ok: false, protocol: 2, error: 'unsupported_protocol' };
  }
  // Fail closed: no configured secret means NO turn_context service, not open service.
  if (!opts.secret || !secretMatches(req.secret, opts.secret)) {
    return { ok: false, protocol: 2, error: 'unauthorized' };
  }
  // [CX2-10] The server serves ITS registered source only. A request naming a
  // different source is an authorization error, not a routing hint.
  if (req.sourceId && opts.boundSourceId && req.sourceId !== opts.boundSourceId) {
    return { ok: false, protocol: 2, error: 'source_mismatch' };
  }
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const serverBudgetMs = opts.turnContextBudgetMs ?? TURN_CONTEXT_SERVER_BUDGET_MS;
    const budget = new Promise<'__budget__'>((r) => {
      budgetTimer = setTimeout(() => r('__budget__'), serverBudgetMs);
      budgetTimer.unref?.();
    });
    const result = await Promise.race([handlers.turn_context(req), budget]);
    if (result === '__budget__') {
      return { ok: true, protocol: 2, block: null, degradedReason: 'server_budget' };
    }
    return {
      ok: true,
      protocol: 2,
      block: result,
      ...(result?.degradedReason ? { degradedReason: result.degradedReason } : {}),
    };
  } catch (e) {
    return { ok: false, protocol: 2, error: (e as Error).message };
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }
}

/**
 * context_pack server path — same ladder as turn_context (auth [S3#6] →
 * source binding [CX2-10] → budgeted work), with a WIDER budget (cards) and
 * partial-pack semantics: the registered handler passes the budget into the
 * assembler as a wall-clock deadline, so the race below is only the backstop
 * for a hung handler, not the primary degrade mechanism (eng 4A).
 */
async function handleContextPack(
  req: ContextPackRequest,
  handlers: IpcHandlers,
  opts: IpcServerOpts,
): Promise<ContextPackResponse> {
  if (!handlers.context_pack) {
    return { ok: false, protocol: 2, error: 'unsupported_kind' };
  }
  if (req.protocol !== 2) {
    return { ok: false, protocol: 2, error: 'unsupported_protocol' };
  }
  if (!opts.secret || !secretMatches(req.secret, opts.secret)) {
    return { ok: false, protocol: 2, error: 'unauthorized' };
  }
  if (req.sourceId && opts.boundSourceId && req.sourceId !== opts.boundSourceId) {
    return { ok: false, protocol: 2, error: 'source_mismatch' };
  }
  let budgetTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const baseBudgetMs = opts.contextPackBudgetMs ?? CONTEXT_PACK_SERVER_BUDGET_MS;
    const serverBudgetMs = req.coreOnly === true ? Math.max(baseBudgetMs, CORE_ONLY_SERVER_BUDGET_MS) : baseBudgetMs;
    const budget = new Promise<'__budget__'>((r) => {
      budgetTimer = setTimeout(() => r('__budget__'), serverBudgetMs + 200);
      budgetTimer.unref?.();
    });
    const progress: { assembled?: TurnContextResult | null; timedOut?: boolean } = {};
    const result = await Promise.race([handlers.context_pack(req, progress), budget]);
    if (result === '__budget__') {
      progress.timedOut = true;
      return { ok: true, protocol: 2, block: progress.assembled ?? null, degradedReason: 'server_budget' };
    }
    return {
      ok: true,
      protocol: 2,
      block: result,
      ...(result?.degradedReason ? { degradedReason: result.degradedReason } : {}),
    };
  } catch (e) {
    return { ok: false, protocol: 2, error: (e as Error).message };
  } finally {
    if (budgetTimer) clearTimeout(budgetTimer);
  }
}

/**
 * Shared auth ladder for the delegated-sync kinds — same fail-closed posture
 * as turn_context (handler absent → unsupported_kind; protocol mismatch →
 * unsupported_protocol; missing/wrong secret → unauthorized). No budget race:
 * the handlers are O(1) in-memory operations in serve-sync-runner.ts.
 */
async function handleSyncKind<Req extends { protocol: number; secret: string }, Resp extends { ok: boolean; protocol: 2 }>(
  req: Req,
  handler: ((req: Req) => Resp | Promise<Resp>) | undefined,
  opts: IpcServerOpts,
): Promise<Resp | { ok: false; protocol: 2; error: string }> {
  if (!handler) return { ok: false, protocol: 2, error: 'unsupported_kind' };
  if (req.protocol !== 2) return { ok: false, protocol: 2, error: 'unsupported_protocol' };
  if (!opts.secret || !secretMatches(req.secret, opts.secret)) {
    return { ok: false, protocol: 2, error: 'unauthorized' };
  }
  try {
    return await handler(req);
  } catch (e) {
    return { ok: false, protocol: 2, error: (e as Error).message };
  }
}

/**
 * Is something listening at `socketPath`? The same owner probe the pre-bind
 * check uses: a leftover socket FILE (dead owner) is not a live provider, so
 * callers must use this rather than existsSync() to decide "a serve is
 * here". 'unknown' (probe timed out) counts as live — the conservative
 * reading, identical to the bind path's "never displace on a timeout".
 */
export async function socketHasLiveListener(socketPath: string): Promise<boolean> {
  try { socketPath = prepareLocalIpcPath(socketPath, false, true); }
  catch { return true; } // Unsafe or inaccessible paths never authorize takeover.
  return (await probeSocketOwner(socketPath)) !== 'dead';
}

/**
 * Who owns `socketPath`? 'live' — something accepted the connect (a serve).
 * 'dead' — the connect was hard-refused (ENOENT / ECONNREFUSED / ENOTSOCK:
 * nothing listens; the entry is a dead owner's leftover the caller may
 * remove). 'unknown' — the CLIENT_TIMEOUT_MS budget lapsed with the connect
 * neither accepted nor refused (a live serve too busy to accept). The caller must
 * never clean up on 'unknown': a timeout read as "dead" let a transient
 * serve displace a long-lived one, the very #4896 symptom. The server side
 * tolerates the data-less probe: one-request-per-connection means a
 * connection that closes before its first line is just destroyed.
 */
type SocketOwner = 'live' | 'dead' | 'unknown';
function probeSocketOwner(socketPath: string): Promise<SocketOwner> {
  const unix = process.platform !== 'win32';
  if (unix && unixSocketProbeState(socketPath) === 'unknown') return Promise.resolve('unknown');
  return new Promise((resolve) => {
    let settled = false;
    const probe = new net.Socket();
    const finish = (owner: SocketOwner) => {
      if (settled) return;
      settled = true;
      try { probe.destroy(); } catch { /* noop */ }
      resolve(owner);
    };
    // Listeners BEFORE connect(): under `bun test` Bun can emit the ENOENT
    // for an absent path synchronously inside connect(), which would be an
    // unhandled 'error' if attached afterwards.
    probe.once('connect', () => finish('live'));
    const failed = (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      const entry = unix ? unixSocketProbeState(socketPath) : undefined;
      // Bun can report ENOENT for an existing socket denied by permissions.
      // Recheck after connect as permissions may have changed during the probe.
      if (entry === 'unknown') { finish('unknown'); return; }
      finish(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'].includes(code) ? 'dead' : 'unknown');
    };
    probe.once('error', failed);
    probe.once('timeout', () => finish('unknown'));
    probe.setTimeout(CLIENT_TIMEOUT_MS);
    try { probe.connect(socketPath); } catch (error) { failed(error); }
  });
}
