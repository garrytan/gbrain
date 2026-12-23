/**
 * Standalone CLI command group: `gbrain relay <subcommand>`.
 *
 * Strictly pre-connect and engine-free: NEVER connects to `BrainEngine` or
 * opens the owner brain database. Operates exclusively on the isolated
 * mode-0600 `RelayStore` (`~/.gbrain/relay/relay.sqlite` or
 * `GBRAIN_RELAY_POSTGRES_URL`) and the mode-0600 Unix-domain upstream socket.
 */
import { readFileSync } from 'node:fs';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { join } from 'node:path';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import {
  computeRelayReleaseSha,
  resolveRelayDeploymentConfig,
  runRelayIsolationCanary,
} from '../relay/canary.ts';
import {
  parseStrictPushDecisionEntry,
  readGHomeResolvedFile,
  reconcileSingleSyncEntry,
  type ReconcilerBackend,
} from '../relay/harness/ghome-reconciler.ts';
import type { GHomeResolvedEntry } from '../relay/harness/types.ts';
import {
  createHarnessAdapter,
  createIpcBackedTransport,
  createStoreBackedTransport,
  loadRelayPolicyFile,
  RelayListener,
  SUPPORTED_RELAY_HARNESSES,
} from '../relay/listener.ts';
import { RelayMcpHandler, resolveRelayBindHost, startRelayMcpServer } from '../relay/mcp-server.ts';
import { relaySanitize } from '../relay/sanitize.ts';
import { isRfc3339DateTime, validateIntentPayload } from '../relay/schema.ts';
import { openRelayStore, resolveDefaultRelayDbPath, resolveDefaultRelayDir } from '../relay/store.ts';
import { RELAY_ENDPOINT_PATH, RELAY_MAX_BODY_BYTES, type HomeworkSyncEnvelope, type RelayRole, type VideoPermissionDecidedBy, type VideoPermissionDecision } from '../relay/types.ts';
import { createUpstreamIpcClient, startUpstreamIpcServer } from '../relay/upstream-ipc.ts';
import { ensureCatalogSigningKey, refreshSignedCatalog } from '../relay/youtube-catalog.ts';
import { startCombinedRelayServer } from '../relay-session/combined-server.ts';
import {
  prepareRelayV2ForCombinedServe,
  runRelayV2Attach,
  runRelayV2Canary,
  runRelayV2Grant,
  runRelayV2Serve,
  runRelayV2Session,
  withRelayV1InitGuard,
} from './relay-v2.ts';
import { runRelayV2Mailbox } from './relay-v2-mailbox.ts';
import { runRelayV2Webhook } from './relay-v2-webhook.ts';
import { runRelayV2HookBridge, runRelayV2Worker } from './relay-v2-worker.ts';

function readFlagValue(args: string[], flag: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') break;
    if (cur === flag) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`${flag} requires a value`);
      }
      return next;
    }
  }
  return undefined;
}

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

function hasFlag(args: string[], flag: string): boolean {
  for (const cur of args) {
    if (cur === '--') break;
    if (cur === flag) return true;
  }
  return false;
}

function isJsonMode(args: string[]): boolean {
  return hasFlag(args, '--json');
}

function readFirstPositional(args: string[], valueFlags: ReadonlySet<string>): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') {
      return args[i + 1];
    }
    if (cur.startsWith('-')) {
      if (valueFlags.has(cur) && i + 1 < args.length) {
        i++;
      }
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

function openStoreFromArgs(args: string[]) {
  const dbPath = readFlagValue(args, '--db-path') ?? process.env.GBRAIN_RELAY_DB_PATH ?? resolveDefaultRelayDbPath();
  const postgresUrl = process.env.GBRAIN_RELAY_POSTGRES_URL;
  const brainDatabaseUrl = process.env.GBRAIN_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!postgresUrl) {
    return withRelayV1InitGuard(dbPath, () => openRelayStore({ dbPath, postgresUrl, brainDatabaseUrl }));
  }
  return openRelayStore({ dbPath, postgresUrl, brainDatabaseUrl });
}

function defaultSocketPaths(args: string[]): { socketPath: string; secretPath: string } {
  const relayDir = resolveDefaultRelayDir();
  const socketPath = readFlagValue(args, '--socket') ?? process.env.GBRAIN_RELAY_SOCKET_PATH ?? join(relayDir, 'upstream.sock');
  const secretPath = readFlagValue(args, '--secret-path') ?? join(relayDir, 'upstream.secret');
  return { socketPath, secretPath };
}

async function emitOutput(json: boolean, doc: unknown, human: string): Promise<void> {
  await writeStdoutFinal(json ? `${JSON.stringify(doc, null, 2)}\n` : `${human}\n`);
}

async function printRelayHelp(): Promise<void> {
  await writeStdoutFinal(`Usage: gbrain relay <subcommand> [options]

Standalone, engine-free MCP relay surface (POST /relay/mcp, surface: "relay").
Never touches the owner BrainEngine, /mcp, or /oauth/*.

Subcommands:
  serve              Start the isolated POST /relay/mcp listener + Unix-socket upstream IPC
  listen             Run outbound harness listener + GHome resolved.json reconciler
  token mint         Mint a per-(device, child) bearer token (stored hashed at rest)
  token list         List minted relay tokens (metadata only)
  token revoke <id>  Revoke a relay token immediately
  grant <cmd>        Manage Agent Relay v2 cryptographic grants (create|list|revoke)
  session <cmd>      Control Agent Relay v2 sessions (capabilities|start|list|status|tail|steer|approve|stop|handoff|artifact)
  attach <id>        Attach to a live Agent Relay v2 SSE session event stream
  worker <cmd>       Manage/run Agent Relay v2 ACP worker daemon (start|probe|repo)
  webhook <cmd>      Manage Agent Relay v2 Standard Webhooks (create|list|pause|resume|delete|deliveries|replay)
  mailbox <cmd>      Manage Agent Relay v2 peer mailbox routes, X25519 keys, and purge (route|keygen|purge)
  canary [--v2]      Run the release-SHA isolation canary (v1 or --v2 full-closure)
  catalog-refresh    Build & Ed25519-sign a per-age-band YouTube UULF watch catalog
  sync-decision      Ingest one GHome decisionSyncCommand / bobochangDecisionSyncCommand payload
  homework-push      Push a sanitized per-child Schoology/parent homework snapshot into relay.sqlite
  digest-list        List stored detailed activity digests for a child profile
  status             Show relay upstream status, active tokens, and canary certification

Key flags:
  serve:           [--host <ip>] [--port <n>] --db-path <file> --socket <sock> --secret-path <file>
                   --allow-public-bind --allowed-host <host> --harness <id> --release-sha <sha>
                   --tls-cert <file> --tls-key <file> --json
  listen:          --harness <openclaw> --ghome-dir <dir> --resolved-path <file> --triage-inbox-dir <dir>
                   --openclaw-bin <bin> --policy-file <file> --socket <sock> --secret-path <file> --db-path <file>
                   --poll-ms <n> --reconcile-ms <n> --once --direct --json
  token mint:      --device <id> --child <id> [--role kid_agent|parent_device] [--ttl-days <n>] --db-path <file> --json
  token list:      [--child <id>] [--include-revoked] --db-path <file> --json
  token revoke:    <token_id> | --token-id <id> --db-path <file> --json
  canary:          [--harness openclaw] [--host <ip>] [--port <n>] [--allow-public-bind]
                   [--release-sha <sha>] [--db-path <file>] [--no-record] --json
  catalog-refresh: --child <id> --age-band <band> --channels <UC...,UC...> [--blocked-channels <csv>]
                   [--blocked-keywords <csv>] [--daily-limit <min>] [--key-path <file>] [--out <file>]
                   [--version <ver>] [--ttl-hours <n>] [--require-mfk] [--min-duration <sec>] [--no-store] --json
  sync-decision:   [--file <json>] [--queue-id <id>] [--op-id <id>] [--action <act>] [--decision <yes|no|delegated>]
                   [--bobochang-decision <approved_by_dad|declined_by_dad|...>] [--reply-message <text>] [--video-id <id>]
  homework-push:   --file <json> [--direct] [--db-path <file>] [--socket <sock>] [--secret-path <file>] [--json]
  digest-list:     --child <id> [--since <iso>] [--until <iso>] [--limit <1..100>] [--db-path <file>] [--json]
                   [--resolved-at <iso>] [--undoable-until <iso>] [--parent-note <text>]
                   [--resolved-path <file>] [--policy-file <file>] [--direct] --json
  status:          [--harness openclaw] [--host <ip>] [--port <n>] [--allow-public-bind]
                   [--release-sha <sha>] [--db-path <file>] [--resolved-path <file>] --json\n`);
}

/** `ordered`: SIGTERM and SIGHUP wait for `onShutdown` instead of the generic exit, which would leave a running hand-off unrecorded. */
function waitForShutdownSignal(onShutdown: () => Promise<void>, opts: { ordered?: boolean } = {}): Promise<void> {
  return new Promise<void>((resolve) => {
    let stopping = false;
    const releaseOwner = opts.ordered ? registerSignalOwner('relay listen', () => handler(), ['SIGTERM', 'SIGHUP']) : null;
    const handler = (): void => {
      if (stopping) return;
      stopping = true;
      releaseOwner?.();
      process.off('SIGINT', handler);
      process.off('SIGTERM', handler);
      void onShutdown().finally(resolve);
    };
    process.on('SIGINT', handler);
    process.on('SIGTERM', handler);
  });
}

function deploymentFromArgs(args: string[]) {
  return resolveRelayDeploymentConfig({
    harnessId: readFlagValue(args, '--harness'),
    host: readFlagValue(args, '--host'),
    port: parseOptionalInt(readFlagValue(args, '--port'), '--port'),
    allowPublicBind: hasFlag(args, '--allow-public-bind'),
  });
}

async function runServe(args: string[]): Promise<void> {
  const surfaceRaw = readFlagValue(args, '--surface');
  const hasV2Flag = hasFlag(args, '--v2');
  if (surfaceRaw !== undefined && surfaceRaw !== 'v1' && surfaceRaw !== 'v2' && surfaceRaw !== 'both') {
    throw new Error('--surface must be one of: v1, v2, both');
  }
  if (hasV2Flag && surfaceRaw === 'v1') {
    throw new Error('--v2 cannot be combined with --surface v1');
  }
  const effectiveSurface = surfaceRaw ?? (hasV2Flag ? 'v2' : 'v1');
  if (effectiveSurface === 'v2') {
    await runRelayV2Serve(args);
    return;
  }
  if (effectiveSurface === 'both') {
    if (hasFlag(args, '--behind-serve') || hasFlag(args, '--funnel')) {
      throw new Error(
        'gbrain relay serve --surface both cannot be combined with --behind-serve or --funnel (Relay v1 does not permit proxied internet exposure; run --surface v2 separately for proxied listeners)',
      );
    }
    const explicitHost = readFlagValue(args, '--host');
    if (!explicitHost) {
      throw new Error(
        'gbrain relay serve --surface both requires an explicit --host <ip> (v1 defaults to LAN while v2 defaults to loopback)',
      );
    }
    const deploy = deploymentFromArgs(args);
    const allowedHosts = readFlagValues(args, '--allowed-host');
    const tlsCertPath = readFlagValue(args, '--tls-cert');
    const tlsKeyPath = readFlagValue(args, '--tls-key');
    const jsonMode = isJsonMode(args);
    if ((tlsCertPath && !tlsKeyPath) || (!tlsCertPath && tlsKeyPath)) {
      throw new Error('Both --tls-cert and --tls-key must be provided together');
    }
    const tls =
      tlsCertPath && tlsKeyPath
        ? { cert: readFileSync(tlsCertPath, 'utf8'), key: readFileSync(tlsKeyPath, 'utf8') }
        : undefined;
    const hostname = resolveRelayBindHost(explicitHost, deploy.allowPublicBind);
    const store = openStoreFromArgs(args);
    const { socketPath, secretPath } = defaultSocketPaths(args);
    const v1ReleaseSha = computeRelayReleaseSha(readFlagValue(args, '--release-sha'));
    const v1ConfigHash = deploy.configHash;
    let ipcServer: Awaited<ReturnType<typeof startUpstreamIpcServer>> | null = null;
    let v2Surface: Awaited<ReturnType<typeof prepareRelayV2ForCombinedServe>> | null = null;
    let combined: ReturnType<typeof startCombinedRelayServer> | null = null;
    try {
      v2Surface = await prepareRelayV2ForCombinedServe({ args, host: hostname, port: deploy.port, tls });
      ipcServer = await startUpstreamIpcServer({ store, socketPath, secretPath });
      const v1Handler = new RelayMcpHandler(
        {
          store,
          hostname,
          port: deploy.port,
          allowPublicBind: deploy.allowPublicBind,
          allowedHosts,
          canary: { release_sha: v1ReleaseSha, config_hash: v1ConfigHash },
          youtubeApiKey: process.env.GBRAIN_RELAY_YOUTUBE_API_KEY,
          tls,
        },
        hostname,
      );
      combined = startCombinedRelayServer({
        hostname,
        port: deploy.port,
        tls,
        v1: {
          handle: (req, peer) => v1Handler.handle(req, peer),
          setPort: (p) => {
            v1Handler.port = p;
          },
          shutdown: () => v1Handler.shutdown(),
          maxBodyBytes: RELAY_MAX_BODY_BYTES,
          endpointPath: RELAY_ENDPOINT_PATH,
        },
        v2: v2Surface.handler,
      });
      const info = {
        status: 'listening',
        surface: 'both',
        v1_endpoint: combined.v1Url,
        v2_mcp_endpoint: combined.v2McpUrl,
        v2_events_endpoint: combined.v2EventsUrlTemplate,
        host: combined.hostname,
        port: combined.port,
        upstream_socket: ipcServer.socketPath,
        v1_release_sha: v1ReleaseSha,
        v1_config_hash: v1ConfigHash,
        v2_release_sha: v2Surface.releaseSha,
        v2_config_hash: v2Surface.configHash,
        ...(v2Surface.operatorTokenPath ? { operator_token_file: v2Surface.operatorTokenPath } : {}),
        ...(v2Surface.advisoryNotice ? { notice: v2Surface.advisoryNotice } : {}),
      };
      await emitOutput(
        jsonMode,
        info,
        `gbrain relay listening on ${combined.v1Url} (v1) and ${combined.v2McpUrl} (v2)`,
      );
      await waitForShutdownSignal(async () => {
        await combined?.stop();
        await ipcServer?.stop();
        await v2Surface?.close();
        store.close();
      });
      return;
    } catch (err) {
      await combined?.stop();
      await ipcServer?.stop();
      await v2Surface?.close();
      store.close();
      throw err;
    }
  }
  const deploy = deploymentFromArgs(args);
  const allowedHosts = readFlagValues(args, '--allowed-host');
  const tlsCertPath = readFlagValue(args, '--tls-cert');
  const tlsKeyPath = readFlagValue(args, '--tls-key');
  const jsonMode = isJsonMode(args);

  if ((tlsCertPath && !tlsKeyPath) || (!tlsCertPath && tlsKeyPath)) {
    throw new Error('Both --tls-cert and --tls-key must be provided together');
  }
  const tls =
    tlsCertPath && tlsKeyPath
      ? { cert: readFileSync(tlsCertPath, 'utf8'), key: readFileSync(tlsKeyPath, 'utf8') }
      : undefined;

  const store = openStoreFromArgs(args);
  const { socketPath, secretPath } = defaultSocketPaths(args);
  const releaseSha = computeRelayReleaseSha(readFlagValue(args, '--release-sha'));
  const configHash = deploy.configHash;

  const ipcServer = await startUpstreamIpcServer({ store, socketPath, secretPath });
  const mcpServer = startRelayMcpServer({
    store,
    hostname: deploy.host,
    port: deploy.port,
    allowPublicBind: deploy.allowPublicBind,
    allowedHosts,
    canary: { release_sha: releaseSha, config_hash: configHash },
    youtubeApiKey: process.env.GBRAIN_RELAY_YOUTUBE_API_KEY,
    tls,
  });

  const info = {
    status: 'listening',
    endpoint: mcpServer.url,
    host: mcpServer.hostname,
    port: mcpServer.port,
    upstream_socket: ipcServer.socketPath,
    release_sha: releaseSha,
    config_hash: configHash,
  };
  await emitOutput(jsonMode, info, `gbrain relay listening on ${mcpServer.url} (upstream socket: ${ipcServer.socketPath})`);

  await waitForShutdownSignal(async () => {
    await mcpServer.stop();
    await ipcServer.stop();
    store.close();
  });
}

async function runListen(args: string[]): Promise<void> {
  const harness = readFlagValue(args, '--harness') ?? 'openclaw';
  if (!SUPPORTED_RELAY_HARNESSES.includes(harness as (typeof SUPPORTED_RELAY_HARNESSES)[number])) {
    throw new Error(`Unsupported --harness "${harness}". Supported: ${SUPPORTED_RELAY_HARNESSES.join(', ')}`);
  }
  const ghomeDir =
    readFlagValue(args, '--ghome-dir') ??
    process.env.GBRAIN_RELAY_GHOME_PATH ??
    join(resolveDefaultRelayDir(), 'ghome');
  const resolvedPath = readFlagValue(args, '--resolved-path');
  const triageInboxDir = readFlagValue(args, '--triage-inbox-dir');
  const openclawBin = readFlagValue(args, '--openclaw-bin') ?? process.env.GBRAIN_RELAY_OPENCLAW_BIN;
  const policyFile = readFlagValue(args, '--policy-file') ?? process.env.GBRAIN_RELAY_POLICY_PATH;
  const pollIntervalMs = parseOptionalInt(readFlagValue(args, '--poll-ms'), '--poll-ms') ?? 2000;
  const reconcileIntervalMs = parseOptionalInt(readFlagValue(args, '--reconcile-ms'), '--reconcile-ms') ?? 5000;
  const once = hasFlag(args, '--once');
  const direct = hasFlag(args, '--direct');
  const jsonMode = isJsonMode(args);

  const policyProvider = policyFile ? loadRelayPolicyFile(policyFile) : undefined;
  const adapter = createHarnessAdapter(harness, {
    ghomeDir,
    resolvedPath,
    triageInboxDir,
    openclawBin,
  });

  const directStore = direct ? openStoreFromArgs(args) : null;
  const transport = directStore
    ? createStoreBackedTransport(directStore)
    : createIpcBackedTransport(createUpstreamIpcClient(defaultSocketPaths(args)));

  const listener = new RelayListener({
    transport,
    adapter,
    policyProvider,
    pollIntervalMs,
    reconcileIntervalMs,
    onLog: (line) => {
      if (!jsonMode) console.error(line);
    },
  });

  if (once) {
    try {
      await listener.register();
      const tick = await listener.runOnce();
      await listener.settleHandoffs();
      await emitOutput(
        jsonMode,
        { harness, endpoint_id: listener.endpointId, ...tick },
        `relay listen (${harness}): pulled=${tick.pulled} triaged=${tick.triaged} answered=${tick.answered} finalized=${tick.reconcile.finalized}`,
      );
    } finally {
      await listener.stop();
      directStore?.close();
    }
    return;
  }

  let startupError: unknown = null;
  const startPromise = listener.start().catch((err) => {
    startupError = err;
  });
  if (!jsonMode) {
    console.log(`gbrain relay listen running (harness=${harness}, endpoint=${listener.endpointId})`);
  }
  await Promise.race([
    startPromise,
    waitForShutdownSignal(async () => {
      await listener.stop();
      directStore?.close();
    }, { ordered: true }),
  ]);
  await listener.stop();
  directStore?.close();
  if (startupError) {
    const msg = startupError instanceof Error ? startupError.message : String(startupError);
    throw new Error(`Relay listener failed to start: ${msg}`);
  }
}

const isExpired = (token: { expires_at: string }): boolean => Date.parse(token.expires_at) <= Date.now();

async function runToken(args: string[]): Promise<void> {
  const action = args[0];
  const rest = args.slice(1);
  const jsonMode = isJsonMode(rest);
  const store = openStoreFromArgs(rest);

  try {
    if (action === 'mint') {
      const deviceId = readFlagValue(rest, '--device');
      const childId = readFlagValue(rest, '--child');
      const roleRaw = readFlagValue(rest, '--role') ?? 'kid_agent';
      const ttlDays = parseOptionalInt(readFlagValue(rest, '--ttl-days'), '--ttl-days') ?? 30;
      if (!deviceId || !childId) {
        throw new Error('gbrain relay token mint requires --device <id> and --child <id>');
      }
      if (roleRaw !== 'kid_agent' && roleRaw !== 'parent_device') {
        throw new Error('--role must be kid_agent or parent_device');
      }
      const minted = store.mintToken({
        device_id: deviceId,
        child_id: childId,
        role: roleRaw as RelayRole,
        ttl_seconds: ttlDays * 86400,
      });
      await emitOutput(
        jsonMode,
        minted,
        [
          'Minted relay token (shown once — save securely):',
          `  token:      ${minted.token}`,
          `  token_id:   ${minted.record.token_id}`,
          `  device_id:  ${minted.record.device_id}`,
          `  child_id:   ${minted.record.child_id}`,
          `  role:       ${minted.record.role}`,
          `  expires_at: ${minted.record.expires_at}`,
        ].join('\n'),
      );
      return;
    }

    if (action === 'list') {
      const childId = readFlagValue(rest, '--child');
      const includeRevoked = hasFlag(rest, '--include-revoked');
      const tokens = store.listTokens({ child_id: childId, include_revoked: includeRevoked });
      const lines =
        tokens.length === 0
          ? 'No relay tokens found.'
          : tokens
              .map((t) => {
                const state = t.revoked_at ? `revoked(${t.revoked_at})` : `${isExpired(t) ? 'expired' : 'active'}(exp ${t.expires_at})`;
                return `${t.token_id}  child=${t.child_id}  device=${t.device_id}  role=${t.role}  ${state}`;
              })
              .join('\n');
      await emitOutput(jsonMode, { tokens }, lines);
      return;
    }

    if (action === 'revoke') {
      const tokenId =
        readFlagValue(rest, '--token-id') ??
        readFirstPositional(rest, new Set(['--db-path', '--token-id', '--child', '--device', '--role', '--ttl-days']));
      if (!tokenId) {
        throw new Error('gbrain relay token revoke requires <token_id> or --token-id <id>');
      }
      const revoked = store.revokeToken(tokenId);
      await emitOutput(
        jsonMode,
        { token_id: tokenId, revoked },
        revoked ? `Revoked relay token ${tokenId}` : `Relay token ${tokenId} not found or already revoked`,
      );
      if (!revoked) setCliExitVerdict(1);
      return;
    }

    throw new Error('Usage: gbrain relay token <mint|list|revoke> [options]');
  } finally {
    store.close();
  }
}

async function runCanary(args: string[]): Promise<void> {
  const deploy = deploymentFromArgs(args);
  const releaseSha = readFlagValue(args, '--release-sha');
  const noRecord = hasFlag(args, '--no-record');
  const jsonMode = isJsonMode(args);
  const targetStore = noRecord ? undefined : openStoreFromArgs(args);

  try {
    const receipt = await runRelayIsolationCanary({
      targetStore,
      harnessId: deploy.harnessId,
      host: deploy.host,
      port: deploy.port,
      allowPublicBind: deploy.allowPublicBind,
      configHash: deploy.configHash,
      releaseSha,
      isolateProcessEnv: true,
    });
    const human = [
      `Relay isolation canary ${receipt.passed ? 'PASSED' : 'FAILED'} (release_sha=${receipt.release_sha}, owner_reads=${receipt.owner_brain_reads}, sentinel_bytes=${receipt.sentinel_bytes_leaked})`,
      ...receipt.checks.map((c) => `  [${c.passed ? 'PASS' : 'FAIL'}] ${c.name}${c.detail ? ` — ${c.detail}` : ''}`),
    ].join('\n');
    await emitOutput(jsonMode, receipt, human);
    if (!receipt.passed) setCliExitVerdict(1);
  } finally {
    targetStore?.close();
  }
}

async function runCatalogRefresh(args: string[]): Promise<void> {
  const childId = readFlagValue(args, '--child');
  const ageBand = readFlagValue(args, '--age-band') ?? '6-8';
  const channelsRaw = readFlagValue(args, '--channels');
  if (!childId || !channelsRaw) {
    throw new Error('gbrain relay catalog-refresh requires --child <id> and --channels <UC...,UC...>');
  }
  const allowedChannelIds = channelsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  const blockedChannelIds = (readFlagValue(args, '--blocked-channels') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const blockedKeywords = (readFlagValue(args, '--blocked-keywords') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const dailyLimitMinutes = parseOptionalInt(readFlagValue(args, '--daily-limit'), '--daily-limit') ?? 45;
  const ttlHours = parseOptionalInt(readFlagValue(args, '--ttl-hours'), '--ttl-hours') ?? 24;
  const minDurationSeconds = parseOptionalInt(readFlagValue(args, '--min-duration'), '--min-duration');
  const requireMadeForKids = hasFlag(args, '--require-mfk');
  const noStore = hasFlag(args, '--no-store');
  const jsonMode = isJsonMode(args);
  const outPath = readFlagValue(args, '--out');
  const catalogVersion = readFlagValue(args, '--version');
  const keyPath =
    readFlagValue(args, '--key-path') ??
    process.env.GBRAIN_RELAY_SIGNING_KEY_PATH ??
    join(resolveDefaultRelayDir(), 'catalog-signing.ed25519.der');

  const keyPair = ensureCatalogSigningKey(keyPath);
  const store = noStore ? undefined : openStoreFromArgs(args);

  try {
    const result = await refreshSignedCatalog({
      childId,
      ageBand,
      allowedChannelIds,
      blockedChannelIds,
      blockedKeywords,
      dailyLimitMinutes,
      keyPair,
      catalogVersion,
      ttlSeconds: ttlHours * 3600,
      youtubeApiKey: process.env.GBRAIN_RELAY_YOUTUBE_API_KEY,
      requireMadeForKids,
      minDurationSeconds,
      outPath,
      store,
    });
    await emitOutput(
      jsonMode,
      {
        catalog_version: result.catalog_version,
        child_id: result.child_id,
        age_band: result.age_band,
        video_count: result.video_count,
        key_id: result.key_id,
        public_key_b64url: result.public_key_b64url,
        out_path: result.out_path ?? null,
      },
      `Signed catalog ${result.catalog_version} for ${result.child_id} (${result.age_band}): ${result.video_count} videos, key_id=${result.key_id}`,
    );
  } finally {
    store?.close();
  }
}

async function runSyncDecision(args: string[]): Promise<void> {
  const jsonMode = isJsonMode(args);
  const direct = hasFlag(args, '--direct');
  const filePath = readFlagValue(args, '--file');
  let entry: GHomeResolvedEntry;

  if (filePath) {
    entry = parseStrictPushDecisionEntry(readJsonFileOrThrow(filePath));
  } else {
    const queueId = readFlagValue(args, '--queue-id');
    if (!queueId) {
      throw new Error('gbrain relay sync-decision requires --file <json> or --queue-id <bobochang:op_id>');
    }
    const rawDecision = readFlagValue(args, '--decision');
    if (
      rawDecision !== undefined &&
      rawDecision !== 'yes' &&
      rawDecision !== 'no' &&
      rawDecision !== 'delegated'
    ) {
      throw new Error('--decision must be yes, no, or delegated');
    }
    const rawV11Decision = readFlagValue(args, '--bobochang-decision');
    const validV11 = ['approved_by_dad', 'declined_by_dad', 'approved_by_ai', 'declined_by_ai', 'awaiting_parent'];
    if (rawV11Decision !== undefined && !validV11.includes(rawV11Decision)) {
      throw new Error(`--bobochang-decision must be one of ${validV11.join(', ')}`);
    }
    const rawDecidedBy = readFlagValue(args, '--decided-by');
    if (rawDecidedBy !== undefined && rawDecidedBy !== 'parent' && rawDecidedBy !== 'ai_policy') {
      throw new Error('--decided-by must be parent or ai_policy');
    }
    entry = {
      queue_id: queueId,
      op_id: readFlagValue(args, '--op-id') ?? null,
      action: readFlagValue(args, '--action') ?? null,
      decision: rawDecision,
      resolved_at: readFlagValue(args, '--resolved-at') ?? new Date().toISOString(),
      undoable_until: readFlagValue(args, '--undoable-until') ?? null,
      parent_note: readFlagValue(args, '--parent-note') ?? null,
      bobochang_decision: rawV11Decision as VideoPermissionDecision | undefined,
      decided_by: rawDecidedBy as VideoPermissionDecidedBy | undefined,
      reply_message: readFlagValue(args, '--reply-message') ?? null,
      video_id: readFlagValue(args, '--video-id') ?? null,
      pin_verified: hasFlag(args, '--pin-verified') ? true : undefined,
    };
  }

  const resolvedPath = readFlagValue(args, '--resolved-path');
  const policyFile = readFlagValue(args, '--policy-file') ?? process.env.GBRAIN_RELAY_POLICY_PATH;
  const policyProvider = policyFile ? loadRelayPolicyFile(policyFile) : undefined;
  const choreStarsResolver = policyProvider?.getChoreList
    ? (work: { child_id: string; payload: Record<string, unknown> | null }): number => {
        const ruleId = typeof work.payload?.rule_id === 'string' ? work.payload.rule_id : null;
        if (!ruleId) return 1;
        const list = policyProvider.getChoreList?.(work.child_id);
        if (!list || list instanceof Promise) return 1;
        const matched = list.chores?.find((c) => c.rule_id === ruleId);
        return matched && Number.isInteger(matched.stars) && matched.stars >= 1 && matched.stars <= 50 ? matched.stars : 1;
      }
    : undefined;
  const directStore = direct ? openStoreFromArgs(args) : null;
  const backend: ReconcilerBackend = directStore
    ? createStoreBackedTransport(directStore)
    : createIpcBackedTransport(createUpstreamIpcClient(defaultSocketPaths(args)));

  try {
    const outcome = await reconcileSingleSyncEntry({ backend, entry, resolvedPath, choreStarsResolver });
    await emitOutput(jsonMode, { queue_id: entry.queue_id, outcome }, `sync-decision ${entry.queue_id}: ${outcome}`);
  } finally {
    directStore?.close();
  }
}

function readJsonFileOrThrow(filePath: string): unknown {
  let rawText: string;
  try {
    rawText = readFileSync(filePath, 'utf8');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : 'read_error';
    throw new Error(`Unable to read --file ${filePath} (${code})`);
  }
  try {
    return JSON.parse(rawText);
  } catch {
    throw new Error(`Invalid JSON in --file ${filePath}`);
  }
}

async function runHomeworkPush(args: string[]): Promise<void> {
  const jsonMode = isJsonMode(args);
  const direct = hasFlag(args, '--direct');
  const filePath = readFlagValue(args, '--file');
  if (!filePath) {
    throw new Error('gbrain relay homework-push requires --file <json>');
  }
  const rawParsed = readJsonFileOrThrow(filePath);
  const valid = validateIntentPayload('bobochang.homework.sync.v1', 'response', rawParsed);
  if (!valid.ok) {
    throw new Error(`Invalid homework snapshot: ${valid.message}`);
  }
  if (!relaySanitize(rawParsed, 'outbound').ok) {
    throw new Error('Refusing secret- or path-bearing homework snapshot');
  }
  const snapshot = rawParsed as HomeworkSyncEnvelope;
  const directStore = direct ? openStoreFromArgs(args) : null;
  try {
    const stored = directStore
      ? directStore.putHomeworkSnapshot(snapshot)
      : await createUpstreamIpcClient(defaultSocketPaths(args)).putHomeworkSnapshot(snapshot);
    await emitOutput(
      jsonMode,
      {
        ok: true,
        child_id: stored.child_id,
        synced_at_iso: stored.synced_at_iso,
        assignment_count: stored.assignments.length,
      },
      `Pushed ${stored.assignments.length} sanitized homework assignments for ${stored.child_id} (synced ${stored.synced_at_iso})`,
    );
  } finally {
    directStore?.close();
  }
}

async function runDigestList(args: string[]): Promise<void> {
  const jsonMode = isJsonMode(args);
  const childId = readFlagValue(args, '--child');
  if (!childId) {
    throw new Error('gbrain relay digest-list requires --child <id>');
  }
  const sinceIso = readFlagValue(args, '--since');
  if (sinceIso !== undefined && !isRfc3339DateTime(sinceIso)) {
    throw new Error('--since must be an RFC-3339 date-time string');
  }
  const untilIso = readFlagValue(args, '--until');
  if (untilIso !== undefined && !isRfc3339DateTime(untilIso)) {
    throw new Error('--until must be an RFC-3339 date-time string');
  }
  const limit = parseOptionalInt(readFlagValue(args, '--limit'), '--limit') ?? 20;
  if (limit < 1 || limit > 100) {
    throw new Error('--limit must be an integer between 1 and 100');
  }
  const store = openStoreFromArgs(args);
  try {
    const digests = store.listActivityDigests({
      child_id: childId,
      since_iso: sinceIso,
      until_iso: untilIso,
      limit,
    });
    const human =
      digests.length === 0
        ? `No detailed activity digests found for ${childId}.`
        : digests
            .map(
              (d) =>
                `${d.digest_id}  ${d.window_start_iso}..${d.window_end_iso}  band=${d.child_age_band}  watch=${d.total_watch_minutes}m`,
            )
            .join('\n');
    await emitOutput(jsonMode, { child_id: childId, digests }, human);
  } finally {
    store.close();
  }
}

async function runStatus(args: string[]): Promise<void> {
  const jsonMode = isJsonMode(args);
  const deploy = deploymentFromArgs(args);
  const store = openStoreFromArgs(args);

  try {
    const upstream = store.getUpstreamStatus();
    const tokens = store.listTokens({ include_revoked: false });
    const expiredTokens = tokens.filter(isExpired).length;
    const awaiting = store.listAwaitingParentWork(200);
    const releaseSha = computeRelayReleaseSha(readFlagValue(args, '--release-sha'));
    const configHash = deploy.configHash;
    const validCanary = store.getValidCanaryReceipt({ release_sha: releaseSha, config_hash: configHash });
    const latestCanary = store.getLatestCanaryReceipt();
    const resolvedCheckPath = readFlagValue(args, '--resolved-path');
    const resolvedHealth = resolvedCheckPath ? readGHomeResolvedFile(resolvedCheckPath).state : null;

    const report = {
      store_kind: store.kind,
      upstream_status: upstream.status,
      last_seen_at: upstream.last_seen_at,
      active_tokens: tokens.length - expiredTokens,
      expired_tokens: expiredTokens,
      awaiting_parent: awaiting.length,
      host: deploy.host,
      port: deploy.port,
      release_sha: releaseSha,
      config_hash: configHash,
      canary_valid: validCanary !== null,
      latest_canary_at: latestCanary?.passed_at ?? null,
      ask_dad_note_enabled: validCanary !== null,
      ...(resolvedHealth ? { resolved_file_state: resolvedHealth } : {}),
    };
    await emitOutput(
      jsonMode,
      report,
      `Relay status: upstream=${report.upstream_status} tokens=${report.active_tokens} expired_tokens=${report.expired_tokens} awaiting_parent=${report.awaiting_parent} canary_valid=${report.canary_valid}`,
    );
  } finally {
    store.close();
  }
}

export async function runRelayCommand(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    await printRelayHelp();
    return;
  }
  const rest = args.slice(1);
  if (sub === 'grant') {
    await runRelayV2Grant(rest);
    return;
  }
  if (sub === 'session') {
    await runRelayV2Session(rest);
    return;
  }
  if (sub === 'attach') {
    await runRelayV2Attach(rest);
    return;
  }
  if (sub === 'worker') {
    await runRelayV2Worker(rest);
    return;
  }
  if (sub === 'webhook') {
    await runRelayV2Webhook(rest);
    return;
  }
  if (sub === 'mailbox') {
    await runRelayV2Mailbox(rest);
    return;
  }
  if (sub === 'hook-bridge') {
    await runRelayV2HookBridge(rest);
    return;
  }
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printRelayHelp();
    return;
  }

  // Reject Relay v2-only flags on v1 subcommands so flags like --out-token-file
  // can never be silently ignored by v1 handlers (e.g., printing a live token).
  const isV2Canary = sub === 'canary' && hasFlag(rest, '--v2');
  const serveSurface = sub === 'serve' ? readFlagValue(rest, '--surface') : undefined;
  const isV2Serve = sub === 'serve' && (hasFlag(rest, '--v2') || serveSurface === 'v2' || serveSurface === 'both');
  if (!isV2Canary) {
    const V2_ONLY_FLAGS = new Set([
      '--v2',
      '--out-token-file',
      '--out-key-file',
      '--principal',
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
      '--taint',
      '--grant-id',
      '--stop-sessions',
      '--behind-serve',
      '--funnel',
      '--label',
      '--with-local-worker',
      '--worker-uds',
      '--worker-socket',
      '--worker-secret-path',
      '--experimental-acp-v2',
      '--claude-bare',
      '--enable-codex-app-server',
      '--codex-schema-hash',
      '--webhook-allow-cidr',
      '--tailnet-whois-socket',
      '--allow-sensitive-config-files',
      '--out-secret-file',
      '--allow-cidr',
      '--push-remote',
      '--x25519-pubkey',
      '--require-e2ee',
      '--expected-audience',
      '--mailbox-retention-hours',
    ]);
    const V2_SERVE_ALLOWED_FLAGS = new Set([
      '--v2', '--surface', '--behind-serve', '--funnel', '--require-canary', '--v2-db-path', '--mock-driver', '--seed-operator-token', '--with-local-worker', '--worker-uds', '--worker-socket', '--worker-secret-path', '--experimental-acp-v2', '--claude-bare', '--enable-codex-app-server', '--codex-schema-hash', '--webhook-allow-cidr', '--tailnet-whois-socket', '--require-e2ee', '--expected-audience', '--mailbox-retention-hours',
    ]);
    for (const arg of rest) {
      if (arg === '--') break;
      const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
      if (isV2Serve && V2_SERVE_ALLOWED_FLAGS.has(flagName)) continue;
      if (V2_ONLY_FLAGS.has(flagName)) {
        throw new Error(
          `Flag ${flagName} is only supported on Relay v2 commands (gbrain relay serve --v2 / grant / session / attach / canary --v2), not 'gbrain relay ${sub}'`,
        );
      }
    }
  }

  switch (sub) {
    case 'serve':
      await runServe(rest);
      return;
    case 'listen':
      await runListen(rest);
      return;
    case 'token':
      await runToken(rest);
      return;
    case 'canary':
      if (hasFlag(rest, '--v2')) {
        await runRelayV2Canary(rest);
        return;
      }
      await runCanary(rest);
      return;
    case 'catalog-refresh':
      await runCatalogRefresh(rest);
      return;
    case 'sync-decision':
      await runSyncDecision(rest);
      return;
    case 'homework-push':
      await runHomeworkPush(rest);
      return;
    case 'digest-list':
      await runDigestList(rest);
      return;
    case 'status':
      await runStatus(rest);
      return;
    default:
      throw new Error(
        `Unknown relay subcommand "${sub}". Run 'gbrain relay --help' for serve, listen, token, grant, canary, catalog-refresh, sync-decision, homework-push, digest-list, status.`,
      );
  }
}
