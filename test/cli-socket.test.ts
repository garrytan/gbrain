/**
 * Warm CLI socket: the guards that decide whether a CLI may talk to a serve.
 *
 * 1. Protects: the identity refuses, and names, a different brain, database
 *    (a port only off a Supavisor pooler host), config home, config bytes,
 *    read-behavior env or version (never the password, a provider key's value,
 *    connection sizing or driver-only URL parameters); the run directory, the directories
 *    above it and the socket checks refuse symlinks, foreign owners, open
 *    permissions and a socket swapped after bind; the serve rejects a peer
 *    whose kernel-reported uid differs, refuses to start when peer credentials
 *    cannot be read or on a mount brain, refuses a mismatched identity, holds a
 *    request's slot until its work settles, and the CLI never connects without
 *    a peer-credential reader, bounds the whole exchange, and treats a dying
 *    serve or a malformed frame as its cold path.
 * 2. Fails when: a token input is dropped, a check follows a symlink or skips
 *    the uid comparison, the peer-credential branch is removed, or a frame
 *    field the CLI reads goes unchecked.
 * 3. The Postgres E2E (test/e2e/cli-socket-postgres.test.ts) exercises the
 *    happy path and fallbacks end to end; another uid cannot be produced there.
 * 4. Seams: startCliSocketServer's peerCred/identity/execute/home/brainId
 *    options, exchangeCliSocket's peerCred argument, FsGuardDeps.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetGuardrailProvidersForTests, loadGuardrailProvidersFromEnv } from '../src/core/guardrails.ts';
import { behaviorEnvMismatch, cliSocketIdentity, cliSocketIdentityMismatch, databaseTarget, HARMLESS_CONFIG_KEYS, READ_BEHAVIOR_ENV, type CliSocketIdentity, readSettingsChanged } from '../src/core/cli-socket/identity.ts';
import {
  ancestorProblem, cliSocketPath, connectProblem, ensurePrivateDir, privateDirProblem, privateSocketProblem, trustedAncestorProblem, verifyBoundSocket, type FsGuardDeps,
} from '../src/core/cli-socket/fs-guard.ts';
import { peerCredSupport } from '../src/core/cli-socket/peer-cred.ts';
import { startCliSocketServer, type CliSocketBinding } from '../src/core/cli-socket/server.ts';
import { cliSocketRoundTripMs, exchangeCliSocket, noteCliSocketRefusal, renderOp } from '../src/cli/cli-socket-client.ts';
import { readRefusals, REFUSALS_FILE } from '../src/core/cli-socket/refusals.ts';
import { FILE_CONFIG_BY_ENGINE, MERGED_CONFIG_BY_ENGINE } from '../src/core/published-config.ts';
import { cliSocketRefusalsEntry } from '../src/commands/doctor/checks/cli-socket-refusals.ts';
import { loadOperation } from '../src/core/operation-load.ts';
import { isCliSocketRequest, isResultFrame, reviveOperationError, serializeOperationError, type CliSocketRequest, type ResultFrame } from '../src/core/cli-socket/protocol.ts';
import { queueFirstFallbackHop, takeChatFallbackHopNotices, __resetChatFallbackHopNoticeForTests } from '../src/core/ai/fallback-hop-queue.ts';
import { _uninstallOutputCaptureForTests, installOutputCapture, OutputCapture, withOutputCapture } from '../src/core/cli-socket/output-capture.ts';
import { opError, OperationError } from '../src/core/ops/contract.ts';
import { loadConfig, loadConfigWithEngine, type GBrainConfig } from '../src/core/config.ts';
import { VERSION } from '../src/version.ts';
import { withEnv } from './helpers/with-env.ts';

const uid = process.getuid!();
const engine = { kind: 'postgres', connectedDatabaseUrl: 'postgresql://alice-example@db.acme-example.test/brain' } as unknown as BrainEngine;
const okFrame: ResultFrame = { v: 1, kind: 'result', result: ['ok'], meta: null, notices: [], output: [], source: null };

/** A run directory under a private home, as the serve lays it out: <root>/home/.gbrain/run. */
function runDir(): string {
  const dir = join(root, 'home', '.gbrain', 'run');
  ensurePrivateDir(dir);
  return dir;
}
let root: string;

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-cli-sock-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); _uninstallOutputCaptureForTests(); });

function homeWithConfig(name: string, body = '{"engine":"postgres"}'): { dir: string; file: string } {
  const dir = join(root, name, '.gbrain');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), body);
  return { dir, file: join(dir, 'config.json') };
}

/**
 * GBRAIN_* names in src that cannot change what a socket read answers or where
 * its text goes: writes, sync, jobs, workers, locks, doctor, setup and hooks,
 * other transports (HTTP, MCP surface, thin client), the database URL variables
 * (compared as a database target), connection sizing and driver tuning,
 * location variables compared by what they resolve to (GBRAIN_HOME as the config
 * home, GBRAIN_BRAIN_ID as the brain id, GBRAIN_MOUNTS_PATH for mount brains the
 * socket never serves, GBRAIN_CWD_ENV_QUARANTINED whose effect is already in the
 * env it left), diagnostics, settings only the CLI's own renderer reads (GBRAIN_FAIL_ON_EMPTY:
 * the warm path renders and sets the exit code in the CLI, with the CLI's
 * environment), what `gbrain call` accepts from a serve over the other socket
 * (GBRAIN_CALL_SERVE_PROVIDERS), and constants that only share the prefix. Families are listed
 * by prefix only where no member reads; anything else is named.
 */
const NOT_READ_BEHAVIOR_PREFIXES = [
  'GBRAIN_ALLOW', 'GBRAIN_AUTOPILOT_', 'GBRAIN_BACKUP_', 'GBRAIN_BULK', 'GBRAIN_CLAUDE_CLI_', 'GBRAIN_CLAW_', 'GBRAIN_CONNECTOR', 'GBRAIN_CRED',
  'GBRAIN_CYCLE_', 'GBRAIN_DOCTOR_', 'GBRAIN_DREAM', 'GBRAIN_DRIFT_', 'GBRAIN_EMBED_', 'GBRAIN_EXTRACT', 'GBRAIN_FENCE_', 'GBRAIN_FORCE_',
  'GBRAIN_GIT', 'GBRAIN_GRADUATION_', 'GBRAIN_HOOK', 'GBRAIN_HTTP_', 'GBRAIN_JOB_', 'GBRAIN_LIB_CRED', 'GBRAIN_LINK_RESOLUTION_', 'GBRAIN_LOCK_', 'GBRAIN_MIGRATE_',
  'GBRAIN_MINION', 'GBRAIN_NO_', 'GBRAIN_NOTIFIER', 'GBRAIN_NTB_', 'GBRAIN_OAUTH_', 'GBRAIN_PACE', 'GBRAIN_PG_', 'GBRAIN_PGLITE_', 'GBRAIN_POOL_',
  'GBRAIN_PROGRESSIVE_BATCH_', 'GBRAIN_QUEUE_', 'GBRAIN_RELAY_', 'GBRAIN_SETUP_', 'GBRAIN_STOP_PUSH', 'GBRAIN_SUPERVIS', 'GBRAIN_SWEEP', 'GBRAIN_SYNC', 'GBRAIN_WORKER_',
];
const NOT_READ_BEHAVIOR = new Set([
  'GBRAIN_ENFORCED_MEMBER', 'GBRAIN_ENFORCED_REFUSED', 'GBRAIN_S3_BUCKET', 'GBRAIN_SECRET_STORE_KEY', 'GBRAIN_SECRETS_ON_PUSH',
  'GBRAIN_AGENT_INSTRUCTIONS', 'GBRAIN_BUILD_COMMIT', 'GBRAIN_DOTENV_AUTOLOAD_OFF', 'GBRAIN_SKILL_LOADING', 'GBRAIN_PLUGIN', 'GBRAIN_HOME', 'GBRAIN_INTERNAL_IMAGE_DECODE', 'GBRAIN_INTERNAL_LIBRARY_SEARCH', 'GBRAIN_SERVE_LOG_MAX_BYTES', 'GBRAIN_SERVE_LOG_MAX_FILES', 'GBRAIN_SERVE_LOG_DEDUPE_SECONDS', 'GBRAIN_BRAIN_ID', 'GBRAIN_MOUNTS_PATH', 'GBRAIN_CWD_ENV_QUARANTINED',
  'GBRAIN_FAIL_ON_EMPTY', 'GBRAIN_CALL_SERVE_PROVIDERS', 'GBRAIN_SESSION_AGENT', 'GBRAIN_CLI_SOCKET', 'GBRAIN_DEBUG', 'GBRAIN_SQL_TRACE', 'GBRAIN_SQL_TRACE_LABEL', 'GBRAIN_MEMORY_TRACE', 'GBRAIN_LME_DEBUG', 'GBRAIN_SOURCE',
  'GBRAIN_DATABASE_URL', 'GBRAIN_DIRECT_DATABASE_URL', 'GBRAIN_DIRECT_POOL_SIZE', 'GBRAIN_DIRECT_POOL_BY_COMMAND', 'GBRAIN_DISABLE_DIRECT_POOL', 'GBRAIN_PREPARE',
  'GBRAIN_IDLE_TX_TIMEOUT', 'GBRAIN_MAX_CONNECTIONS', 'GBRAIN_NO_RETRY_CONNECT', 'GBRAIN_DB_ACCESS',
  'GBRAIN_ACCEPT_PENDING', 'GBRAIN_ACCEPT_SILENT_WIDEN', 'GBRAIN_WRITE_WAIT_MS', 'GBRAIN_ONESHOT_HOUSEKEEPING_INTERVAL_MS', 'GBRAIN_PREADMIT_CACHE', 'GBRAIN_PREPARATION_DEADLINES',
  'GBRAIN_SINGLE_CONSUMER', 'GBRAIN_REFRESH_BARRIER', 'GBRAIN_SINGLE_WRITE_GROUP', 'GBRAIN_FAST_IMPORT_AHEAD', 'GBRAIN_UNCOMMITTED_PRECHECK', 'GBRAIN_THREE_WAY_HEAD_FENCE', 'GBRAIN_CONSUMER_DIRECT_LANE', 'GBRAIN_COMMIT_LOCK_WAIT_SECONDS', 'GBRAIN_COMMIT_VIA', 'GBRAIN_COMMIT_GUARD',
  'GBRAIN_PUBLISH_LOCK_WAIT_SECONDS', 'GBRAIN_PUSH_LOCK_WAIT_SECONDS', 'GBRAIN_PUSH_UNSEEN', 'GBRAIN_PAGE_BLOCK_BYTES', 'GBRAIN_PAGE_WARN_BYTES', 'GBRAIN_INGEST_MAX_BYTES',
  'GBRAIN_BELIEF_PREIMAGE_CHECK', 'GBRAIN_BLOCK_MARKERS', 'GBRAIN_CANCEL_SETTLE_MS', 'GBRAIN_CHUNKER_TIMEOUT_MS', 'GBRAIN_CONTENT_REPAIR_CALL_TIMEOUT_MS',
  'GBRAIN_CONTEXTUAL_CHUNK_CONCURRENCY', 'GBRAIN_CONTEXTUAL_HAIKU_RPM', 'GBRAIN_CONTEXTUAL_SYNOPSIS_RPM', 'GBRAIN_CONTRADICTIONS_JUDGE_MODEL',
  'GBRAIN_CORPUS_WINDOWS_PER_SWEEP', 'GBRAIN_DEFERRED_EMBED_RETRY_MS', 'GBRAIN_DRAIN_TIMEOUT_MS', 'GBRAIN_FLUSH_GRACE_MS', 'GBRAIN_GITHUB_PAT',
  'GBRAIN_GITHUB_REPO', 'GBRAIN_GLOBAL_MAINTENANCE_TIMEOUT_MS', 'GBRAIN_LLM_HALT_COOLDOWN', 'GBRAIN_MAX_FENCES_PER_PAGE', 'GBRAIN_MAX_SKILL_MD_BYTES',
  'GBRAIN_MAX_WALK_DEPTH', 'GBRAIN_ORPHANED_PRIVATE_QUEUE_MINUTES', 'GBRAIN_PHANTOM_REDIRECT_LIMIT', 'GBRAIN_PLANNER_AUTO_ANALYZE',
  'GBRAIN_REFRESH_DRAIN_WAIT_MS', 'GBRAIN_REFRESH_FETCH_TIMEOUT_MS', 'GBRAIN_REFRESH_SYNC_BUDGET_MS', 'GBRAIN_SKIP_REFERENCE_SWEEP', 'GBRAIN_SKIP_STARTUP_HOOKS', 'GBRAIN_TRAJECTORY_REGRESSION_THRESHOLD',
  'GBRAIN_WEDGED_QUEUE_WARN_MINUTES', 'GBRAIN_ANTHROPIC_MAX_INFLIGHT', 'GBRAIN_SESSION_LANE_LIMIT', 'GBRAIN_NAME',
  'GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS', 'GBRAIN_SERVE_EOF_DRAIN_MS', 'GBRAIN_SERVE_FAIL_FAST', 'GBRAIN_SERVE_HEAD_DEBOUNCE_MS', 'GBRAIN_SERVE_HEAD_POLL_MS',
  'GBRAIN_SERVE_RESTART_REQUIRED_EXIT_SECONDS', 'GBRAIN_SERVE_STALL_WATCHDOG_MS', 'GBRAIN_SERVE_SYNC_IPC', 'GBRAIN_SERVE_SYNC_SETTLE_MS',
  'GBRAIN_SURFACE', 'GBRAIN_MCP_FORCE_SURFACE', 'GBRAIN_MCP_INSTRUCTIONS', 'GBRAIN_SOCKET_KINDS', 'GBRAIN_HEALTH_CACHE_TTL_MS', 'GBRAIN_CLIENT_CHECK_INTERVAL',
  'GBRAIN_CLIENT_HEADER', 'GBRAIN_STDIN_TIMEOUT_MS', 'GBRAIN_STDOUT_DRAIN_DEADLINE_MS', 'GBRAIN_TEARDOWN_DEADLINE_MS', 'GBRAIN_PID1_REAP', 'GBRAIN_NICE',
  'GBRAIN_REMOTE_CLIENT_ID', 'GBRAIN_REMOTE_CLIENT_SECRET', 'GBRAIN_REMOTE_ISSUER_URL', 'GBRAIN_REMOTE_MCP_URL', 'GBRAIN_REMOTE_TOKEN', 'GBRAIN_REMOTE_TOKEN_ENV',
  'GBRAIN_THIN_CLIENT_NAME', 'GBRAIN_TAILSCALE_LOGIN_TIMEOUT_MS', 'GBRAIN_ADMIN_BOOTSTRAP_TOKEN', 'GBRAIN_ADMIN_TOKEN', 'GBRAIN_ADMIN_SHOW_KEYS_PUBLICLY',
  'GBRAIN_OPENCLAW_GATEWAY_URL', 'GBRAIN_OPENCLAW_GATEWAY_TOKEN',
  'GBRAIN_PG_ALLOW_MD5_AUTH', 'GBRAIN_FACTS_NON_NAME_TOKENS',
  // Opt-in usage telemetry: only the telemetry client reads these, after a command ends; no read's answer depends on them.
  'GBRAIN_TELEMETRY', 'GBRAIN_TELEMETRY_KEY', 'GBRAIN_TELEMETRY_SOURCE', 'GBRAIN_TELEMETRY_URL', 'GBRAIN_TEST_BLOCK_LIVE_TELEMETRY', 'GBRAIN_TEST_ON_FOR_NEW_INSTALLS', 'GBRAIN_TEST_PERSONAL_COMPUTER', 'GBRAIN_USAGE_COUNTS_SHOWN_BY_SETUP', 'GBRAIN_TEST_AUTOPILOT_REPORT_MS',
  // Rust engine addon path: only the addon loader reads it, and no read path calls the loader yet.
  // Move it to READ_BEHAVIOR_ENV when a brain can be served by the Rust engine.
  'GBRAIN_RUST_ENGINE_ADDON',
  // Only the opt-in rust-next engine reads these, and the socket answers for PostgreSQL brains alone (cli-socket-client.ts).
  'GBRAIN_RUST_NEXT_BIN', 'GBRAIN_SEARCH_ARMS', 'GBRAIN_SEARCH_NOW', 'GBRAIN_SEARCH_RERANK', 'GBRAIN_SEARCH_STAGES',
  // Set by the shadow supervisor for its own child process so the child never shadows (and, as the session nonce, binds the child's asks to it); no caller exports either and no read reads them.
  'GBRAIN_SHADOW_CHILD', 'GBRAIN_SHADOW_SESSION',
  // Shadow capture's kill switch only stops recording; an answer never changes.
  'GBRAIN_SHADOW_CAPTURE',
  // Read only by the nightly shadow replay, which refuses by name when it is set (the Postgres arm is not in this release).
  'GBRAIN_SHADOW_REPLAY_POSTGRES_URL',
  // Read only by `gbrain engine shadow seed` (a local CLI command, never a socket read) to set the seed's time budget.
  'GBRAIN_SHADOW_SEED_BUDGET_MINUTES',
  'GBRAIN_SCHEMA_AUDIT_VERBOSE', 'GBRAIN_SCHEMA_LOCK_TIMEOUT_SECONDS', 'GBRAIN_SCHEMA_PACK_MAX_BYTES', 'GBRAIN_SCHEMA_PACK_WARN_BYTES',
  'GBRAIN_INITSCHEMA_LOCK_TIMEOUT_SECONDS', 'GBRAIN_INIT_SKIP_EMBED_CHECK', 'GBRAIN_INIT_SKIP_FIRST_RUN', 'GBRAIN_IN_AGENT_SETUP', 'GBRAIN_INTERACTIVE', 'GBRAIN_NON_INTERACTIVE', 'GBRAIN_AGENT_OUTPUT',
  'GBRAIN_BOOTSTRAP_ABORT_AFTER', 'GBRAIN_SEAT', 'GBRAIN_CORE', 'GBRAIN_PRESSURE', 'GBRAIN_CONTEXT_FOLDING', 'GBRAIN_PROMPT_CACHE_MODE', 'GBRAIN_PAYLOAD', 'GBRAIN_DESCRIPTION', 'GBRAIN_HARNESS_MARKER_VALUE',
  'GBRAIN_ENV_TEMPLATE', 'GBRAIN_SKILLS_DIR', 'GBRAIN_COORDINATION_HOME', 'GBRAIN_AUDIT_DIR', 'GBRAIN_TARGET_URL', 'GBRAIN_UPGRADE_OWNS_MIGRATIONS',
  'GBRAIN_SELF_UPGRADE_MODE', 'GBRAIN_RELEASE_CHANNEL', 'GBRAIN_SWAP_RECEIPT', 'GBRAIN_POST_UPGRADE_TIMEOUT_MS', 'GBRAIN_PROBE_PROMPT_GRACE_SECONDS', 'GBRAIN_BANNER',
  'GBRAIN_BIN', 'GBRAIN_BIN_OVERRIDE', 'GBRAIN_BINARY_VERSION', 'GBRAIN_ROOT', 'GBRAIN_VERIFY', 'GBRAIN_FRICTION_RUN_ID', 'GBRAIN_NOTABILITY_EVAL_REAL',
  'GBRAIN_WHOKNOWS_FIXTURE_PATH', 'GBRAIN_PACK_STAT_TTL_MS', 'GBRAIN_EMBEDDING', 'GBRAIN_BASE_PATH_PREFIXES', 'GBRAIN_RECOVERED_RETRY',
  'GBRAIN_SKILLS_NO_AUTOREBUILD', 'GBRAIN_TEST_SKILL_LANE_DEADLINE_MS', 'GBRAIN_TEST_SKILL_LANE_START_MS', 'GBRAIN_TEST_SKILL_LANE_STALL', 'GBRAIN_VERSION',
  'GBRAIN_HOME_ENV', 'GBRAIN_TEST_OPENCLAW_SKILL_DEADLINE_MS', 'GBRAIN_TEST_OPENCLAW_STAGING_TIMEOUT_MS', 'GBRAIN_TEST_OPENCLAW_SKILL_REFRESH_MS', 'GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_MS', 'GBRAIN_TEST_OPENCLAW_SKILL_REBUILD_DEBOUNCE_MS', 'GBRAIN_TEST_PI_SKILL_DEADLINE_MS', 'GBRAIN_TEST_SKILLS_MOVED_REGISTRY',
  'GBRAIN_TEST_UPGRADE_CGROUP', 'GBRAIN_SKILL_SAVE_CURSOR', 'GBRAIN_TEST_SKILL_HOOK_TIMEOUT_MS',
  // Opt-in incremental F6 extraction knobs: read only on write/sync paths after commit; no socket read depends on them.
  'GBRAIN_F6', 'GBRAIN_F6_EXTRACT_CAP_USD', 'GBRAIN_F6_INCREMENTAL_TIMEOUT_MS', 'GBRAIN_F6_INCREMENTAL_MAX_SYNC_SLUGS',
  // Loopback Google API digital-twin seam: read only by Google OAuth/sync/probe calls; no warm socket read calls Google APIs.
  'GBRAIN_GOOGLE_API_BASE_URL',
  // Deterministic agent noise scrubber kill-switch (GST-5464): affects extraction/writeback/harvest only; never read-only socket queries.
  'GBRAIN_AGENT_NOISE_SCRUBBER',
  // Exported by thin-client launchers before cd <root> so local CLI file arguments resolve from the caller's cwd; never alters a socket read.
  'GBRAIN_CALLER_CWD', 'GBRAIN_LAUNCHER_ROOT',
  // Cross-process shared capacity-snapshot disk cache TTL (#11380): read on write/sync/status/metrics capacity paths, never on warm socket reads.
  'GBRAIN_CAPACITY_SHARED_TTL_MS',
  // Opt-in Hermes Turn-1 continuity hook toggle for gbrain setup hermes (HARNESS-287038); never alters a warm socket read.
  'GBRAIN_CONTINUITY_HERMES_HOOK',
  // Bounded PGLite lock retry window for post-session transcripts archive run against an exiting stdio serve (GST-6295); never alters a socket read.
  'GBRAIN_SERVE_TEARDOWN_WAIT_MS',
  // Opt-in external OIDC resource-server configuration for HTTP /mcp (GST-6451); never alters a local CLI socket read.
  'GBRAIN_OIDC_CONFIG',
]);

describe('identity', () => {
  const url = 'postgresql://alice-example:secret-one@db.acme-example.test:6543/brain?sslmode=require&application_name=x';
  const pooler = 'postgresql://postgres.project-a:secret-one@aws-0-region-a.pooler.supabase.com';
  const identity = (overrides: Partial<Parameters<typeof cliSocketIdentity>[0]> = {}) => {
    const dir = join(root, 'a', '.gbrain');
    return cliSocketIdentity({ config: { engine: 'postgres', database_url: url }, brainId: 'host', configDir: dir, configFile: join(dir, 'config.json'), version: '1.0.0', env: {}, ...overrides });
  };
  const at = (databaseUrl: string, env: Record<string, string> = {}) => identity({ config: { engine: 'postgres', database_url: databaseUrl }, env });

  test('the database target drops the password and driver-only parameters, keeps options', () => {
    expect(databaseTarget(url)).toEqual(databaseTarget('postgres://alice-example:other@DB.acme-example.test:6543/brain?prepare=false&connect_timeout=5'));
    expect(JSON.stringify(databaseTarget(url))).not.toContain('secret-one');
    expect(databaseTarget(`${url}&options=-c%20search_path%3Dother`)).not.toEqual(databaseTarget(url));
  });

  test('the database target is the one the driver connects to: a session setting in the URL and the PG* variables that fill what the URL leaves out are compared', () => {
    homeWithConfig('a');
    const bare = (name: string) => name === 'PGDATABASE' ? 'postgresql://db.acme-example.test' : 'postgresql://db.acme-example.test/brain';
    expect(cliSocketIdentityMismatch(at(`${url}&search_path=brain_a`), at(`${url}&search_path=brain_b`))).toBe('database params');
    expect(cliSocketIdentityMismatch(at(`${url}&role=reader`), at(url))).toBe('database params');
    for (const [name, part] of [['PGPORT', 'port'], ['PGDATABASE', 'database'], ['PGUSER', 'user'], ['PGUSERNAME', 'user']] as const) {
      expect(cliSocketIdentityMismatch(at(bare(name), { [name]: '5433' }), at(bare(name), { [name]: '5434' })), name).toBe(`database ${part}`);
      expect(cliSocketIdentityMismatch(at(bare(name), { [name]: '5433' }), at(bare(name))), name).toBe(`database ${part}`);
      expect(cliSocketIdentityMismatch(at(url, { [name]: '5433' }), at(url)), `${name} with a complete URL`).toBeNull();
    }
    expect(cliSocketIdentityMismatch(at('postgresql:///brain', { PGHOST: 'db-a.acme-example.test' }), at('postgresql:///brain', { PGHOST: 'db-b.acme-example.test' }))).toBe('database host');
  });

  test('the database target keeps every spelling the driver keeps apart: an escaped path, the order of a repeated setting, the case of a socket directory, and PG* beside a multi-host URL', () => {
    homeWithConfig('a');
    const host = 'postgresql://alice-example@db.acme-example.test';
    expect(cliSocketIdentityMismatch(at(`${host}/brain`), at(`${host}/%62rain`))).toBe('database database');
    expect(cliSocketIdentityMismatch(at(host, { PGDATABASE: 'brain' }), at(`${host}/%62rain`))).toBe('database database');
    expect(cliSocketIdentityMismatch(at(`${host}/brain?search_path=a&search_path=b`), at(`${host}/brain?search_path=b&search_path=a`))).toBe('database params');
    expect(cliSocketIdentityMismatch(at(`${host}/brain?search_path=a&search_path=b`), at(`${host}/brain?search_path=b`))).toBeNull();
    expect(cliSocketIdentityMismatch(at('postgresql:///brain', { PGHOST: '/run/One' }), at('postgresql:///brain', { PGHOST: '/run/one' }))).toBe('database host');
    expect(cliSocketIdentityMismatch(at('postgresql:///brain', { PGHOST: 'DB.acme-example.test' }), at('postgresql:///brain', { PGHOST: 'db.acme-example.test' }))).toBeNull();
    const several = 'postgresql://alice-example@db-a.acme-example.test:5433,db-b.acme-example.test:5433';
    for (const name of ['PGHOST', 'PGPORT', 'PGDATABASE', 'PGUSER', 'PGUSERNAME']) {
      expect(cliSocketIdentityMismatch(at(several, { [name]: 'one' }), at(several, { [name]: 'two' })), name).toBe('database host');
    }
    expect(cliSocketIdentityMismatch(at(several, { PGDATABASE: 'brain' }), at(several, { PGDATABASE: 'brain' }))).toBeNull();
    const pooled = 'postgresql://postgres.project-a@db.acme-example.test,aws-0-region-a.pooler.supabase.com';
    expect(cliSocketIdentityMismatch(at(`${pooled}:5432/postgres`), at(`${pooled}:6543/postgres`))).toBe('database host');
    for (const list of ['db-a.acme-example.test,aws-0-region-a.pooler.supabase.com', 'db-a.acme-example.test,db-b.acme-example.test:5433']) {
      expect(cliSocketIdentityMismatch(at('postgresql:///brain', { PGHOST: list, PGPORT: '5432' }), at('postgresql:///brain', { PGHOST: list, PGPORT: '6543' })), list).toBe('database host');
    }
    // The driver gives a host without its own port PGPORT, whatever port the last host names.
    const lastPort = 'postgresql://alice-example@db-a.acme-example.test,db-b.acme-example.test:5433/brain';
    expect(cliSocketIdentityMismatch(at(lastPort, { PGPORT: '5433' }), at(lastPort, { PGPORT: '5999' }))).toBe('database host');
    expect(cliSocketIdentityMismatch(at(`${host}/brain?search_path=a&timezone=UTC`), at(`${host}/brain?timezone=UTC&search_path=a`))).toBeNull();
    expect(cliSocketIdentityMismatch(at(`${host}/brain?search_path=a&SEARCH_PATH=b`), at(`${host}/brain?SEARCH_PATH=b&search_path=a`))).toBe('database params');
  });

  test('an older release\'s identity, which lacks the newer fields, is well formed and refused as version', () => {
    homeWithConfig('a');
    const { provider_keys: _keys, idle_env: _idle, database_callable: _callable, ...older } = identity();
    const sent = { v: 1, kind: 'op', op: 'search', params: {}, identity: older, command: 'search', routing: { cwd: '/', source_env: null }, cli: { quiet: true, timeout_ms: null } };
    expect(isCliSocketRequest(sent)).toBe(true);
    expect(cliSocketIdentityMismatch(identity(), older as CliSocketIdentity)).toBe('version');
    expect(isCliSocketRequest({ ...sent, identity: { ...older, provider_keys: 'x' } })).toBe(false);
  });

  test('a session-lane serve answers a transaction-lane CLI on the same Supavisor host, user and database (prepare=, pool sizing and the URL variables differ)', () => {
    homeWithConfig('a');
    const serve = at(`${pooler}:5432/postgres`, { GBRAIN_POOL_SIZE: '10', GBRAIN_DATABASE_URL: `${pooler}:5432/postgres`, GBRAIN_HOME: '/home/alice-example' });
    const cli = at(`${pooler}:6543/postgres?prepare=false`, { GBRAIN_POOL_SIZE: '2', GBRAIN_DIRECT_POOL_SIZE: '1', GBRAIN_PREPARE: 'false',
      GBRAIN_DATABASE_URL: `${pooler}:6543/postgres?prepare=false`, GBRAIN_HOME: '/home/alice-example' });
    expect(cliSocketIdentityMismatch(serve, cli)).toBeNull();
  });

  test('on the pooler a different user or database is refused, and named', () => {
    homeWithConfig('a');
    const serve = at(`${pooler}:5432/postgres`);
    expect(cliSocketIdentityMismatch(serve, at(`${pooler.replace('project-a', 'project-b')}:6543/postgres`))).toBe('database user');
    expect(cliSocketIdentityMismatch(serve, at(`${pooler}:6543/other`))).toBe('database database');
    expect(cliSocketIdentityMismatch(serve, at(`${pooler.replace('region-a', 'region-b')}:6543/postgres`))).toBe('database host');
  });

  test('on plain Postgres another port is another server: refused, and named', () => {
    homeWithConfig('a');
    expect(cliSocketIdentityMismatch(at(url), at(url.replace(':6543', ':5432')))).toBe('database port');
    expect(cliSocketIdentityMismatch(at(url), at(url.replace(':6543', ':6543')))).toBeNull();
    expect(cliSocketIdentityMismatch(at(url), at(url.replace('db.acme', 'db2.acme')))).toBe('database host');
    expect(cliSocketIdentityMismatch(at(url), identity({ config: { engine: 'postgres', database_url: undefined } }))).toBe('database');
  });

  test('names the config home, config bytes, version and brain id (a mount serve never matches a host CLI); a rotated password still matches', () => {
    const home = homeWithConfig('a');
    const base = identity();
    expect(cliSocketIdentityMismatch(base, identity())).toBeNull();
    expect(cliSocketIdentityMismatch(base, at(url.replace('secret-one', 'rotated')))).toBeNull();
    expect(cliSocketIdentityMismatch(base, identity({ version: '1.0.1' }))).toBe('version');
    expect(cliSocketIdentityMismatch(base, identity({ brainId: 'mnt-example' }))).toBe('brain');
    const other = homeWithConfig('b');
    expect(cliSocketIdentityMismatch(base, identity({ configDir: other.dir, configFile: other.file }))).toBe('config home');
    writeFileSync(home.file, '{"engine":"postgres","edited":true}');
    expect(cliSocketIdentityMismatch(base, identity())).toBe('config contents');
  });

  test('a config edit no read uses (skill resolver, upgrade state, whitespace) still matches; every other edit, unknown keys included, is refused', () => {
    const file = homeWithConfig('a').file;
    const config = { engine: 'postgres', chat_model: 'provider-a:model-a', skills: { resolver: { top_k: 3 } } };
    const write = (value: unknown) => writeFileSync(file, JSON.stringify(value));
    write(config);
    const base = identity();
    write({ ...config, skills: { resolver: { top_k: 9, enabled: true } } });
    expect(cliSocketIdentityMismatch(base, identity())).toBeNull();
    for (const key of HARMLESS_CONFIG_KEYS) {
      write({ ...config, [key]: { edited: true } });
      expect(cliSocketIdentityMismatch(base, identity()), key).toBeNull();
    }
    writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    expect(cliSocketIdentityMismatch(base, identity())).toBeNull();
    for (const edit of [{ chat_model: 'provider-b:model-b' }, { expansion_model: 'm' }, { embedding_model: 'm' }, { embedding_dimensions: 8 }, { embedding_disabled: true },
      { provider_base_urls: { openai: 'http://127.0.0.1:9/v1' } }, { openai_api_key: 'synthetic' }, { search: { adaptive_return: true } }, { schema_pack: 'p' },
      { mcp: { result_rows: 'full' } }, { integrations: { memorable: { enabled: true } } }, { consent: {} }, { retrieval_reflex: false }, { eval: { capture: false } },
      { content_sanity: { disabled: true } }, { persistence: { write_wait_ms: 'soon' } }, { database_url: url }, { engine: 'pglite' }, { remote_mcp: {} }, { a_setting_from_a_later_release: 1 }]) {
      write({ ...config, ...edit });
      expect(cliSocketIdentityMismatch(base, identity()), JSON.stringify(edit)).toBe('config contents');
    }
    writeFileSync(file, JSON.stringify(config).slice(0, -1));
    expect(cliSocketIdentityMismatch(base, identity())).toBe('config contents');
  });

  test('a harmless edit hides no other difference: another database, home, brain, version or provider is still refused', () => {
    const { file } = homeWithConfig('a');
    const base = identity();
    writeFileSync(file, '{"engine":"postgres","skills":{"resolver":{"enabled":true}}}');
    const other = homeWithConfig('b', '{"engine":"postgres","skills":{"resolver":{"enabled":true}}}');
    expect(cliSocketIdentityMismatch(base, at(url.replace('/brain', '/other')))).toBe('database database');
    expect(cliSocketIdentityMismatch(base, identity({ configDir: other.dir, configFile: other.file }))).toBe('config home');
    expect(cliSocketIdentityMismatch(base, identity({ brainId: 'mnt-example' }))).toBe('brain');
    expect(cliSocketIdentityMismatch(base, identity({ version: '1.0.1' }))).toBe('version');
    expect(cliSocketIdentityMismatch(base, identity({ env: { VOYAGE_API_KEY: 'k' } }))).toBe('provider key VOYAGE_API_KEY');
  });

  test('a sizing or driver variable may differ, and so may a location variable that resolves to the same home and brain (one side exporting GBRAIN_HOME, the other relying on HOME); a read-behavior variable may not, and is named without its value', () => {
    homeWithConfig('a');
    const base = identity({ env: { HOME: '/home/alice-example', GBRAIN_HOME: '/home/alice-example' } });
    for (const env of [{ GBRAIN_POOL_SIZE: '10' }, { GBRAIN_DIRECT_POOL_SIZE: '4' }, { GBRAIN_PREPARE: 'true' }, { GBRAIN_POOL_MAX_LIFETIME_S: '60' },
      { GBRAIN_CLI_SOCKET: '1', GBRAIN_DEBUG: '1', GBRAIN_SQL_TRACE: '/tmp/t.jsonl' }, { GBRAIN_SOURCE: 'source-a' }, { HOME: '/elsewhere' }]) {
      expect(cliSocketIdentityMismatch(base, identity({ env: { HOME: '/home/alice-example', GBRAIN_HOME: '/home/alice-example', ...env } })), JSON.stringify(env)).toBeNull();
    }
    const contributor = identity({ env: { GBRAIN_HOME: '/home/alice-example', GBRAIN_CONTRIBUTOR_MODE: '1' } });
    expect(cliSocketIdentityMismatch(base, contributor)).toBe('env GBRAIN_CONTRIBUTOR_MODE');
    expect(cliSocketIdentityMismatch(base, identity({ env: { HOME: '/home/alice-example' } }))).toBeNull();
    expect(cliSocketIdentityMismatch(base, identity({ env: { GBRAIN_HOME: '/home/alice-example', GBRAIN_BRAIN_ID: 'host', GBRAIN_MOUNTS_PATH: '/home/alice-example/.gbrain/mounts.json' } }))).toBeNull();
    expect(cliSocketIdentityMismatch(base, identity({ env: { GBRAIN_HOME: '/home/alice-example', GBRAIN_MODEL: 'model-a' } }))).toBe('env GBRAIN_MODEL');
    expect(JSON.stringify(identity({ env: { GBRAIN_MODEL: 'model-secretish' } }))).not.toContain('model-secretish');
  });

  test('provider routing values enter with their value (a local and a remote endpoint never match); credentials never do, and a different one is refused', () => {
    homeWithConfig('a');
    const env = (extra: Record<string, string>) => identity({ env: { GBRAIN_HOME: '/home/alice-example', ...extra } });
    expect(cliSocketIdentityMismatch(env({ OPENAI_BASE_URL: 'http://127.0.0.1:11434/v1' }), env({ OPENAI_BASE_URL: 'https://api.openai.com/v1' }))).toBe('env OPENAI_BASE_URL');
    expect(cliSocketIdentityMismatch(env({ GOOGLE_GENERATIVE_AI_BASE_URL: 'http://127.0.0.1:9/v1beta' }), env({}))).toBe('env GOOGLE_GENERATIVE_AI_BASE_URL');
    const callable = { OPENROUTER_API_KEY: 'k', OPENAI_API_KEY: 'k', MINIMAX_API_KEY: 'k', AZURE_OPENAI_ENDPOINT: 'https://azure.acme-example.test', AZURE_OPENAI_DEPLOYMENT: 'd' };
    for (const name of ['OLLAMA_BASE_URL', 'LMSTUDIO_BASE_URL', 'LLAMA_SERVER_BASE_URL', 'LLAMA_SERVER_RERANKER_BASE_URL', 'LITELLM_BASE_URL', 'OPENROUTER_BASE_URL',
      'ANTHROPIC_BASE_URL', 'AZURE_OPENAI_ENDPOINT', 'AZURE_OPENAI_DEPLOYMENT', 'AZURE_OPENAI_API_VERSION', 'OPENAI_ORG_ID', 'OPENAI_PROJECT', 'MINIMAX_GROUP_ID']) {
      expect(cliSocketIdentityMismatch(env({ ...callable, [name]: 'value-one' }), env({ ...callable, [name]: 'value-two' })), name).toBe(`env ${name}`);
    }
    for (const name of ['OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY', 'LLAMA_SERVER_API_KEY', 'VOYAGE_API_KEY']) {
      expect(cliSocketIdentityMismatch(env({ [name]: 'value-one' }), env({ [name]: 'value-one' })), name).toBeNull();
      expect(cliSocketIdentityMismatch(env({ [name]: 'value-one' }), env({ [name]: 'value-two' })), name).toBe(`provider key ${name}`);
      expect(cliSocketIdentityMismatch(env({}), env({ [name]: 'value-one' })), name).toBe(`provider key ${name}`);
    }
    expect(cliSocketIdentityMismatch(env({}), env({ VOYAGE_API_KEY: '' }))).toBeNull();
    expect(JSON.stringify(env({ VOYAGE_API_KEY: 'value-one' }))).not.toContain('value-one');
  });

  test('a routing variable of a provider neither side can call may differ; one that either side can call, from its environment or its config file, may not', () => {
    homeWithConfig('a');
    const env = (extra: Record<string, string>) => identity({ env: { GBRAIN_HOME: '/home/alice-example', ...extra } });
    expect(cliSocketIdentityMismatch(env({}), env({ AZURE_OPENAI_API_VERSION: '2024-10-21' }))).toBeNull();
    expect(cliSocketIdentityMismatch(env({ AZURE_OPENAI_API_VERSION: 'a' }), env({ AZURE_OPENAI_API_VERSION: 'b' }))).toBeNull();
    expect(cliSocketIdentityMismatch(env({ OPENAI_ORG_ID: 'org-a' }), env({}))).toBeNull();
    expect(cliSocketIdentityMismatch(env({ OPENROUTER_REFERER: 'a', MINIMAX_GROUP_ID: 'g' }), env({}))).toBeNull();
    const azure = { AZURE_OPENAI_ENDPOINT: 'https://azure.acme-example.test', AZURE_OPENAI_DEPLOYMENT: 'd' };
    expect(cliSocketIdentityMismatch(env({ ...azure, AZURE_OPENAI_API_VERSION: 'a' }), env({ ...azure }))).toBe('env AZURE_OPENAI_API_VERSION');
    expect(cliSocketIdentityMismatch(env({ ...azure, AZURE_OPENAI_API_VERSION: 'a' }), env({ AZURE_OPENAI_API_VERSION: 'a' }))).toBe('env AZURE_OPENAI_API_VERSION');
    expect(cliSocketIdentityMismatch(env({ AZURE_OPENAI_API_VERSION: 'a' }), env({ ...azure, AZURE_OPENAI_API_VERSION: 'a' }))).toBe('env AZURE_OPENAI_API_VERSION');
    expect(cliSocketIdentityMismatch(env({ AZURE_OPENAI_API_KEY: 'k', AZURE_OPENAI_API_VERSION: 'a' }), env({ AZURE_OPENAI_API_KEY: 'k' }))).toBe('env AZURE_OPENAI_API_VERSION');
    expect(cliSocketIdentityMismatch(env({ OPENAI_API_KEY: 'k', OPENAI_ORG_ID: 'org-a' }), env({ OPENAI_API_KEY: 'k' }))).toBe('env OPENAI_ORG_ID');
    expect(cliSocketIdentityMismatch(env({ OLLAMA_BASE_URL: 'http://127.0.0.1:11434' }), env({}))).toBe('env OLLAMA_BASE_URL');
    homeWithConfig('a', JSON.stringify({ engine: 'postgres', azure_openai_endpoint: 'https://azure.acme-example.test', azure_openai_deployment: 'd' }));
    expect(cliSocketIdentityMismatch(env({ AZURE_OPENAI_API_VERSION: 'a' }), env({}))).toBe('env AZURE_OPENAI_API_VERSION');
  });

  test('a routing variable is compared when only the brain\'s database holds the provider\'s key', () => {
    homeWithConfig('a');
    const env = { GBRAIN_HOME: '/home/alice-example' };
    const mergedConfig = { engine: 'postgres', openrouter_api_key: 'k' } as GBrainConfig;
    const proxy = { ...env, OPENROUTER_BASE_URL: 'https://proxy.acme-example.test/v1' };
    expect(cliSocketIdentityMismatch(identity({ env, mergedConfig }), identity({ env: proxy }))).toBe('env OPENROUTER_BASE_URL');
    expect(cliSocketIdentityMismatch(identity({ env: proxy, mergedConfig }), identity({ env }))).toBe('env OPENROUTER_BASE_URL');
    expect(cliSocketIdentityMismatch(identity({ env: proxy, mergedConfig }), identity({ env: proxy }))).toBeNull();
    expect(cliSocketIdentityMismatch(identity({ env, mergedConfig }), identity({ env: { ...env, AZURE_OPENAI_API_VERSION: 'a' } }))).toBeNull();
    expect(cliSocketIdentityMismatch(identity({ env }), identity({ env: proxy }))).toBeNull();
  });

  test('what else receives query text is compared: the claude CLI a model runs through, and the guardrail module\'s contents', () => {
    homeWithConfig('a');
    const env = (extra: Record<string, string>) => identity({ env: { GBRAIN_HOME: '/home/alice-example', ...extra } });
    for (const name of ['GBRAIN_CLAUDE_CLI_BIN', 'GBRAIN_CLAUDE_CLI_HERMETIC_CONFIG', 'GBRAIN_CLAUDE_CLI_USER_SETTINGS']) {
      expect(cliSocketIdentityMismatch(env({ [name]: 'a' }), env({ [name]: 'b' })), name).toBe(`env ${name}`);
    }
    const module = join(root, 'guardrail.ts');
    writeFileSync(module, 'export default { id: "a" };');
    const base = env({ GBRAIN_GUARDRAILS_MODULE: module });
    expect(cliSocketIdentityMismatch(base, env({ GBRAIN_GUARDRAILS_MODULE: module }))).toBeNull();
    writeFileSync(module, 'export default { id: "b" };');
    expect(cliSocketIdentityMismatch(base, env({ GBRAIN_GUARDRAILS_MODULE: module }))).toBe('env GBRAIN_GUARDRAILS_MODULE');
  });

  test('a guardrail module replaced after the serve loaded it is refused: the serve still runs the text it loaded', async () => {
    homeWithConfig('a');
    const module = join(root, 'guardrail.mjs');
    const text = (id: string) => `export default { id: '${id}', classify() {} };`;
    writeFileSync(module, text('a'));
    const env = { GBRAIN_GUARDRAILS_MODULE: module };
    const caller = () => JSON.parse(Bun.spawnSync([process.execPath, '-e', `import { behaviorEnv } from ${JSON.stringify(join(import.meta.dir, '../src/core/cli-socket/identity.ts'))};
      console.log(JSON.stringify(behaviorEnv(${JSON.stringify(env)})));`]).stdout.toString());
    try {
      await loadGuardrailProvidersFromEnv(env);
      expect(behaviorEnvMismatch(identity({ env }).env, caller())).toBeNull();
      writeFileSync(module, text('b'));
      expect(behaviorEnvMismatch(identity({ env }).env, caller())).toBe('env GBRAIN_GUARDRAILS_MODULE');
      await loadGuardrailProvidersFromEnv(env);
      expect(behaviorEnvMismatch(identity({ env }).env, caller())).toBe('env GBRAIN_GUARDRAILS_MODULE');
      // Edited while it is imported (here by itself): the text read around the import is no proof of the text that runs.
      const moving = join(root, 'moving', 'guardrail.mjs');
      mkdirSync(join(root, 'moving'));
      const first = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(moving)}, 'edited');\n${text('c')}`;
      writeFileSync(moving, first);
      env.GBRAIN_GUARDRAILS_MODULE = moving;
      await loadGuardrailProvidersFromEnv(env);
      expect(readFileSync(moving, 'utf8')).toBe('edited');
      expect(behaviorEnvMismatch(identity({ env }).env, caller())).toBe('env GBRAIN_GUARDRAILS_MODULE');
      writeFileSync(moving, first);
      expect(behaviorEnvMismatch(identity({ env }).env, caller())).toBe('env GBRAIN_GUARDRAILS_MODULE');
    } finally { __resetGuardrailProvidersForTests(); }
  });

  test('narrowing never lets a caller borrow a credential or a provider it did not configure (who may connect is the uid check below, never the identity)', () => {
    homeWithConfig('a');
    const env = (extra: Record<string, string>) => identity({ env: { GBRAIN_HOME: '/home/alice-example', ...extra } });
    for (const name of ['OPENAI_API_KEY', 'AZURE_OPENAI_API_KEY', 'VOYAGE_API_KEY', 'ANTHROPIC_API_KEY', 'TYPESAFE_API_KEY', 'JEV_TYPESAFE_API_KEY']) {
      expect(cliSocketIdentityMismatch(env({ [name]: 'k' }), env({})), name).toBe(`provider key ${name}`);
      expect(cliSocketIdentityMismatch(env({}), env({ [name]: 'k' })), name).toBe(`provider key ${name}`);
    }
    const azure = { AZURE_OPENAI_ENDPOINT: 'https://azure.acme-example.test', AZURE_OPENAI_DEPLOYMENT: 'd', AZURE_OPENAI_USE_ENTRA: '1' };
    expect(cliSocketIdentityMismatch(env(azure), env({}))).not.toBeNull();
    expect(cliSocketIdentityMismatch(env({}), env(azure))).not.toBeNull();
  });

  test('every GBRAIN_* name in src is classified: read behavior (READ_BEHAVIOR_ENV) or listed here as unable to change a socket read', () => {
    const names = new Set<string>();
    for (const file of new Bun.Glob('src/**/*.ts').scanSync('.')) {
      for (const match of readFileSync(file, 'utf8').matchAll(/GBRAIN_[A-Z0-9_]*[A-Z0-9]/g)) names.add(match[0]);
    }
    const unclassified = [...names].filter(name => !READ_BEHAVIOR_ENV.includes(name)
      && !NOT_READ_BEHAVIOR.has(name) && !NOT_READ_BEHAVIOR_PREFIXES.some(prefix => name.startsWith(prefix))).sort();
    expect(unclassified).toEqual([]);
    for (const name of READ_BEHAVIOR_ENV) expect(names.has(name), name).toBe(true);
  });
});

describe('run directory and socket checks', () => {
  test('ensurePrivateDir creates 0700, tightens an open directory this uid owns, refuses a symlink', () => {
    const dir = join(root, 'home', '.gbrain', 'run');
    ensurePrivateDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    chmodSync(dir, 0o755);
    expect(privateDirProblem(dir)).toBe('open_permissions');
    ensurePrivateDir(dir);
    expect(privateDirProblem(dir)).toBeNull();
    const link = join(root, 'link-run');
    symlinkSync(dir, link);
    expect(privateDirProblem(link)).toBe('symlink');
    expect(() => ensurePrivateDir(link)).toThrow(/symlink/);
  });

  test('a directory or socket owned by another uid is refused, never repaired', () => {
    const dir = runDir();
    const foreign: FsGuardDeps = { lstat: path => lstatSync(path), stat: path => statSync(path), uid: () => uid + 1 };
    expect(privateDirProblem(dir, foreign)).toBe('foreign_owner');
    expect(() => ensurePrivateDir(dir, foreign)).toThrow(/foreign_owner/);
    expect(privateDirProblem(dir, { ...foreign, uid: () => undefined })).toBe('no_uid');
  });

  test('the CLI refuses a regular file, a symlinked socket and an open socket before connecting', async () => {
    const dir = runDir();
    const path = join(dir, 'cli.sock');
    expect(connectProblem(path, dir)).toBe('missing');
    writeFileSync(path, 'x');
    expect(privateSocketProblem(path)).toBe('not_socket');
    rmSync(path);
    const real = join(root, 'real.sock');
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(real, resolve));
    try {
      symlinkSync(real, path);
      expect(connectProblem(path, dir)).toBe('symlink');
      rmSync(path);
      chmodSync(real, 0o666);
      expect(privateSocketProblem(real)).toBe('open_permissions');
      chmodSync(real, 0o600);
      expect(privateSocketProblem(real)).toBeNull();
      expect(privateSocketProblem(real, { lstat: p => lstatSync(p), uid: () => uid + 1 })).toBe('foreign_owner');
    } finally {
      server.close();
    }
  });

  test('GBRAIN_HOME and .gbrain must be this user\'s and writable by no one else (sticky excepted), on both sides', () => {
    const dir = runDir();
    const home = join(root, 'home');
    const path = join(dir, 'cli.sock');
    expect(ancestorProblem(dir)).toBeNull();
    for (const [target, mode] of [[home, 0o775], [home, 0o757], [join(home, '.gbrain'), 0o770]] as const) {
      chmodSync(target, mode);
      expect(ancestorProblem(dir)).toEqual({ path: target, reason: 'open_permissions' });
      expect(connectProblem(path, dir)).toBe('open_permissions');
      expect(() => ensurePrivateDir(dir)).toThrow(/open_permissions/);
      chmodSync(target, 0o700);
    }
    chmodSync(home, 0o1777);
    expect(trustedAncestorProblem(home)).toBeNull();
    chmodSync(home, 0o700);
    const foreignHome: FsGuardDeps = { lstat: p => lstatSync(p), stat: p => p === home ? { ...statSync(p), isDirectory: () => true, uid: uid + 1 } as never : statSync(p), uid: () => uid };
    expect(ancestorProblem(dir, foreignHome)).toEqual({ path: home, reason: 'foreign_owner' });
    expect(() => ensurePrivateDir(dir, foreignHome)).toThrow(/foreign_owner/);
  });

  test('a bound socket is only verified, never chmod\'ed: an open, symlinked or foreign one is refused as found', async () => {
    const dir = runDir();
    const path = join(dir, 'cli.sock');
    const server = net.createServer();
    const umask = process.umask(0o022);
    try { await new Promise<void>(resolve => server.listen(path, resolve)); } finally { process.umask(umask); }
    try {
      const real: FsGuardDeps = { lstat: p => lstatSync(p), uid: () => uid };
      const openMode = lstatSync(path).mode & 0o777;
      expect(openMode & 0o077).not.toBe(0);
      expect(() => verifyBoundSocket(path, real)).toThrow(/open_permissions/);
      expect(lstatSync(path).mode & 0o777).toBe(openMode);
      chmodSync(path, 0o600);
      expect(verifyBoundSocket(path, real)).toBe(lstatSync(path).ino);
      expect(() => verifyBoundSocket(path, { ...real, lstat: p => ({ ...lstatSync(p), isSymbolicLink: () => true, isSocket: () => false }) as never })).toThrow(/symlink/);
      expect(() => verifyBoundSocket(path, { ...real, uid: () => uid + 1 })).toThrow(/foreign_owner/);
    } finally {
      server.close();
    }
  });
});

describe('serve listener', () => {
  const bindings: CliSocketBinding[] = [];
  afterEach(() => { for (const b of bindings.splice(0)) b.close(); });

  const serveIdentity = (databaseUrl = 'postgresql://alice-example@db.acme-example.test/brain'): CliSocketIdentity => (mkdirSync(join(root, 'home', '.gbrain'), { recursive: true, mode: 0o700 }), cliSocketIdentity({
    config: { engine: 'postgres', database_url: databaseUrl }, brainId: 'host', configDir: join(root, 'home', '.gbrain'), configFile: join(root, 'home', '.gbrain', 'config.json'), version: '1.0.0', env: {} }));
  const request = (identity: CliSocketIdentity): CliSocketRequest => ({ v: 1, identity, command: 'search', kind: 'op', op: 'search', params: { query: 'q' },
    routing: { cwd: '/', source_env: null }, cli: { quiet: false, timeout_ms: null } });

  async function start(overrides: Partial<Parameters<typeof startCliSocketServer>[0]> = {}) {
    const lines: string[] = [];
    const home = join(root, 'home', '.gbrain');
    const binding = await startCliSocketServer({ engine, log: line => lines.push(line), home, identity: serveIdentity(), brainId: () => 'host',
      execute: async () => ({ frame: okFrame, settled: Promise.resolve() }), ...overrides });
    if (binding) bindings.push(binding);
    return { binding, lines, path: cliSocketPath(home) };
  }

  test('closing a serve drops its exit listener and the test undo puts console and stderr back', async () => {
    const before = { exits: process.listenerCount('exit'), log: console.log, error: console.error, write: process.stderr.write };
    const { binding } = await start();
    expect(process.listenerCount('exit')).toBe(before.exits + 1);
    expect(console.log).not.toBe(before.log);
    binding!.close();
    expect(process.listenerCount('exit')).toBe(before.exits);
    _uninstallOutputCaptureForTests();
    expect([console.log, console.error, process.stderr.write]).toEqual([before.log, before.error, before.write]);
  });

  test('this platform reads peer credentials (otherwise the serve would refuse to start)', () => {
    if (process.platform === 'linux' || process.platform === 'darwin') expect(peerCredSupport().ok).toBe(true);
  });

  test('binds 0600 even under an open process umask (the kernel creates it so), restores the umask, and answers a matching identity; refuses a mismatched one', async () => {
    const umask = process.umask(0o000);
    let started: Awaited<ReturnType<typeof start>>;
    try { started = await start(); expect(process.umask()).toBe(0o000); } finally { process.umask(umask); }
    const { binding, path } = started;
    expect(binding).not.toBeNull();
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toEqual({ frame: okFrame });
    expect(await exchangeCliSocket(path, request({ ...serveIdentity(), version: '1.0.1' }), 5_000)).toEqual({ reason: 'refused (identity_mismatch): version' });
    expect(await exchangeCliSocket(path, request(serveIdentity('postgresql://alice-example@db.acme-example.test:6543/brain')), 5_000)).toEqual({ reason: 'refused (identity_mismatch): database port' });
    expect(started.lines.filter(line => line.includes('identity_mismatch'))).toEqual([
      "[gbrain serve] cli-socket: refused a CLI call: identity_mismatch (version differs from this serve's); that CLI takes its cold path.",
      "[gbrain serve] cli-socket: refused a CLI call: identity_mismatch (database port differs from this serve's); that CLI takes its cold path.",
    ]);
    await exchangeCliSocket(path, request({ ...serveIdentity(), version: '1.0.1' }), 5_000);
    expect(started.lines.filter(line => line.includes('identity_mismatch')).length).toBe(2);
  });

  test('GBRA-175: a probe gets the handshake alone, runs nothing, and names a version mismatch', async () => {
    let executed = 0;
    const { path } = await start({ execute: async () => { executed++; return { frame: okFrame, settled: Promise.resolve() }; } });
    const probe = (identity: CliSocketIdentity) => new Promise<unknown[]>((resolveFrames, reject) => {
      const socket = net.createConnection(path);
      let text = '';
      socket.on('data', data => { text += data.toString(); });
      socket.once('error', reject);
      socket.once('close', () => resolveFrames(text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))));
      socket.once('connect', () => socket.write(JSON.stringify({ v: 1, kind: 'probe', identity }) + '\n'));
    });
    expect(await probe(serveIdentity())).toEqual([{ v: 1, accepted: true }]);
    expect(await probe({ ...serveIdentity(), version: '1.0.1' })).toEqual([{ v: 1, accepted: false, reason: 'identity_mismatch', mismatch: 'version' }]);
    expect(executed).toBe(0);
  });

  test('a refusal is counted by part (never its value) for doctor cli_socket_refusals, and the CLI prints a degraded notice whatever GBRAIN_DEBUG says', async () => {
    const { binding, path } = await start();
    const drifted = { ...serveIdentity(), env: { values: { AZURE_OPENAI_API_VERSION: 'f'.repeat(64) }, credentials: [] } };
    for (let i = 0; i < 3; i++) expect(await exchangeCliSocket(path, request(drifted), 5_000)).toEqual({ reason: 'refused (identity_mismatch): env AZURE_OPENAI_API_VERSION' });
    expect(await exchangeCliSocket(path, request({ ...serveIdentity(), version: '1.0.1' }), 5_000)).toHaveProperty('reason');
    binding!.close();
    bindings.length = 0;
    const record = readRefusals(join(root, 'home', '.gbrain', 'run'))!;
    expect(record.parts['env AZURE_OPENAI_API_VERSION']!.count).toBe(3);
    expect(record.parts.version!.count).toBe(1);
    expect(JSON.stringify(record)).not.toContain('f'.repeat(64));
    await withEnv({ GBRAIN_HOME: join(root, 'home') }, async () => {
      const [check] = await cliSocketRefusalsEntry.run({} as never) as unknown as Array<{ status: string; message: string; details: { refusals: number } }>;
      expect(check!.status).toBe('warn');
      expect(check!.details.refusals).toBe(4);
      expect(check!.message).toContain('env AZURE_OPENAI_API_VERSION differs');
      rmSync(join(root, 'home', '.gbrain', 'run', 'cli-socket-refusals.json'));
      expect((await cliSocketRefusalsEntry.run({} as never) as Array<{ status: string }>)[0]!.status).toBe('ok');
    });
    const err: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    const writeOut = process.stdout.write.bind(process.stdout);
    const capture = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    process.stderr.write = capture;
    process.stdout.write = capture;
    try {
      await withEnv({ GBRAIN_DEBUG: undefined }, async () => {
        await noteCliSocketRefusal('refused (identity_mismatch): env AZURE_OPENAI_API_VERSION');
        await noteCliSocketRefusal('refused (busy)');
        await noteCliSocketRefusal('connect_failed (ENOENT)');
      });
    } finally {
      process.stderr.write = write;
      process.stdout.write = writeOut;
    }
    const printed = err.join('');
    expect(printed).toContain('socket_identity_mismatch');
    expect(printed).toContain('env AZURE_OPENAI_API_VERSION differs');
    expect(printed).toContain('gbrain doctor --only cli_socket_refusals --json');
    expect(printed.match(/socket_identity_mismatch/g)!.length).toBe(1);
  });

  test('a serve counts from zero: opening the socket replaces an earlier serve\'s count, and an exited serve\'s count is ignored', async () => {
    const dir = runDir();
    const earlier = (pid: number) => writeFileSync(join(dir, REFUSALS_FILE), JSON.stringify({ v: 1, pid, started_at: new Date().toISOString(),
      parts: { 'config contents': { count: 40, first_at: new Date().toISOString(), last_at: new Date().toISOString() } } }));
    const exited = Bun.spawnSync(['true']).pid;
    earlier(exited);
    expect(readRefusals(dir)).toBeNull();
    earlier(process.pid);
    expect(readRefusals(dir)!.parts['config contents']!.count).toBe(40);
    // Linux says when a process started, so another process that got the exited serve's pid is told apart.
    if (process.platform === 'linux') {
      writeFileSync(join(dir, REFUSALS_FILE), readFileSync(join(dir, REFUSALS_FILE), 'utf8').replace('{', '{"pid_start":"1",'));
      expect(readRefusals(dir)).toBeNull();
    }
    await start();
    expect(readRefusals(dir)).toMatchObject({ pid: process.pid, parts: {} });
  });

  test('a serve whose own environment changed after the socket opened (a ~/.gbrain/.env line it loaded) refuses a caller that matches the old one', async () => {
    await withEnv({ GBRAIN_SEARCH_EXCLUDE: undefined, VOYAGE_API_KEY: undefined, CLAUDE_CONFIG_DIR: undefined }, async () => {
      const { path } = await start();
      const ask = () => exchangeCliSocket(path, request(serveIdentity()), 5_000);
      expect(await ask()).toEqual({ frame: okFrame });
      for (const [name, part] of [['GBRAIN_SEARCH_EXCLUDE', 'env'], ['VOYAGE_API_KEY', 'provider key']] as const) {
        await withEnv({ [name]: 'synthetic' }, async () => expect(await ask()).toEqual({ reason: `refused (identity_mismatch): ${part} ${name}` }));
        expect(await ask()).toEqual({ frame: okFrame });
      }
      // The claude login is compared per request, only when a model runs through that command.
      await withEnv({ CLAUDE_CONFIG_DIR: 'synthetic' }, async () => expect(await ask()).toEqual({ frame: okFrame }));
    });
  });

  test('doctor names the restart when a setting changed under the serve, and the caller when its environment differs', async () => {
    const { binding, path } = await start();
    await exchangeCliSocket(path, request({ ...serveIdentity(), config_sha256: 'edited' }), 5_000);
    binding!.close();
    bindings.length = 0;
    const doctor = () => withEnv({ GBRAIN_HOME: join(root, 'home') }, async () =>
      (await cliSocketRefusalsEntry.run({} as never) as unknown as Array<{ status: string; message: string; fix: { actor: string; verify?: unknown } }>)[0]!);
    const stale = await doctor();
    expect(stale.status).toBe('warn');
    expect(stale.message).toContain("config contents differs from the serve's (1,");
    expect(stale.message).toContain(`Restart the serve (pid ${process.pid})`);
    expect(stale.message).toContain('config.json was changed after the serve started');
    expect(stale.message).not.toContain('Run the caller');
    expect(stale.fix).toMatchObject({ actor: 'user' });
    expect(stale.fix.verify).toBeDefined();
  });

  test('a config.json edited while the serve was starting refuses every call: the serve runs on the settings it read first', async () => {
    const { file } = homeWithConfig('home', '{"engine":"postgres","chat_model":"provider-a:new"}');
    const connect = async (connected: Record<string, unknown>) => {
      const started = { kind: 'postgres', connectedDatabaseUrl: 'postgresql://alice-example@db.acme-example.test/brain' } as unknown as BrainEngine;
      FILE_CONFIG_BY_ENGINE.set(started, connected as unknown as GBrainConfig);
      const { binding, path } = await start({ engine: started, identity: undefined });
      const sent = cliSocketIdentity({ config: { engine: 'postgres', database_url: 'postgresql://alice-example@db.acme-example.test/brain' }, brainId: 'host',
        configDir: join(root, 'home', '.gbrain'), configFile: file, version: VERSION, env: process.env });
      try { return await exchangeCliSocket(path, request(sent), 5_000); } finally { binding!.close(); }
    };
    await withEnv({ GBRAIN_HOME: join(root, 'home'), GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined }, async () => {
      const read = loadConfig()!;
      expect(await connect({ ...read, chat_model: 'provider-a:old' })).toEqual({ reason: 'refused (identity_mismatch): config contents' });
      expect(await connect({ ...read, skills: { resolver: { enabled: true } } })).toEqual({ frame: okFrame });
      expect(await connect({ ...read })).toEqual({ frame: okFrame });
    });
    // The serve takes the brain's merged config into its identity: a key only the database holds makes the provider callable.
    const started = { kind: 'postgres', connectedDatabaseUrl: 'postgresql://alice-example@db.acme-example.test/brain' } as unknown as BrainEngine;
    MERGED_CONFIG_BY_ENGINE.set(started, { engine: 'postgres', openrouter_api_key: 'synthetic' } as GBrainConfig);
    await withEnv({ GBRAIN_HOME: join(root, 'home'), OPENROUTER_BASE_URL: undefined, OPENROUTER_API_KEY: undefined }, async () => {
      const { binding, path } = await start({ engine: started, identity: undefined });
      const sent = cliSocketIdentity({ config: { engine: 'postgres', database_url: 'postgresql://alice-example@db.acme-example.test/brain' }, brainId: 'host',
        configDir: join(root, 'home', '.gbrain'), configFile: file, version: VERSION, env: { ...process.env, OPENROUTER_BASE_URL: 'https://proxy.acme-example.test/v1' } });
      try { expect(await exchangeCliSocket(path, request(sent), 5_000)).toEqual({ reason: 'refused (identity_mismatch): env OPENROUTER_BASE_URL' }); } finally { binding!.close(); }
    });
    const base = { engine: 'postgres' } as GBrainConfig;
    const edited = { engine: 'postgres', embedding_multimodal: true } as GBrainConfig;
    expect(readSettingsChanged(base, edited, {})).toBe(true);
    expect(readSettingsChanged(base, edited, { GBRAIN_EMBEDDING_MULTIMODAL: 'true' })).toBe(false);
  });

  test('a client that goes away before its answer aborts the request\'s signal, and the serve logs it', async () => {
    let seen: AbortSignal | undefined;
    let release!: () => void;
    const settled = new Promise<void>(resolve => { release = resolve; });
    const { path, lines } = await start({ execute: async (_request, signal) => {
      seen = signal;
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      release();
      return { frame: okFrame, settled };
    } });
    expect(await exchangeCliSocket(path, request(serveIdentity()), 300)).toEqual({ reason: 'round_trip_timeout' });
    await settled;
    expect(seen!.aborted).toBe(true);
    expect(String((seen!.reason as Error).message)).toBe('client_disconnected');
    expect(lines.join('\n')).toMatch(/a search request's client disconnected after \d+ ms; its remaining work is cancelled\./);
  });

  test('rejects a peer whose kernel uid differs, and one whose uid cannot be read, even when it presents the serve\'s exact identity', async () => {
    let calls = 0;
    // The first read is the start-up self-test on this process's own connection.
    const { binding, path, lines } = await start({ peerCred: { ok: true, read: () => (calls++ === 0 ? uid : uid + 1) } });
    expect(binding).not.toBeNull();
    const outcome = await exchangeCliSocket(path, request(serveIdentity()), 5_000);
    expect('reason' in outcome && outcome.reason).toMatch(/^serve_closed|connect_failed|lost/);
    expect(lines.join('\n')).toContain(`rejected a connection from uid ${uid + 1}`);
    binding!.close();
    bindings.length = 0;
    calls = 0;
    const second = await start({ peerCred: { ok: true, read: () => (calls++ === 0 ? uid : null) } });
    expect(await exchangeCliSocket(second.path, request(serveIdentity()), 5_000)).toHaveProperty('reason');
    expect(second.lines.join('\n')).toContain('rejected a connection from an unverifiable peer');
  });

  test('fails closed when peer credentials are unsupported or the self-test sees another uid', async () => {
    const unsupported = await start({ peerCred: { ok: false, reason: 'no peer-credential call is wired for testos' } });
    expect(unsupported.binding).toBeNull();
    expect(unsupported.lines.join('\n')).toContain('peer credentials cannot be verified on this platform (no peer-credential call is wired for testos)');
    expect(() => lstatSync(unsupported.path)).toThrow();
    const wrong = await start({ peerCred: { ok: true, read: () => uid + 1 } });
    expect(wrong.binding).toBeNull();
    expect(wrong.lines.join('\n')).toContain('self-test');
  });

  test('refuses PGLite brains and a symlinked run directory', async () => {
    expect((await start({ engine: { kind: 'pglite' } as BrainEngine })).binding).toBeNull();
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    mkdirSync(join(root, 'home', '.gbrain'), { recursive: true });
    symlinkSync(elsewhere, join(root, 'home', '.gbrain', 'run'));
    const { binding, lines } = await start();
    expect(binding).toBeNull();
    expect(lines.join('\n')).toContain('(symlink)');
  });

  test('refuses to start on a mount brain, or when the engine does not report the database it connected to', async () => {
    const mount = await start({ brainId: () => 'mnt-example' });
    expect(mount.binding).toBeNull();
    expect(mount.lines.join('\n')).toContain('this serve is on mount brain "mnt-example"');
    expect(() => lstatSync(mount.path)).toThrow();
    const unknown = await start({ engine: { kind: 'postgres' } as BrainEngine });
    expect(unknown.binding).toBeNull();
    expect(unknown.lines.join('\n')).toContain('does not report the database it connected to');
  });

  test('a request holds its slot until its work settles, not until it answered', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const { path } = await start({ execute: async () => ({ frame: { v: 1, kind: 'fallback', reason: 'timeout' }, settled: pending }) });
    for (let i = 0; i < 8; i++) expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toEqual({ frame: { v: 1, kind: 'fallback', reason: 'timeout' } });
    expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toEqual({ reason: 'refused (busy)' });
    release();
    await Bun.sleep(20);
    expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toHaveProperty('frame');
  });

  test('a request whose work is still unsettled at the round-trip cap is logged once', async () => {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const { path, lines } = await start({ stuckAfterMs: 50, execute: async () => ({ frame: { v: 1, kind: 'fallback', reason: 'timeout' }, settled: pending }) });
    await exchangeCliSocket(path, request(serveIdentity()), 5_000);
    await Bun.sleep(150);
    expect(lines.filter(line => line.includes('is still running')).length).toBe(1);
    expect(lines.join('\n')).toContain('a search request is still running');
    release();
    await Bun.sleep(20);
    const { path: second, lines: quiet } = await start({ home: join(root, 'quiet', '.gbrain'), stuckAfterMs: 50 } as never);
    await exchangeCliSocket(second, request(serveIdentity()), 5_000);
    await Bun.sleep(150);
    expect(quiet.filter(line => line.includes('is still running'))).toEqual([]);
  });

  test('without a peer-credential reader the CLI never connects', async () => {
    const { path } = await start();
    let connections = 0;
    const counter = net.createServer(socket => { connections++; socket.destroy(); });
    const probe = join(runDir(), 'probe.sock');
    await new Promise<void>(resolve => counter.listen(probe, resolve));
    try {
      expect(await exchangeCliSocket(probe, request(serveIdentity()), 5_000, { ok: false, reason: 'no peer-credential call is wired for testos' }))
        .toEqual({ reason: 'peer_credentials_unsupported (no peer-credential call is wired for testos)' });
      await Bun.sleep(20);
      expect(connections).toBe(0);
      expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toEqual({ frame: okFrame });
    } finally {
      counter.close();
    }
  });

  test('a response frame missing a field the CLI reads, or of an unknown kind, is malformed', async () => {
    const valid: unknown[] = [okFrame, { v: 1, kind: 'error', error: { code: 'page_not_found', message: 'm' }, output: [['stderr', 'x']] }, { v: 1, kind: 'fallback', reason: 'r' }];
    for (const frame of valid) expect(isResultFrame(frame)).toBe(true);
    const malformed: unknown[] = [
      { v: 1, kind: 'result', result: 1, meta: null, notices: [] },
      { v: 1, kind: 'result', result: 1, meta: null, notices: [], output: [['stdout']] },
      { v: 1, kind: 'result', result: 1, meta: 'x', notices: [], output: [] },
      { v: 1, kind: 'result', result: 1, meta: null, notices: [{}], output: [] },
      { v: 1, kind: 'result', result: 1, meta: null, notices: [{ code: 'x' }], output: [] },
      { v: 1, kind: 'error', output: [] },
      { v: 1, kind: 'error', error: { message: 'no code' }, output: [] },
      { v: 1, kind: 'timeout', label: 'l', ms: 1, output: [] },
      { v: 1, kind: 'mystery' },
      { v: 1, kind: 'fallback' },
      { v: 2, kind: 'fallback', reason: 'r' },
    ];
    for (const frame of malformed) expect(isResultFrame(frame)).toBe(false);
    const dir = runDir();
    const path = join(dir, 'cli.sock');
    const lines = [JSON.stringify(malformed[0]), JSON.stringify({ v: 1, accepted: 'yes' })];
    for (const [handshake, result] of [['{"v":1,"accepted":true}', lines[0]], [lines[1], '']] as const) {
      const server = net.createServer(socket => socket.once('data', () => socket.write(`${handshake}\n${result}${result ? '\n' : ''}`)));
      await new Promise<void>(resolve => server.listen(path, resolve));
      try {
        expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toEqual({ reason: 'malformed_response' });
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }
  });

  test('the whole exchange is bounded: about 30 s, or the CLI\'s --timeout when shorter', async () => {
    expect(cliSocketRoundTripMs(null)).toBe(30_000);
    expect(cliSocketRoundTripMs(5_000)).toBe(5_000);
    expect(cliSocketRoundTripMs(600_000)).toBe(30_000);
    const path = join(runDir(), 'cli.sock');
    const server = net.createServer(socket => socket.once('data', () => socket.write('{"v":1,"accepted":true}\n')));
    await new Promise<void>(resolve => server.listen(path, resolve));
    try {
      const started = performance.now();
      expect(await exchangeCliSocket(path, request(serveIdentity()), 300)).toEqual({ reason: 'round_trip_timeout' });
      expect(performance.now() - started).toBeLessThan(2_000);
    } finally {
      server.close();
    }
  });

  test('a serve that dies after the handshake sends the CLI to its cold path', async () => {
    const path = join(runDir(), 'cli.sock');
    const server = net.createServer(socket => socket.once('data', () => { socket.write('{"v":1,"accepted":true}\n'); setTimeout(() => socket.destroy(), 20); }));
    await new Promise<void>(resolve => server.listen(path, resolve));
    try {
      expect(await exchangeCliSocket(path, request(serveIdentity()), 5_000)).toEqual({ reason: 'serve_closed_mid_request' });
    } finally {
      server.close();
    }
  });

  test('a wedged serve that never answers the handshake is abandoned within the handshake timeout', async () => {
    const path = join(runDir(), 'cli.sock');
    const server = net.createServer(() => { /* never answers */ });
    await new Promise<void>(resolve => server.listen(path, resolve));
    try {
      const started = performance.now();
      expect(await exchangeCliSocket(path, request(serveIdentity()), 60_000)).toEqual({ reason: 'handshake_timeout' });
      expect(performance.now() - started).toBeLessThan(3_000);
    } finally {
      server.close();
    }
  });
});

test('a well-formed frame whose payload the renderer cannot handle prints nothing and sends the CLI to its cold path', async () => {
  const op = (await loadOperation('search'))!;
  const written: string[] = [];
  const saved = { out: process.stdout.write, err: process.stderr.write };
  const record = (chunk: unknown) => { written.push(String(chunk)); return true; };
  process.stdout.write = record as typeof process.stdout.write;
  process.stderr.write = record as typeof process.stderr.write;
  let outcome: boolean | Error;
  try {
    outcome = await renderOp('search', op, { query: 'q' }, { v: 1, kind: 'result', result: 5, meta: null, notices: [], output: [['stdout', 'handler line\n']], source: null })
      .catch((error: Error) => error);
  } finally {
    Object.assign(process.stdout, { write: saved.out });
    Object.assign(process.stderr, { write: saved.err });
  }
  expect(outcome).toBe(false);
  expect(written).toEqual([]);
});

test('each warm request has its own first chat-fallback hop queue; the process queue is untouched', async () => {
  installOutputCapture();
  __resetChatFallbackHopNoticeForTests();
  const hop = (why: string) => () => ({ code: 'chat_fallback_hop', kind: 'safety', why }) as never;
  expect(queueFirstFallbackHop(hop('process'))).toBe(true);
  const seen: unknown[][] = [];
  for (const name of ['a', 'b']) {
    await withOutputCapture(new OutputCapture(), async () => {
      expect(queueFirstFallbackHop(hop(name))).toBe(true);
      expect(queueFirstFallbackHop(hop(`${name}-again`))).toBe(false);
      seen.push(takeChatFallbackHopNotices());
    });
  }
  expect(seen).toEqual([[{ code: 'chat_fallback_hop', kind: 'safety', why: 'a' }], [{ code: 'chat_fallback_hop', kind: 'safety', why: 'b' }]]);
  expect(takeChatFallbackHopNotices()).toEqual([{ code: 'chat_fallback_hop', kind: 'safety', why: 'process' }]);
  __resetChatFallbackHopNoticeForTests();
});

test('an OperationError round-trips with every field the CLI renderer reads', () => {
  const original = opError('page_not_found', 'Page not found: notes/alpha-example', 'Check the slug.', {
    fix: { argv: ['gbrain', 'get', 'notes/alpha-example', '--include-deleted'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Shows deleted pages too.' },
  });
  const revived = reviveOperationError(JSON.parse(JSON.stringify(serializeOperationError(original))));
  expect(revived).toBeInstanceOf(OperationError);
  expect(revived.toJSON()).toEqual(original.toJSON());
  expect({ ...revived }).toEqual({ ...original });
});

test('serve.cli_socket joins the connect-time config merge from its bulk snapshot only, never a read of its own', async () => {
  const base: GBrainConfig = { engine: 'postgres' };
  const reads: string[] = [];
  const reader = (table: Record<string, string> | null) => ({
    getConfig: async (key: string) => { reads.push(key); return table?.[key] ?? null; },
    ...(table ? { getAllConfig: async () => ({ ...table }) } : {}),
  });
  expect((await loadConfigWithEngine(reader({ 'serve.cli_socket': ' Yes ' }), base))?.serve_cli_socket).toBe(true);
  expect((await loadConfigWithEngine(reader({ 'serve.cli_socket': 'false' }), base))?.serve_cli_socket).toBe(false);
  expect((await loadConfigWithEngine(reader({}), base))?.serve_cli_socket).toBeUndefined();
  expect(reads).toEqual([]);
  const perKey = await loadConfigWithEngine({ getConfig: async (key: string) => { reads.push(key); return key === 'serve.cli_socket' ? 'true' : null; } }, base);
  expect(perKey?.serve_cli_socket).toBeUndefined();
  expect(reads.length).toBeGreaterThan(0);
  expect(reads).not.toContain('serve.cli_socket');
});
