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
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import {
  resolveRelayV2DeploymentConfig,
  runRelayV2Canary as executeRelayV2Canary,
} from '../relay-session/canary-v2.ts';
import {
  issueRelayV2Grant,
  RELAY_V2_VALID_ISOLATION_LEVELS,
  RELAY_V2_VALID_REQUIRE_ROUTES,
  RELAY_V2_VALID_ROLES,
  RELAY_V2_VALID_TRUST_TIERS,
} from '../relay-session/grants.ts';
import { RelayV2StoreSecurityError, resolveDefaultRelayV2DbPath } from '../relay-session/paths.ts';
import { openRelayV2Store } from '../relay-session/store.ts';
import { withRelayDbInitLock } from '../relay-session/store-open.ts';
import {
  RELAY_V2_DEFAULT_CANARY_TTL_HOURS,
  RELAY_V2_DEFAULT_GRANT_TTL_DAYS,
  type RelayV2IsolationLevel,
  type RelayV2RequireRoute,
  type RelayV2Role,
  type RelayV2WorkerTrustTier,
} from '../relay-session/types.ts';

function readFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag) {
      const next = args[i + 1];
      if (next === undefined || next.trim().length === 0 || next.startsWith('--')) {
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
           --role <controller|observer|worker|admin>  Grant role (required)
           --label <text>                  Human label
           --auth <bearer|ed25519|both>    Credential type (default: bearer)
           --pubkey <b64url>               Caller-supplied 32-byte Ed25519 public key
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
          'gbrain relay grant create requires --principal <id> and --role <controller|observer|worker|admin>',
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
      });
      const lines =
        grants.length === 0
          ? 'No Relay v2 grants found.'
          : grants
              .map((g) => {
                const state = g.revoked_at ? `revoked(${g.revoked_at})` : `active(exp ${g.expires_at})`;
                return `${g.grant_id}  principal=${g.principal_id}  role=${g.role}  route=${g.require_route}  ${state}`;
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
