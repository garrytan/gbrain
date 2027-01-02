/**
 * Standalone CLI subcommands for GBrain Agent Relay v2:
 *   - `gbrain relay grant <create|list|revoke>`
 *   - `gbrain relay canary --v2`
 *
 * Strictly pre-connect and engine-free: operates ONLY on the isolated
 * mode-0600 RelayV2Store (`<GBRAIN_HOME>/relay/relay-v2.sqlite`). Never imports
 * src/relay/ or BrainEngine.
 */
import { Database } from 'bun:sqlite';
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, unlinkSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import {
  assertRelayV2CanaryAdmission,
  computeRelayV2ReleaseSha,
  resolveRelayV2DeploymentConfig,
  runRelayV2Canary as executeRelayV2Canary,
} from '../relay-session/canary-v2.ts';
import {
  callRelayV2McpTool,
  readPrivateTokenFile,
  resolveRelayV2ClientConfig,
  streamRelayV2SessionEvents,
} from '../relay-session/client.ts';
import {
  createLocalDriverBridge,
  MockDriver,
  type RelayV2DriverExecutionBridge,
} from '../relay-session/drivers/mock-driver.ts';
import { createLocalUdsWorkerDaemon, type RelayV2WorkerDaemon } from '../relay-session/worker-client.ts';
import {
  hashRelayV2Token,
  issueRelayV2Grant,
  RELAY_V2_VALID_ISOLATION_LEVELS,
  RELAY_V2_VALID_REQUIRE_ROUTES,
  RELAY_V2_VALID_ROLES,
  RELAY_V2_VALID_TRUST_TIERS,
} from '../relay-session/grants.ts';
import { RelayV2HttpHandler, startRelayV2Server, type RelayV2ServerHandle } from '../relay-session/mcp-server.ts';
import {
  RELAY_V2_CLI_WAIT_CAP_MS,
  RelayV2PubSub,
  type RelayV2ToolName,
} from '../relay-session/operations.ts';
import {
  RelayV2StoreSecurityError,
  resolveDefaultRelayV2DbPath,
  resolveDefaultRelayV2OperatorTokenPath,
} from '../relay-session/paths.ts';
import { openRelayV2Store } from '../relay-session/store.ts';
import { RelayV2Sweeper } from '../relay-session/sweeper.ts';
import { RelayV2WebhookDispatcher } from '../relay-session/webhooks.ts';
import {
  ensureLocalUdsWorkerSecretAndGrant,
  startWorkerUdsServer,
  type WorkerUdsServerHandle,
} from '../relay-session/worker-uds.ts';
import { RELAY_V2_WORKER_MAX_BODY_BYTES, RELAY_V2_WORKER_PREFIX, RelayV2WorkerServer } from '../relay-session/worker-server.ts';
import { withRelayDbInitLock } from '../relay-session/store-open.ts';
import { mintRandomIdempotencyKey } from '../relay-session/store-ops.ts';
import {
  RELAY_V2_DEFAULT_CANARY_TTL_HOURS,
  RELAY_V2_DEFAULT_GRANT_TTL_DAYS,
  RELAY_V2_DEFAULT_HOST,
  RELAY_V2_DEFAULT_PORT,
  RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS,
  type RelayV2IsolationLevel,
  type RelayV2RequireRoute,
  type RelayV2Role,
  type RelayV2WorkerTrustTier,
} from '../relay-session/types.ts';

/** A 32-byte relay public key in base64url (43 characters), which can begin with `--` (about 1 in 4,096). */
const RELAY_PUBLIC_KEY_ARG = /^[A-Za-z0-9_-]{43}$/;
const RELAY_PUBLIC_KEY_FLAGS = new Set(['--x25519-pubkey', '--pubkey']);

function readFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag) {
      const next = args[i + 1];
      if (next === undefined || next.trim().length === 0 || (next.startsWith('--') && !(RELAY_PUBLIC_KEY_FLAGS.has(flag) && RELAY_PUBLIC_KEY_ARG.test(next)))) {
        throw new Error(`Missing or empty value for ${flag}`);
      }
      return next;
    }
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  for (const cur of args) {
    if (cur === '--') break;
    if (cur === flag) return true;
  }
  return false;
}

function readFirstPositional(args: string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') return args[i + 1];
    if (cur.startsWith('-')) {
      if (valueFlags.has(cur) && i + 1 < args.length) i++;
      continue;
    }
    return cur;
  }
  return undefined;
}

function parseOptionalInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || String(n) !== raw.trim()) {
    throw new Error(`${name} must be an integer`);
  }
  return n;
}

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function emitV2Output(json: boolean, doc: unknown, human: string): Promise<void> {
  await writeStdoutFinal(json ? `${JSON.stringify(doc, null, 2)}\n` : `${human}\n`);
}

/**
 * Refuse opening an Agent Relay v2 SQLite store from any Relay v1 CLI command
 * (status, serve, listen, token, canary) BEFORE v1 opens the DB read-write or
 * installs v1 marker tables. Checks path, realpath, (dev, ino) hardlinks, and
 * read-only sqlite_master inspection without modifying the file or WAL.
 */
export function assertNotRelayV2StorePath(
  dbPath: string,
  env: Record<string, string | undefined> = process.env,
): void {
  if (!dbPath || dbPath === ':memory:') return;
  const candidateAbs = resolve(dbPath);
  const defaultV2Abs = resolve(resolveDefaultRelayV2DbPath(env));
  if (candidateAbs === defaultV2Abs) {
    throw new RelayV2StoreSecurityError(
      `Refusing to open Agent Relay v2 store (${candidateAbs}) with a Relay v1 CLI command; use gbrain relay grant or gbrain relay canary --v2.`,
    );
  }
  if (!existsSync(candidateAbs)) return;
  try {
    const candReal = realpathSync(candidateAbs);
    const candStat = lstatSync(candReal);
    if (candStat.isFile() && candStat.nlink > 1) {
      throw new RelayV2StoreSecurityError(
        `Refusing to open multiply hard-linked Relay database path (nlink=${candStat.nlink}): ${candidateAbs}`,
      );
    }
    if (existsSync(defaultV2Abs)) {
      const v2Real = realpathSync(defaultV2Abs);
      const v2Stat = lstatSync(v2Real);
      if (candReal === v2Real || (candStat.dev === v2Stat.dev && candStat.ino === v2Stat.ino)) {
        throw new RelayV2StoreSecurityError(
          `Refusing to open Agent Relay v2 store (${candidateAbs}) via path/inode alias with a Relay v1 CLI command.`,
        );
      }
    }
    if (!candStat.isFile() || candStat.size === 0) return;
    // Check SQLite magic header first; fail closed on ANY inspection error for
    // an existing SQLite file (e.g. transient SQLITE_BUSY lock) so v1 can never
    // fall through and install v1 marker tables onto a busy v2 store.
    const magicBuf = Buffer.alloc(16);
    const fd = openSync(candReal, 'r');
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, magicBuf, 0, 16, 0);
    } finally {
      closeSync(fd);
    }
    if (bytesRead < 16 || magicBuf.toString('utf8') !== 'SQLite format 3\0') return;
    const roDb = new Database(candReal, { readonly: true });
    try {
      roDb.run('PRAGMA busy_timeout = 5000');
      const stmt = roDb.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'relay_v2_%' LIMIT 1",
      );
      const marker = (() => {
        try {
          return stmt.get() as { name?: string } | null;
        } finally {
          stmt.finalize();
        }
      })();
      if (marker?.name) {
        throw new RelayV2StoreSecurityError(
          `Refusing to open Agent Relay v2 database (${candidateAbs}, table ${marker.name}) with a Relay v1 CLI command; use gbrain relay grant or gbrain relay canary --v2.`,
        );
      }
    } finally {
      roDb.close();
    }
  } catch (err) {
    if (err instanceof RelayV2StoreSecurityError) throw err;
    throw new RelayV2StoreSecurityError(
      `Unable to verify whether ${candidateAbs} is a Relay v2 store (failing closed): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Serialize Relay v1 SQLite opening against concurrent Relay v2 store
 * initialization on the same custom path using the shared cooperative init
 * lock, verifying zero Relay v2 markers both before and after v1 opens.
 */
export function withRelayV1InitGuard<T extends { close?: () => unknown }>(
  dbPath: string,
  openV1: () => T,
  env: Record<string, string | undefined> = process.env,
): T {
  assertNotRelayV2StorePath(dbPath, env);
  if (!dbPath || dbPath === ':memory:') {
    return openV1();
  }
  const abs = resolve(dbPath);
  const parentDir = dirname(abs);
  if (!existsSync(parentDir)) {
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  }
  return withRelayDbInitLock(abs, () => {
    assertNotRelayV2StorePath(dbPath, env);
    const store = openV1();
    try {
      assertNotRelayV2StorePath(dbPath, env);
    } catch (err) {
      try {
        store.close?.();
      } catch { // silent-read-ok: best-effort store close after v2-marker refusal
      }
      throw err;
    }
    return store;
  });
}

function openV2StoreFromArgs(args: string[]) {
  const dbPath = readFlagValue(args, '--db-path') ?? resolveDefaultRelayV2DbPath();
  return openRelayV2Store({ dbPath });
}

async function printGrantHelp(): Promise<void> {
  await writeStdoutFinal(`Usage: gbrain relay grant <create|list|revoke> [options]

Manage cryptographic grants in the isolated Agent Relay v2 store (relay-v2.sqlite).

Subcommands:
  create   Mint a new gbrain_rs_ Bearer and/or Ed25519 grant
           --principal <id>                Principal identifier (required)
           --role <controller|observer|worker|admin|peer>  Grant role (required)
           --label <text>                  Human label
           --auth <bearer|ed25519|both>    Credential type (default: bearer)
           --pubkey <b64url>               Caller-supplied 32-byte Ed25519 public key
           --x25519-pubkey <b64url>        Optional 32-byte X25519 public key (peer mailbox E2EE)
           --require-route <any|loopback|tailnet>  Allowed listener route (default: any)
           --allowed-tailnet-node-id <id>  Optional Tailnet node constraint (requires tailnet)
           --allowed-tailnet-tag <tag>     Optional Tailnet tag constraint (requires tailnet)
           --bind-target <target_id>       Required for worker grants
           --bind-session <session_id>     Bind observer grant to one session
           --isolation <os_isolated|same_uid_advisory>  Required for worker grants
           --trust-tier <owner_only|standard|sandboxed> Required for worker grants
           --scopes <csv>                  Comma-separated scopes
           --allowed-targets <csv>         Allowed targets (default: *)
           --allowed-harnesses <csv>       Allowed harnesses (default: *)
           --max-concurrent-sessions <n>   Session concurrency cap (default: 8)
           --max-lanes <n>                 Active lane cap (default: 4)
           --taint <csv>                   Taint flags (e.g. agent_in_session)
           --ttl-days <n>                  Grant lifetime in days (default: ${RELAY_V2_DEFAULT_GRANT_TTL_DAYS})
           --out-token-file <path>         Write Bearer token atomically to mode-0600 file
           --out-key-file <path>           Write generated Ed25519 private key PEM to mode-0600 file
           --db-path <path>                Override relay-v2.sqlite path
           --json                          Machine-readable JSON output

  list     List grants (metadata only; never reveals secrets)
           [--principal <id>] [--role <role>] [--include-revoked] [--db-path <path>] [--json]

  revoke   Revoke a grant by ID or all grants for a principal
           <grant_id> | --grant-id <id> | --principal <id>
           [--stop-sessions] [--db-path <path>] [--json]
`);
}

/** What a token or grant is worth now; the lists show it, also with --json. */
export const credentialState = (row: { expires_at: string; revoked_at?: string | null }): 'active' | 'expired' | 'revoked' =>
  row.revoked_at ? 'revoked' : Date.parse(row.expires_at) > Date.now() ? 'active' : 'expired';

export async function runRelayV2Grant(args: string[]): Promise<void> {
  const action = args[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    await printGrantHelp();
    return;
  }
  const rest = args.slice(1);
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printGrantHelp();
    return;
  }

  const jsonMode = hasFlag(rest, '--json');
  const store = openV2StoreFromArgs(rest);

  try {
    if (action === 'create') {
      const ALLOWED_CREATE_FLAGS = new Set([
        '--principal',
        '--role',
        '--label',
        '--auth',
        '--pubkey',
        '--x25519-pubkey',
        '--require-route',
        '--allowed-tailnet-node-id',
        '--allowed-tailnet-tag',
        '--bind-target',
        '--bind-session',
        '--isolation',
        '--trust-tier',
        '--scopes',
        '--allowed-targets',
        '--allowed-harnesses',
        '--max-concurrent-sessions',
        '--max-lanes',
        '--ttl-days',
        '--taint',
        '--out-token-file',
        '--out-key-file',
        '--db-path',
        '--json',
      ]);
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i]!;
        if (arg === '--') break;
        if (!arg.startsWith('-')) continue;
        const hasEq = arg.includes('=');
        const flagName = hasEq ? arg.slice(0, arg.indexOf('=')) : arg;
        if (!ALLOWED_CREATE_FLAGS.has(flagName)) {
          throw new Error(`Unsupported flag ${flagName} for 'gbrain relay grant create'`);
        }
        if (!hasEq && flagName !== '--json') i++;
      }
      const principalId = readFlagValue(rest, '--principal');
      const roleRaw = readFlagValue(rest, '--role');
      if (!principalId || !roleRaw) {
        throw new Error(
          'gbrain relay grant create requires --principal <id> and --role <controller|observer|worker|admin|peer>',
        );
      }
      if (!RELAY_V2_VALID_ROLES.includes(roleRaw as RelayV2Role)) {
        throw new Error(`--role must be one of: ${RELAY_V2_VALID_ROLES.join(', ')}`);
      }
      const authRaw = readFlagValue(rest, '--auth');
      if (authRaw && authRaw !== 'bearer' && authRaw !== 'ed25519' && authRaw !== 'both') {
        throw new Error('--auth must be bearer, ed25519, or both');
      }
      const routeRaw = readFlagValue(rest, '--require-route');
      if (routeRaw && !RELAY_V2_VALID_REQUIRE_ROUTES.includes(routeRaw as RelayV2RequireRoute)) {
        throw new Error(`--require-route must be one of: ${RELAY_V2_VALID_REQUIRE_ROUTES.join(', ')}`);
      }
      const isolationRaw = readFlagValue(rest, '--isolation');
      if (isolationRaw && !RELAY_V2_VALID_ISOLATION_LEVELS.includes(isolationRaw as RelayV2IsolationLevel)) {
        throw new Error(`--isolation must be one of: ${RELAY_V2_VALID_ISOLATION_LEVELS.join(', ')}`);
      }
      const trustTierRaw = readFlagValue(rest, '--trust-tier');
      if (trustTierRaw && !RELAY_V2_VALID_TRUST_TIERS.includes(trustTierRaw as RelayV2WorkerTrustTier)) {
        throw new Error(`--trust-tier must be one of: ${RELAY_V2_VALID_TRUST_TIERS.join(', ')}`);
      }

      const ttlDays = parseOptionalInt(readFlagValue(rest, '--ttl-days'), '--ttl-days') ?? RELAY_V2_DEFAULT_GRANT_TTL_DAYS;
      if (ttlDays < 1 || ttlDays > 3650) {
        throw new Error('--ttl-days must be between 1 and 3650');
      }
      const maxSessions = parseOptionalInt(readFlagValue(rest, '--max-concurrent-sessions'), '--max-concurrent-sessions');
      if (maxSessions !== undefined && maxSessions < 1) {
        throw new Error('--max-concurrent-sessions must be at least 1');
      }
      const maxLanes = parseOptionalInt(readFlagValue(rest, '--max-lanes'), '--max-lanes');
      if (maxLanes !== undefined && maxLanes < 1) {
        throw new Error('--max-lanes must be at least 1');
      }
      const outTokenFile = readFlagValue(rest, '--out-token-file');
      const outKeyFile = readFlagValue(rest, '--out-key-file');
      const pubkeyArg = readFlagValue(rest, '--pubkey');
      const x25519PubkeyArg = readFlagValue(rest, '--x25519-pubkey');
      if ((authRaw === undefined || authRaw === 'bearer') && pubkeyArg) {
        throw new Error('--pubkey requires --auth ed25519 or --auth both');
      }
      if (authRaw === 'both' && (outTokenFile || outKeyFile)) {
        if (!outTokenFile) {
          throw new Error(
            '--auth both with --out-key-file also requires --out-token-file <path> so the Bearer token stays off stdout',
          );
        }
        if (!pubkeyArg && !outKeyFile) {
          throw new Error(
            '--auth both with --out-token-file requires --pubkey <b64url> or --out-key-file <path> so private keys stay off stdout',
          );
        }
      }

      const issued = issueRelayV2Grant(store, {
        principal_id: principalId,
        label: readFlagValue(rest, '--label'),
        role: roleRaw as RelayV2Role,
        authMode: authRaw as 'bearer' | 'ed25519' | 'both' | undefined,
        ed25519_pubkey_b64url: pubkeyArg,
        x25519_pubkey_b64url: x25519PubkeyArg,
        require_route: routeRaw as RelayV2RequireRoute | undefined,
        allowed_tailnet_node_id: readFlagValue(rest, '--allowed-tailnet-node-id'),
        allowed_tailnet_tag: readFlagValue(rest, '--allowed-tailnet-tag'),
        bound_target_id: readFlagValue(rest, '--bind-target'),
        bound_session_id: readFlagValue(rest, '--bind-session'),
        max_isolation_level: isolationRaw as RelayV2IsolationLevel | undefined,
        worker_trust_tier: trustTierRaw as RelayV2WorkerTrustTier | undefined,
        scopes: parseCsvList(readFlagValue(rest, '--scopes')),
        allowed_targets: parseCsvList(readFlagValue(rest, '--allowed-targets')),
        allowed_harnesses: parseCsvList(readFlagValue(rest, '--allowed-harnesses')),
        max_concurrent_sessions: maxSessions,
        max_lanes: maxLanes,
        taint_flags: parseCsvList(readFlagValue(rest, '--taint')),
        ttl_seconds: ttlDays * 86_400,
        out_token_file: outTokenFile,
        out_key_file: outKeyFile,
      });

      // Keep secrets off stdout whenever written to private mode-0600 files.
      const { token: mintedTok, ed25519_private_key_pem: mintedKey } = issued;
      const jsonDoc: Record<string, unknown> = {
        grant: issued.grant,
        ...(issued.token_file ? { token_file: issued.token_file } : mintedTok ? { token: mintedTok } : {}),
        ...(issued.key_file
          ? { key_file: issued.key_file }
          : mintedKey
            ? { ed25519_private_key_pem: mintedKey }
            : {}),
      };

      const humanLines = [
        'Created Relay v2 grant:',
        `  grant_id:      ${issued.grant.grant_id}`,
        `  principal_id:  ${issued.grant.principal_id}`,
        `  role:          ${issued.grant.role}`,
        `  require_route: ${issued.grant.require_route}`,
        `  scopes:        ${issued.grant.scopes.join(', ')}`,
        `  expires_at:    ${issued.grant.expires_at}`,
      ];
      if (issued.token_file) {
        humanLines.push(`  token_file:    ${issued.token_file} (mode 0600)`);
      } else if (issued.token) {
        humanLines.push(`  token:         ${issued.token} (shown once — save securely)`);
      }
      if (issued.grant.ed25519_pubkey_b64url) {
        humanLines.push(`  ed25519_pub:   ${issued.grant.ed25519_pubkey_b64url}`);
      }
      if (issued.grant.x25519_pubkey_b64url) {
        humanLines.push(`  x25519_pub:    ${issued.grant.x25519_pubkey_b64url}`);
      }
      if (issued.key_file) {
        humanLines.push(`  key_file:      ${issued.key_file} (mode 0600)`);
      } else if (issued.ed25519_private_key_pem) {
        humanLines.push('  ed25519_key:   (shown once — save securely)');
        humanLines.push(issued.ed25519_private_key_pem.trimEnd());
      }
      await emitV2Output(jsonMode, jsonDoc, humanLines.join('\n'));
      return;
    }

    if (action === 'list') {
      const principalId = readFlagValue(rest, '--principal');
      const roleRaw = readFlagValue(rest, '--role');
      if (roleRaw && !RELAY_V2_VALID_ROLES.includes(roleRaw as RelayV2Role)) {
        throw new Error(`--role must be one of: ${RELAY_V2_VALID_ROLES.join(', ')}`);
      }
      const includeRevoked = hasFlag(rest, '--include-revoked');
      const grants = store.listGrants({
        principal_id: principalId,
        role: roleRaw as RelayV2Role | undefined,
        include_revoked: includeRevoked,
      }).map((g) => ({ ...g, state: credentialState(g) }));
      const lines =
        grants.length === 0
          ? 'No Relay v2 grants found.'
          : grants
              .map((g) => {
                return `${g.grant_id}  principal=${g.principal_id}  role=${g.role}  route=${g.require_route}  ${g.state}(${g.revoked_at ?? `exp ${g.expires_at}`})`;
              })
              .join('\n');
      await emitV2Output(jsonMode, { grants }, lines);
      return;
    }

    if (action === 'revoke') {
      const principalId = readFlagValue(rest, '--principal');
      const stopSessions = hasFlag(rest, '--stop-sessions');
      const valueFlags = new Set(['--db-path', '--grant-id', '--principal']);
      const grantId = readFlagValue(rest, '--grant-id') ?? readFirstPositional(rest, valueFlags);

      if (principalId && grantId) {
        throw new Error(
          'gbrain relay grant revoke accepts either <grant_id>/--grant-id OR --principal, not both',
        );
      }
      if (principalId && stopSessions) {
        throw new Error('--stop-sessions applies only when revoking a single grant; --principal always stops principal sessions');
      }

      if (principalId) {
        const res = store.revokePrincipalGrants(principalId);
        await emitV2Output(
          jsonMode,
          { principal_id: principalId, ...res },
          `Revoked ${res.revoked_grants} grant(s) for ${principalId} (stopped_sessions=${res.stopped_sessions}, offlined_targets=${res.offlined_targets})`,
        );
        if (res.revoked_grants === 0) setCliExitVerdict(1);
        return;
      }

      if (!grantId) {
        throw new Error('gbrain relay grant revoke requires <grant_id>, --grant-id <id>, or --principal <id>');
      }
      const res = store.revokeGrant(grantId, { stopSessions });
      await emitV2Output(
        jsonMode,
        { grant_id: grantId, ...res },
        res.revoked
          ? `Revoked Relay v2 grant ${grantId} (stopped_sessions=${res.stopped_sessions}, offlined_targets=${res.offlined_targets})`
          : `Relay v2 grant ${grantId} not found or already revoked`,
      );
      if (!res.revoked) setCliExitVerdict(1);
      return;
    }

    throw new Error('Usage: gbrain relay grant <create|list|revoke> [options]');
  } finally {
    store.close();
  }
}

export async function runRelayV2Canary(args: string[]): Promise<void> {
  const host = readFlagValue(args, '--host');
  const port = parseOptionalInt(readFlagValue(args, '--port'), '--port');
  if (port !== undefined && (port < 0 || port > 65535)) {
    throw new Error('--port must be between 0 and 65535');
  }
  const behindServe = hasFlag(args, '--behind-serve');
  const funnel = hasFlag(args, '--funnel');
  const releaseSha = readFlagValue(args, '--release-sha');
  const ttlHours = parseOptionalInt(readFlagValue(args, '--ttl-hours'), '--ttl-hours') ?? RELAY_V2_DEFAULT_CANARY_TTL_HOURS;
  if (ttlHours < 1 || ttlHours > 720) {
    throw new Error('--ttl-hours must be between 1 and 720');
  }
  const noRecord = hasFlag(args, '--no-record');
  if (releaseSha && !noRecord) {
    throw new Error(
      '--release-sha override is only allowed with --no-record (recorded canary receipts must certify the real release digest)',
    );
  }
  const jsonMode = hasFlag(args, '--json');
  const deploy = resolveRelayV2DeploymentConfig({ host, port, behindServe, funnel });
  const targetStore = noRecord ? undefined : openV2StoreFromArgs(args);

  try {
    const receipt = await executeRelayV2Canary({
      targetStore,
      host: deploy.host,
      port: deploy.port,
      behindServe: deploy.behindServe,
      funnel: deploy.funnel,
      releaseSha,
      ttlHours,
    });
    const human = [
      `Relay v2 canary ${receipt.passed ? 'PASSED' : 'FAILED'} (release_sha=${receipt.release_sha}, config_hash=${receipt.config_hash}, trust_mode=${receipt.trust_mode}, owner_reads=${receipt.owner_brain_reads}, cross_profile_leaks=${receipt.cross_profile_leaks}, sentinel_bytes=${receipt.sentinel_bytes_leaked})`,
      ...receipt.checks.map((c) => `  [${c.passed ? 'PASS' : 'FAIL'}] ${c.name}${c.detail ? ` — ${c.detail}` : ''}`),
    ].join('\n');
    await emitV2Output(jsonMode, receipt, human);
    if (!receipt.passed) setCliExitVerdict(1);
  } finally {
    targetStore?.close();
  }
}

// ── PR 2: Relay v2 Serve, Combined Prep, Session CLI & Live SSE Attach ──────

function readFlagValues(args: string[], flag: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag && args[i + 1] && !args[i + 1]!.startsWith('--')) {
      out.push(args[i + 1]!);
      i++;
    }
  }
  return out;
}

function waitForV2ShutdownSignal(onShutdown: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve) => {
    let stopping = false;
    let releaseOwner: (() => void) | null = null;
    const handler = (): void => {
      if (stopping) return;
      stopping = true;
      process.off('SIGINT', handler);
      process.off('SIGTERM', handler);
      releaseOwner?.();
      releaseOwner = null;
      void onShutdown().finally(resolve);
    };
    releaseOwner = registerSignalOwner('relay-v2-serve', () => handler(), ['SIGTERM', 'SIGHUP']);
    process.on('SIGINT', handler);
    process.on('SIGTERM', handler);
  });
}

function maybeSeedOperatorLoopbackToken(store: ReturnType<typeof openRelayV2Store>): string | null {
  const tokenPath = resolveDefaultRelayV2OperatorTokenPath();
  if (existsSync(tokenPath)) {
    const existingToken = readPrivateTokenFile(tokenPath);
    const existingGrant = store.getGrantByTokenHash(hashRelayV2Token(existingToken));
    if (
      existingGrant &&
      existingGrant.revoked_at === null &&
      Date.parse(existingGrant.expires_at) > Date.now() + 60_000
    ) {
      return tokenPath;
    }
    const st = lstatSync(tokenPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new RelayV2StoreSecurityError('Refusing symlink or non-file Relay v2 operator token path: ' + tokenPath);
    }
    unlinkSync(tokenPath);
  }
  const issued = issueRelayV2Grant(store, {
    principal_id: 'local-operator',
    label: 'auto-operator-loopback',
    role: 'admin',
    authMode: 'bearer',
    require_route: 'loopback',
    out_token_file: tokenPath,
  });
  return issued.token_file ?? tokenPath;
}

export interface PreparedCombinedV2Surface {
  store: ReturnType<typeof openRelayV2Store>;
  handler: RelayV2HttpHandler;
  pubsub: RelayV2PubSub;
  releaseSha: string;
  configHash: string;
  operatorTokenPath: string | null;
  advisoryNotice: string | null;
  close(): Promise<void>;
}

export async function prepareRelayV2ForCombinedServe(opts: {
  args: string[];
  host: string;
  port: number;
  tls?: { cert: string; key: string };
}): Promise<PreparedCombinedV2Surface> {
  const behindServe = hasFlag(opts.args, '--behind-serve');
  const funnel = hasFlag(opts.args, '--funnel');
  const requireCanary = hasFlag(opts.args, '--require-canary');
  const allowedHosts = readFlagValues(opts.args, '--allowed-host');
  const webhookAllowedCidrs = readFlagValues(opts.args, '--webhook-allow-cidr');
  const tailscaleSocketPath = readFlagValue(opts.args, '--tailnet-whois-socket');
  const expectedAudience = readFlagValue(opts.args, '--expected-audience');
  const requireE2ee = hasFlag(opts.args, '--require-e2ee');
  const mailboxRetentionHours = parseOptionalInt(readFlagValue(opts.args, '--mailbox-retention-hours'), '--mailbox-retention-hours');
  const maxMailboxRetentionHours = Math.floor(RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS / 3600);
  if (mailboxRetentionHours !== undefined && (mailboxRetentionHours < 1 || mailboxRetentionHours > maxMailboxRetentionHours)) {
    throw new Error(`--mailbox-retention-hours must be between 1 and ${maxMailboxRetentionHours}`);
  }
  const useMockDriver = hasFlag(opts.args, '--mock-driver');
  const withLocalWorker = hasFlag(opts.args, '--with-local-worker');
  const enableWorkerUds = withLocalWorker || hasFlag(opts.args, '--worker-uds');
  const seedOpToken = hasFlag(opts.args, '--seed-operator-token') || useMockDriver || withLocalWorker;
  const v2DbPath = readFlagValue(opts.args, '--v2-db-path') ?? resolveDefaultRelayV2DbPath();

  const store = openRelayV2Store({ dbPath: v2DbPath, sanitizeOpts: { env: process.env, extraNeedles: opts.tls ? [opts.tls.key] : [] } });
  const pubsub = new RelayV2PubSub();
  const driverBridges = new Map<string, RelayV2DriverExecutionBridge>();
  let advisoryNotice: string | null = null;
  let operatorTokenPath: string | null = null;
  let sweeper: RelayV2Sweeper | null = null;
  let webhookDispatcher: RelayV2WebhookDispatcher | null = null;
  let workerUds: WorkerUdsServerHandle | null = null;
  let localWorker: RelayV2WorkerDaemon | null = null;

  try {
    const deploy = resolveRelayV2DeploymentConfig({
      host: opts.host,
      port: opts.port,
      behindServe,
      funnel,
    });
    if (readFlagValue(opts.args, '--release-sha')) {
      throw new Error('--release-sha override is not permitted on relay serve; admission always certifies the running build digest');
    }
    const releaseSha = computeRelayV2ReleaseSha();
    assertRelayV2CanaryAdmission(store, {
      releaseSha,
      configHash: deploy.configHash,
      listenerRouteClass: deploy.listenerRouteClass,
      requireCanary,
      host: deploy.host,
      port: deploy.port,
      behindServe,
      funnel,
    });

    if (useMockDriver) {
      const bridge = await createLocalDriverBridge({
        store,
        driver: new MockDriver(),
        notifySession: (sid) => pubsub.notifySession(sid),
      });
      driverBridges.set(bridge.target_id, bridge);
      advisoryNotice = 'same_uid_advisory: approvals are advisory on local host';
    }
    if (seedOpToken && deploy.listenerRouteClass === 'loopback') {
      operatorTokenPath = maybeSeedOperatorLoopbackToken(store);
    }

    const handler = new RelayV2HttpHandler({
      store,
      hostname: deploy.host,
      port: deploy.port,
      tls: opts.tls,
      behindServe,
      funnel,
      allowedHosts,
      expectedAudience,
      requireE2ee,
      ...(mailboxRetentionHours !== undefined ? { mailboxRetentionSeconds: mailboxRetentionHours * 3600 } : {}),
      tailscaleSocketPath,
      pubsub,
      driverBridges,
    });

    webhookDispatcher = new RelayV2WebhookDispatcher({
      store,
      ...(webhookAllowedCidrs.length > 0 ? { netGuardPolicy: { allowedPrivateCidrs: webhookAllowedCidrs } } : {}),
    });
    webhookDispatcher.start();

    sweeper = new RelayV2Sweeper({
      store,
      pubsub: handler.pubsub,
      quarantine: handler.quarantine,
      ephemeralInjectedTokens: handler.ephemeralInjectedTokens,
    });
    sweeper.start();

    let udsWorkerServer: RelayV2WorkerServer | undefined;
    if (enableWorkerUds) {
      // Combined serve reserves --socket/--secret-path for Relay v1 upstream IPC; V2 uses dedicated --worker-socket/--worker-secret-path.
      const udsGrant = ensureLocalUdsWorkerSecretAndGrant(store, {
        secretPath: readFlagValue(opts.args, '--worker-secret-path'),
      });
      udsWorkerServer = new RelayV2WorkerServer({
        store,
        listenerRouteClass: 'loopback',
        expectedAudience: () => 'unix://gbrain-relay-v2',
        pubsub: handler.pubsub,
        quarantine: handler.quarantine,
        ephemeralInjectedTokens: handler.ephemeralInjectedTokens,
      });
      workerUds = startWorkerUdsServer({
        socketPath: readFlagValue(opts.args, '--worker-socket'),
        maxBodyBytes: RELAY_V2_WORKER_MAX_BODY_BYTES,
        idleTimeoutSeconds: 35,
        handle: (req, peerIp, peerPort, serverRef) => {
          const pathname = new URL(req.url).pathname;
          if (!pathname.startsWith(RELAY_V2_WORKER_PREFIX)) {
            return Promise.resolve(new Response(JSON.stringify({ error: 'not_found', code: 'not_found' }), { status: 404 }));
          }
          return udsWorkerServer!.handle(req, pathname, peerIp, peerPort, serverRef);
        },
      });
      if (withLocalWorker) {
        const codexSchemaHash = readFlagValue(opts.args, '--codex-schema-hash');
        localWorker = createLocalUdsWorkerDaemon({
          socketPath: workerUds.socketPath,
          secretPath: udsGrant.secretPath,
          targetId: udsGrant.targetId,
          experimentalAcpV2: hasFlag(opts.args, '--experimental-acp-v2') ? true : undefined,
          claudeBare: hasFlag(opts.args, '--claude-bare') ? true : undefined,
          enableCodexAppServer: hasFlag(opts.args, '--enable-codex-app-server') ? true : undefined,
          codexPinnedSchemaHashes: codexSchemaHash ? [codexSchemaHash] : undefined,
        });
        await localWorker.start();
        advisoryNotice = advisoryNotice ?? 'same_uid_advisory: local UDS worker attached';
      }
    }

    return {
      store,
      handler,
      pubsub,
      releaseSha,
      configHash: deploy.configHash,
      operatorTokenPath,
      advisoryNotice,
      close: async () => {
        if (localWorker) await localWorker.stop();
        if (webhookDispatcher) await webhookDispatcher.stop();
        sweeper?.stop();
        udsWorkerServer?.shutdown();
        if (workerUds) await workerUds.stop();
        for (const bridge of driverBridges.values()) await bridge.close();
        store.close();
      },
    };
  } catch (err) {
    if (localWorker) {
      try { await localWorker.stop(); } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    if (webhookDispatcher) {
      try { await webhookDispatcher.stop(); } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    sweeper?.stop();
    if (workerUds) {
      try { await workerUds.stop(); } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    for (const bridge of driverBridges.values()) {
      try {
        await bridge.close();
      } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    store.close();
    throw err;
  }
}

export async function runRelayV2Serve(args: string[]): Promise<void> {
  const host = readFlagValue(args, '--host') ?? RELAY_V2_DEFAULT_HOST;
  const port = parseOptionalInt(readFlagValue(args, '--port'), '--port') ?? RELAY_V2_DEFAULT_PORT;
  if (port < 0 || port > 65535) throw new Error('--port must be between 0 and 65535');
  const behindServe = hasFlag(args, '--behind-serve');
  const funnel = hasFlag(args, '--funnel');
  const requireCanary = hasFlag(args, '--require-canary');
  const allowedHosts = readFlagValues(args, '--allowed-host');
  const webhookAllowedCidrs = readFlagValues(args, '--webhook-allow-cidr');
  const tailscaleSocketPath = readFlagValue(args, '--tailnet-whois-socket');
  const expectedAudience = readFlagValue(args, '--expected-audience');
  const requireE2ee = hasFlag(args, '--require-e2ee');
  const mailboxRetentionHours = parseOptionalInt(readFlagValue(args, '--mailbox-retention-hours'), '--mailbox-retention-hours');
  const maxMailboxRetentionHours = Math.floor(RELAY_V2_MAILBOX_MAX_RETENTION_SECONDS / 3600);
  if (mailboxRetentionHours !== undefined && (mailboxRetentionHours < 1 || mailboxRetentionHours > maxMailboxRetentionHours)) {
    throw new Error(`--mailbox-retention-hours must be between 1 and ${maxMailboxRetentionHours}`);
  }
  const tlsCertPath = readFlagValue(args, '--tls-cert');
  const tlsKeyPath = readFlagValue(args, '--tls-key');
  const useMockDriver = hasFlag(args, '--mock-driver');
  const withLocalWorker = hasFlag(args, '--with-local-worker');
  const enableWorkerUds = withLocalWorker || hasFlag(args, '--worker-uds');
  const seedOpToken = hasFlag(args, '--seed-operator-token') || useMockDriver || withLocalWorker;
  const jsonMode = hasFlag(args, '--json');

  if ((tlsCertPath && !tlsKeyPath) || (!tlsCertPath && tlsKeyPath)) {
    throw new Error('Both --tls-cert and --tls-key must be provided together');
  }
  const tls =
    tlsCertPath && tlsKeyPath
      ? { cert: readFileSync(tlsCertPath, 'utf8'), key: readFileSync(tlsKeyPath, 'utf8') }
      : undefined;

  const dbPath = readFlagValue(args, '--v2-db-path') ?? readFlagValue(args, '--db-path') ?? resolveDefaultRelayV2DbPath();
  if (readFlagValue(args, '--release-sha')) {
    throw new Error('--release-sha override is not permitted on relay serve; admission always certifies the running build digest');
  }
  const store = openRelayV2Store({ dbPath, sanitizeOpts: { env: process.env, extraNeedles: tls ? [tls.key] : [] } });
  const pubsub = new RelayV2PubSub();
  const driverBridges = new Map<string, RelayV2DriverExecutionBridge>();
  let advisoryNotice: string | null = null;
  let operatorTokenPath: string | null = null;
  let server: RelayV2ServerHandle | null = null;
  let localWorker: RelayV2WorkerDaemon | null = null;

  try {
    if (useMockDriver) {
      const bridge = await createLocalDriverBridge({
        store,
        driver: new MockDriver(),
        notifySession: (sid) => pubsub.notifySession(sid),
      });
      driverBridges.set(bridge.target_id, bridge);
      advisoryNotice = 'same_uid_advisory: approvals are advisory on local host';
    }
    server = startRelayV2Server({
      store,
      hostname: host,
      port,
      tls,
      behindServe,
      funnel,
      requireCanary,
      allowedHosts,
      expectedAudience,
      requireE2ee,
      ...(mailboxRetentionHours !== undefined ? { mailboxRetentionSeconds: mailboxRetentionHours * 3600 } : {}),
      tailscaleSocketPath,
      ...(webhookAllowedCidrs.length > 0 ? { webhookOptions: { netGuardPolicy: { allowedPrivateCidrs: webhookAllowedCidrs } } } : {}),
      pubsub,
      driverBridges,
      enableWorkerUds,
      workerUdsSocketPath: readFlagValue(args, '--worker-socket') ?? readFlagValue(args, '--socket'),
      workerUdsSecretPath: readFlagValue(args, '--worker-secret-path') ?? readFlagValue(args, '--secret-path'),
    });
    if (withLocalWorker && server.workerUds && server.workerUdsGrant) {
      const codexSchemaHash = readFlagValue(args, '--codex-schema-hash');
      localWorker = createLocalUdsWorkerDaemon({
        socketPath: server.workerUds.socketPath,
        secretPath: server.workerUdsGrant.secretPath,
        targetId: server.workerUdsGrant.targetId,
        experimentalAcpV2: hasFlag(args, '--experimental-acp-v2') ? true : undefined,
        claudeBare: hasFlag(args, '--claude-bare') ? true : undefined,
        enableCodexAppServer: hasFlag(args, '--enable-codex-app-server') ? true : undefined,
        codexPinnedSchemaHashes: codexSchemaHash ? [codexSchemaHash] : undefined,
      });
      await localWorker.start();
      advisoryNotice = advisoryNotice ?? 'same_uid_advisory: local UDS worker attached';
    }
    if (seedOpToken && server.listenerRouteClass === 'loopback') {
      operatorTokenPath = maybeSeedOperatorLoopbackToken(store);
    }

    const info = {
      status: 'listening',
      surface: 'v2',
      mcp_endpoint: server.mcpUrl,
      events_endpoint: server.eventsUrlTemplate,
      worker_endpoint: server.workerBaseUrl,
      mailbox_endpoint: server.mailboxBaseUrl,
      host: server.hostname,
      port: server.port,
      listener_route_class: server.listenerRouteClass,
      release_sha: server.releaseSha,
      config_hash: server.configHash,
      ...(server.workerUds ? { worker_uds_socket: server.workerUds.socketPath } : {}),
      ...(localWorker ? { local_worker_target_id: localWorker.targetId } : {}),
      ...(operatorTokenPath ? { operator_token_file: operatorTokenPath } : {}),
      ...(advisoryNotice ? { notice: advisoryNotice } : {}),
    };
    const human =
      'gbrain relay v2 listening on ' +
      server.mcpUrl +
      (advisoryNotice ? ' [' + advisoryNotice + ']' : '');
    await emitV2Output(jsonMode, info, human);

    await waitForV2ShutdownSignal(async () => {
      if (localWorker) await localWorker.stop();
      await server?.stop();
      for (const bridge of driverBridges.values()) await bridge.close();
      store.close();
    });
  } catch (err) {
    if (localWorker) {
      try {
        await localWorker.stop();
      } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    if (server) {
      try {
        await server.stop();
      } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    for (const bridge of driverBridges.values()) {
      try {
        await bridge.close();
      } catch { // silent-read-ok: cleanup before rethrow
      }
    }
    store.close();
    throw err;
  }
}

async function printSessionHelp(): Promise<void> {
  await writeStdoutFinal([
    'Usage: gbrain relay session <subcommand> [options]',
    '',
    'Control live coding harness sessions on a GBrain Agent Relay v2 Core host.',
    '',
    'Subcommands:',
    '  capabilities               Inspect caller scopes and online execution targets',
    '  start                      Start a new session (--harness <id> --prompt <text> [--target <id>] [--repo-handle <h>])',
    '  list                       List authorized sessions ([--status S] [--target T] [--harness H] [--limit 1..50])',
    '  status <session_id>        Read status, pending approvals, plan, and active handoff',
    '  tail <session_id>          Read cursor-resumable events ([--after-seq N] [--view events|compact] [--wait-ms N])',
    '  steer <session_id>         Send steering text (--text <msg> [--mode auto|steer_now|queue|interrupt_and_steer])',
    '  approve <session_id>       Resolve pending approval (--approval-id <id> --decision approve|deny --expected-sha256 <hex>)',
    '  stop <session_id>          Stop session or interrupt turn ([--mode stop_session|interrupt_turn] [--tree])',
    '  handoff <session_id>       Initiate cross-target handoff (--to <target_id> --expected-epoch <n> [--strategy S])',
    '  artifact <session_id>      Read a verified artifact part (--artifact-ref <ref> [--part N])',
    '',
    'Common flags:',
    '  --core <url>               Relay v2 Core base URL (default: GBRAIN_RELAY_V2_CORE_URL or http://127.0.0.1:8720)',
    '  --token-file <path>        Mode-0600 bearer token file (default: GBRAIN_RELAY_V2_TOKEN_FILE or loopback operator token)',
    '  --idempotency-key <key>    Explicit idempotency key (auto-minted when omitted)',
    '  --json                     Emit machine-readable JSON',
  ].join('\n') + '\n');
}

function buildSessionToolRequest(action: string, rest: string[]): { toolName: RelayV2ToolName; args: Record<string, unknown> } {
  const commonValueFlags = new Set([
    '--core', '--token-file', '--session-id', '--harness', '--prompt', '--target', '--driver',
    '--title', '--lane', '--repo-handle', '--branch', '--rel-subdir', '--approval-policy',
    '--mcp-passthrough-profile', '--idempotency-key', '--wait-ms', '--status', '--cursor',
    '--limit', '--after-seq', '--from', '--kinds', '--view', '--text', '--mode', '--expected-epoch',
    '--ttl-seconds', '--approval-id', '--decision', '--expected-sha256', '--note', '--reason',
    '--to', '--destination-harness', '--destination-driver', '--strategy', '--artifact-ref', '--part',
  ]);
  const sessionIdArg = () => {
    const sid = readFlagValue(rest, '--session-id') ?? readFirstPositional(rest, commonValueFlags);
    if (!sid) throw new Error('gbrain relay session ' + action + ' requires <session_id> or --session-id <id>');
    return sid;
  };
  const idem = () => readFlagValue(rest, '--idempotency-key') ?? mintRandomIdempotencyKey();

  switch (action) {
    case 'capabilities':
      return { toolName: 'session_capabilities', args: {} };
    case 'start': {
      const harness = readFlagValue(rest, '--harness');
      const prompt = readFlagValue(rest, '--prompt');
      if (!harness || !prompt) throw new Error('gbrain relay session start requires --harness <id> and --prompt <text>');
      const repoHandle = readFlagValue(rest, '--repo-handle');
      const branch = readFlagValue(rest, '--branch');
      const relSubdir = readFlagValue(rest, '--rel-subdir');
      const waitMs = parseOptionalInt(readFlagValue(rest, '--wait-ms'), '--wait-ms');
      return {
        toolName: 'session_start',
        args: {
          harness,
          prompt,
          ...(readFlagValue(rest, '--target') ? { target_id: readFlagValue(rest, '--target') } : {}),
          ...(readFlagValue(rest, '--driver') ? { driver_id: readFlagValue(rest, '--driver') } : {}),
          ...(readFlagValue(rest, '--title') ? { title: readFlagValue(rest, '--title') } : {}),
          ...(readFlagValue(rest, '--lane') ? { lane: readFlagValue(rest, '--lane') } : {}),
          ...(repoHandle || branch || relSubdir ? { workspace: { ...(repoHandle ? { repo_handle: repoHandle } : {}), ...(branch ? { branch } : {}), ...(relSubdir ? { rel_subdir: relSubdir } : {}) } } : {}),
          ...(readFlagValue(rest, '--approval-policy') ? { approval_policy: readFlagValue(rest, '--approval-policy') } : {}),
          ...(hasFlag(rest, '--require-enforced-approvals') ? { require_enforced_approvals: true } : {}),
          ...(readFlagValue(rest, '--mcp-passthrough-profile') ? { mcp_passthrough_profile: readFlagValue(rest, '--mcp-passthrough-profile') } : {}),
          ...(waitMs !== undefined ? { wait_ms: Math.min(waitMs, RELAY_V2_CLI_WAIT_CAP_MS) } : {}),
          idempotency_key: idem(),
        },
      };
    }
    case 'list': {
      const limit = parseOptionalInt(readFlagValue(rest, '--limit'), '--limit');
      return {
        toolName: 'session_list',
        args: {
          ...(readFlagValue(rest, '--status') ? { status: readFlagValue(rest, '--status') } : {}),
          ...(readFlagValue(rest, '--target') ? { target_id: readFlagValue(rest, '--target') } : {}),
          ...(readFlagValue(rest, '--harness') ? { harness: readFlagValue(rest, '--harness') } : {}),
          ...(readFlagValue(rest, '--lane') ? { lane: readFlagValue(rest, '--lane') } : {}),
          ...(readFlagValue(rest, '--cursor') ? { cursor: readFlagValue(rest, '--cursor') } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      };
    }
    case 'status':
      return { toolName: 'session_status', args: { session_id: sessionIdArg() } };
    case 'tail': {
      const afterSeq = parseOptionalInt(readFlagValue(rest, '--after-seq'), '--after-seq');
      const limit = parseOptionalInt(readFlagValue(rest, '--limit'), '--limit');
      const waitMs = parseOptionalInt(readFlagValue(rest, '--wait-ms'), '--wait-ms');
      const kinds = parseCsvList(readFlagValue(rest, '--kinds'));
      return {
        toolName: 'session_tail',
        args: {
          session_id: sessionIdArg(),
          ...(afterSeq !== undefined ? { after_seq: afterSeq } : {}),
          ...(readFlagValue(rest, '--from') ? { from: readFlagValue(rest, '--from') } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(waitMs !== undefined ? { wait_ms: Math.min(waitMs, RELAY_V2_CLI_WAIT_CAP_MS) } : {}),
          ...(kinds ? { kinds } : {}),
          ...(readFlagValue(rest, '--view') ? { view: readFlagValue(rest, '--view') } : {}),
        },
      };
    }
    case 'steer': {
      const text = readFlagValue(rest, '--text');
      if (!text) throw new Error('gbrain relay session steer requires --text <message>');
      const expectedEpoch = parseOptionalInt(readFlagValue(rest, '--expected-epoch'), '--expected-epoch');
      const ttlSeconds = parseOptionalInt(readFlagValue(rest, '--ttl-seconds'), '--ttl-seconds');
      return {
        toolName: 'session_steer',
        args: {
          session_id: sessionIdArg(),
          text,
          ...(readFlagValue(rest, '--mode') ? { mode: readFlagValue(rest, '--mode') } : {}),
          ...(expectedEpoch !== undefined ? { expected_epoch: expectedEpoch } : {}),
          ...(hasFlag(rest, '--force-resume-from-reconcile') ? { force_resume_from_reconcile: true } : {}),
          ...(ttlSeconds !== undefined ? { ttl_seconds: ttlSeconds } : {}),
          idempotency_key: idem(),
        },
      };
    }
    case 'approve': {
      const approvalId = readFlagValue(rest, '--approval-id');
      const decision = readFlagValue(rest, '--decision');
      const expectedSha = readFlagValue(rest, '--expected-sha256');
      if (!approvalId || !decision || !expectedSha) {
        throw new Error('gbrain relay session approve requires --approval-id, --decision <approve|deny>, and --expected-sha256 <hex>');
      }
      return {
        toolName: 'session_approve',
        args: {
          session_id: sessionIdArg(),
          approval_id: approvalId,
          decision,
          expected_canonical_sha256: expectedSha,
          ...(readFlagValue(rest, '--note') ? { note: readFlagValue(rest, '--note') } : {}),
          idempotency_key: idem(),
        },
      };
    }
    case 'stop': {
      const expectedEpoch = parseOptionalInt(readFlagValue(rest, '--expected-epoch'), '--expected-epoch');
      const stopMode = readFlagValue(rest, '--mode');
      if (stopMode !== undefined && stopMode !== 'stop_session' && stopMode !== 'interrupt_turn') {
        throw new Error('gbrain relay session stop --mode must be stop_session or interrupt_turn');
      }
      return {
        toolName: 'session_stop',
        args: {
          session_id: sessionIdArg(),
          ...(stopMode ? { mode: stopMode } : {}),
          ...(hasFlag(rest, '--tree') ? { tree: true } : {}),
          ...(readFlagValue(rest, '--reason') ? { reason: readFlagValue(rest, '--reason') } : {}),
          ...(expectedEpoch !== undefined ? { expected_epoch: expectedEpoch } : {}),
          idempotency_key: idem(),
        },
      };
    }
    case 'handoff': {
      const toTarget = readFlagValue(rest, '--to') ?? readFlagValue(rest, '--target');
      const expectedEpoch = parseOptionalInt(readFlagValue(rest, '--expected-epoch'), '--expected-epoch');
      if (!toTarget || expectedEpoch === undefined) {
        throw new Error('gbrain relay session handoff requires --to <target_id> and --expected-epoch <n>');
      }
      return {
        toolName: 'session_handoff',
        args: {
          session_id: sessionIdArg(),
          destination_target_id: toTarget,
          expected_epoch: expectedEpoch,
          ...(readFlagValue(rest, '--destination-harness') ? { destination_harness: readFlagValue(rest, '--destination-harness') } : {}),
          ...(readFlagValue(rest, '--destination-driver') ? { destination_driver: readFlagValue(rest, '--destination-driver') } : {}),
          ...(readFlagValue(rest, '--strategy') ? { strategy: readFlagValue(rest, '--strategy') } : {}),
          ...(hasFlag(rest, '--force-interrupt') ? { force_interrupt: true } : {}),
          ...(hasFlag(rest, '--allow-unverified-fork') ? { allow_unverified_fork: true } : {}),
          ...(hasFlag(rest, '--allow-sensitive-config-files') ? { allow_sensitive_config_files: true } : {}),
          idempotency_key: idem(),
        },
      };
    }
    case 'artifact': {
      const artifactRef = readFlagValue(rest, '--artifact-ref');
      if (!artifactRef) throw new Error('gbrain relay session artifact requires --artifact-ref <ref>');
      const part = parseOptionalInt(readFlagValue(rest, '--part'), '--part');
      return {
        toolName: 'session_artifact',
        args: { session_id: sessionIdArg(), artifact_ref: artifactRef, ...(part !== undefined ? { part } : {}) },
      };
    }
    default:
      throw new Error('Unknown relay session subcommand: ' + action + '. Run gbrain relay session --help.');
  }
}

export async function runRelayV2Session(args: string[]): Promise<void> {
  const action = args[0];
  if (!action || action === '--help' || action === '-h' || action === 'help') {
    await printSessionHelp();
    return;
  }
  const rest = args.slice(1);
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printSessionHelp();
    return;
  }
  const jsonMode = hasFlag(rest, '--json');
  const { toolName, args: toolArgs } = buildSessionToolRequest(action, rest);
  const cfg = resolveRelayV2ClientConfig({
    coreUrl: readFlagValue(rest, '--core'),
    tokenFile: readFlagValue(rest, '--token-file'),
  });
  const res = await callRelayV2McpTool(cfg, toolName, toolArgs);
  const payload = res.structuredContent ?? res.raw;
  await emitV2Output(jsonMode, payload, JSON.stringify(payload, null, 2));
  if (!res.ok) setCliExitVerdict(1);
}

export async function runRelayV2Attach(args: string[]): Promise<void> {
  if (args.length === 0 || hasFlag(args, '--help') || hasFlag(args, '-h')) {
    await writeStdoutFinal(
      'Usage: gbrain relay attach <session_id> [--after-seq N] [--view events|compact] [--from latest|min_retained] [--kinds csv] [--core URL] [--token-file PATH] [--until-terminal] [--json]\n',
    );
    return;
  }
  const valueFlags = new Set(['--session-id', '--after-seq', '--view', '--from', '--kinds', '--core', '--token-file']);
  const sessionId = readFlagValue(args, '--session-id') ?? readFirstPositional(args, valueFlags);
  if (!sessionId) throw new Error('gbrain relay attach requires <session_id>');
  const jsonMode = hasFlag(args, '--json');
  const untilTerminal = hasFlag(args, '--until-terminal') || hasFlag(args, '--once');
  const afterSeq = parseOptionalInt(readFlagValue(args, '--after-seq'), '--after-seq') ?? 0;
  const view = readFlagValue(args, '--view') === 'compact' ? 'compact' : 'events';
  const from = readFlagValue(args, '--from') === 'min_retained' ? 'min_retained' : 'latest';
  const kinds = parseCsvList(readFlagValue(args, '--kinds'));
  const cfg = resolveRelayV2ClientConfig({
    coreUrl: readFlagValue(args, '--core'),
    tokenFile: readFlagValue(args, '--token-file'),
  });

  const ac = new AbortController();
  const onSig = () => ac.abort();
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  try {
    await streamRelayV2SessionEvents(cfg, sessionId, {
      afterSeq,
      view,
      from,
      kinds,
      signal: ac.signal,
      onEvent: async (ev) => {
        const line = jsonMode
          ? JSON.stringify({ id: ev.id, event: ev.event, data: ev.data }) + '\n'
          : '[' + (ev.id ?? '-') + '] ' + (ev.event ?? 'message') + ' ' + ev.data + '\n';
        if (!process.stdout.write(line)) {
          await new Promise<void>((resolve) => {
            const onDone = () => {
              process.stdout.off('drain', onDone);
              process.stdout.off('close', onDone);
              process.stdout.off('error', onDone);
              ac.signal.removeEventListener('abort', onDone);
              resolve();
            };
            process.stdout.once('drain', onDone);
            process.stdout.once('close', onDone);
            process.stdout.once('error', onDone);
            ac.signal.addEventListener('abort', onDone, { once: true });
          });
        }
        if (ev.event === 'revoked') return false;
        if (untilTerminal && (ev.event === 'session.state' || ev.event === 'snapshot')) {
          try {
            const parsed = JSON.parse(ev.data) as {
              payload?: { status?: unknown };
              status?: unknown;
              effective_status?: unknown;
              snapshot?: { status?: unknown; effective_status?: unknown };
            };
            const candidates = [
              parsed.payload?.status,
              parsed.status,
              parsed.effective_status,
              parsed.snapshot?.status,
              parsed.snapshot?.effective_status,
            ];
            if (candidates.some((s) => s === 'completed' || s === 'failed' || s === 'cancelled')) {
              return false;
            }
          } catch { // silent-read-ok: fall back to string check only for session.state
            if (ev.event === 'session.state' && (ev.data.includes('"completed"') || ev.data.includes('"failed"') || ev.data.includes('"cancelled"'))) {
              return false;
            }
          }
        }
      },
    });
  } catch (err) {
    if (!ac.signal.aborted) throw err;
  } finally {
    process.off('SIGINT', onSig);
    process.off('SIGTERM', onSig);
  }
}

