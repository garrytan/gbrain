/**
 * Standalone CLI command group: `gbrain relay worker <start|probe|repo>`.
 *
 * Strictly pre-connect and engine-free: NEVER touches BrainEngine or the owner
 * brain DB. Manages mode-0600 worker-v2.config.json repo handles, probes the
 * 7 ACP harnesses, and runs the local UDS or remote HTTPS/Tailnet worker daemon.
 */
import { closeSync, constants as fsConstants, fstatSync, openSync, readFileSync } from 'node:fs';
import { setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { runHardenedGit, validatePinnedGitRemoteUrl } from '../relay-session/handoff-git.ts';
import { registerSignalOwner } from '../core/process-cleanup.ts';
import { isRelayV2AcpHarnessId } from '../relay-session/drivers/acp-stdio.ts';
import { formatClaudeHookStdoutOutput, runClaudeHookBridgeCli } from '../relay-session/drivers/claude-channel-bridge.ts';
import { RelayV2DriverRegistry, type EcosystemDriversConfig } from '../relay-session/drivers/registry.ts';
import { readPrivateTokenFile } from '../relay-session/client.ts';
import { RELAY_V2_ACP_HARNESSES } from '../relay-session/types.ts';
import {
  RelayV2WorkerDaemon,
  RelayV2WorkerRpcClient,
  addWorkerRepo,
  createLocalUdsWorkerDaemon,
  listWorkerRepos,
  loadWorkerConfig,
  removeWorkerRepo,
  resolveWorkerConfigPath,
} from '../relay-session/worker-client.ts';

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

function resolveEcosystemDriversFromFlags(
  args: string[],
  base?: EcosystemDriversConfig,
): EcosystemDriversConfig | undefined {
  const ocUrl = readFlagValue(args, '--opencode-v2-url');
  const ocUser = readFlagValue(args, '--opencode-v2-username');
  const ocPassFile = readFlagValue(args, '--opencode-v2-password-file');
  const hgUrl = readFlagValue(args, '--hermes-gateway-url');
  const hgTokenFile = readFlagValue(args, '--hermes-gateway-token-file');
  const hgAttach = hasFlag(args, '--hermes-attach-cli');
  const clawUrl = readFlagValue(args, '--openclaw-gateway-url');
  const clawTokenFile = readFlagValue(args, '--openclaw-gateway-token-file');
  const clawKeyFile = readFlagValue(args, '--openclaw-device-key-file');
  const hasAnyFlag = Boolean(
    ocUrl || ocUser || ocPassFile || hgUrl || hgTokenFile || hgAttach || clawUrl || clawTokenFile || clawKeyFile,
  );
  if (!hasAnyFlag) return base;
  const priorOcUrl = base?.opencode_v2?.base_url ?? process.env.GBRAIN_RELAY_V2_OPENCODE_URL?.trim();
  const ocEndpointChanged = Boolean(ocUrl && priorOcUrl !== ocUrl);
  const priorHgUrl = base?.hermes_gateway?.url ?? process.env.GBRAIN_RELAY_V2_HERMES_GATEWAY_URL?.trim();
  const hgEndpointChanged = Boolean(hgUrl && priorHgUrl !== hgUrl);
  const priorClawUrl = base?.openclaw_gateway?.url ?? process.env.GBRAIN_RELAY_V2_OPENCLAW_GATEWAY_URL?.trim();
  const clawEndpointChanged = Boolean(clawUrl && priorClawUrl !== clawUrl);
  return {
    ...(base ?? {}),
    ...(ocUrl || ocUser || ocPassFile
      ? {
          opencode_v2: {
            ...(base?.opencode_v2 ?? {}),
            ...(ocEndpointChanged ? { password: undefined, password_file: undefined, disable_env_credential_fallback: true } : {}),
            ...(ocUrl ? { base_url: ocUrl } : {}),
            ...(ocUser ? { username: ocUser } : {}),
            ...(ocPassFile ? { password: undefined, password_file: ocPassFile, disable_env_credential_fallback: true } : {}),
          },
        }
      : {}),
    ...(hgUrl || hgTokenFile || hgAttach
      ? {
          hermes_gateway: {
            ...(base?.hermes_gateway ?? {}),
            ...(hgEndpointChanged ? { token: undefined, token_file: undefined, disable_env_credential_fallback: true } : {}),
            ...(hgUrl ? { url: hgUrl } : {}),
            ...(hgTokenFile ? { token: undefined, token_file: hgTokenFile, disable_env_credential_fallback: true } : hgAttach ? { token: undefined, token_file: undefined, disable_env_credential_fallback: true } : {}),
            ...(hgAttach ? { use_attach_cli: true } : {}),
          },
        }
      : {}),
    ...(clawUrl || clawTokenFile || clawKeyFile
      ? {
          openclaw_gateway: {
            ...(base?.openclaw_gateway ?? {}),
            ...(clawEndpointChanged ? { token: undefined, token_file: undefined, disable_env_credential_fallback: true } : {}),
            ...(clawUrl ? { url: clawUrl } : {}),
            ...(clawTokenFile ? { token: undefined, token_file: clawTokenFile, disable_env_credential_fallback: true } : {}),
            ...(clawKeyFile ? { private_key_pem: undefined, private_key_file: clawKeyFile } : {}),
          },
        }
      : {}),
  };
}

function hasFlag(args: string[], flag: string): boolean {
  for (const cur of args) {
    if (cur === '--') break;
    if (cur === flag) return true;
  }
  return false;
}

function readPositionals(args: string[], valueFlags: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const cur = args[i]!;
    if (cur === '--') {
      out.push(...args.slice(i + 1));
      break;
    }
    if (cur.startsWith('-')) {
      if (valueFlags.has(cur) && i + 1 < args.length) i++;
      continue;
    }
    out.push(cur);
  }
  return out;
}

async function emitOutput(jsonMode: boolean, data: unknown, humanText: string): Promise<void> {
  if (jsonMode) {
    await writeStdoutFinal(JSON.stringify(data, null, 2) + '\n');
  } else {
    await writeStdoutFinal(humanText.endsWith('\n') ? humanText : humanText + '\n');
  }
}

async function printWorkerHelp(): Promise<void> {
  await writeStdoutFinal(
    [
      'Usage: gbrain relay worker <start|probe|repo> [options]',
      '',
      'Manage and run an Agent Relay v2 execution worker (ACP stdio harnesses).',
      '',
      'Subcommands:',
      '  start                      Run the worker daemon (local UDS by default, or remote --core-url)',
      '  probe                      Probe available ACP harnesses (claude-code, codex, gemini-cli, antigravity, opencode, hermes, openclaw)',
      '  repo add <handle> <path>   Allowlist a local workspace root in mode-0600 worker-v2.config.json',
      '  repo list                  List allowlisted workspace repo handles',
      '  repo remove <handle>       Remove an allowlisted workspace repo handle',
      '',
      'Start options:',
      '  --socket <path>            Local UDS socket path (default: resolved <=96B worker-v2.sock)',
      '  --secret-file <path>       Mode-0600 local worker bearer secret (default: ~/.gbrain/relay/worker-v2.secret)',
      '  --core-url <url>           Remote Relay v2 Core URL (e.g. https://host.ts.net:8720)',
      '  --grant-id <id>            Ed25519 worker grant_id (with --key-file)',
      '  --key-file <path>          Mode-0600 Ed25519 private key PEM file for remote worker auth',
      '  --token-file <path>        Mode-0600 bearer token file for remote worker auth',
      '  --audience <origin>        Override Ed25519 signing audience (behind reverse proxy / Tailscale Serve)',
      '  --target-id <id>           Worker target_id (default: local-uds or worker-v2.config.json)',
      '  --label <text>             Human-readable target label',
      '  --config <path>            Path to worker-v2.config.json',
      '  --experimental-acp-v2      Opt in to pinned ACP v2 capability negotiation (default: stable ACP v1)',
      '  --claude-bare              Enable opt-in Claude CLI --bare headless profile (API key only, no approvals)',
      '  --enable-codex-app-server  Opt in to experimental Codex app-server native driver (stdio:// or unix://)',
      '  --codex-schema-hash <sha>  Pinned SHA-256 hash for codex app-server generate-json-schema verification',
      '  --live-probe               Run live ACP initialize handshakes during startup probe',
      '  --json                     Emit machine-readable JSON',
      '',
      'Probe options:',
      '  --live                     Run live ACP initialize handshakes when probing',
      '  --harness <id>             Probe only one harness id',
      '  --experimental-acp-v2      Probe pinned ACP v2 capability negotiation',
      '  --claude-bare              Include opt-in Claude CLI --bare profile in probe output',
      '  --enable-codex-app-server  Include opt-in Codex app-server driver in probe output',
      '  --codex-schema-hash <sha>  Pinned SHA-256 hash for codex app-server schema verification',
      '  --config <path>            Path to worker-v2.config.json',
    ].join('\n') + '\n',
  );
}

async function runWorkerProbe(args: string[]): Promise<void> {
  const jsonMode = hasFlag(args, '--json');
  const live = hasFlag(args, '--live');
  const configPath = readFlagValue(args, '--config');
  const cfg = loadWorkerConfig({ configPath });
  const experimentalAcpV2 = hasFlag(args, '--experimental-acp-v2') || Boolean(cfg.experimental_acp_v2);
  const claudeBare = hasFlag(args, '--claude-bare') || Boolean(cfg.claude_bare);
  const enableCodexAppServer = hasFlag(args, '--enable-codex-app-server') || Boolean(cfg.enable_codex_app_server);
  const codexSchemaHashFlag = readFlagValue(args, '--codex-schema-hash');
  const codexPinnedSchemaHashes = codexSchemaHashFlag
    ? [codexSchemaHashFlag, ...(cfg.codex_app_server_schema_hashes ?? [])]
    : cfg.codex_app_server_schema_hashes;
  const harnessFilter = readFlagValue(args, '--harness');

  if (harnessFilter !== undefined && !isRelayV2AcpHarnessId(harnessFilter)) {
    throw new Error(
      `Unknown harness '${harnessFilter}'. Supported: ${RELAY_V2_ACP_HARNESSES.join(', ')}`,
    );
  }

  const registry = new RelayV2DriverRegistry({
    experimentalAcpV2,
    allowedDrivers: cfg.enabled_drivers,
    claudeBare,
    enableCodexAppServer,
    codexPinnedSchemaHashes,
    ecosystemDrivers: resolveEcosystemDriversFromFlags(args, cfg.ecosystem_drivers),
  });
  const drivers = await registry.probeAll({
    liveHandshake: live,
    harnessFilter,
  });

  const repos = listWorkerRepos({ configPath });
  const payload = {
    protocol: 'acp-stdio',
    experimental_acp_v2: experimentalAcpV2,
    claude_bare: claudeBare,
    enable_codex_app_server: enableCodexAppServer,
    live_handshake: live,
    config_path: configPath ?? resolveWorkerConfigPath(),
    repos_count: repos.length,
    drivers,
  };
  const lines = [
    `Relay v2 worker probe (${drivers.filter((d) => d.available).length}/${drivers.length} available, repos=${repos.length}):`,
    ...drivers.map(
      (d) =>
        `  [${d.available ? 'OK' : 'MISSING'}] ${d.harness_id} (${d.driver_id}, ${d.protocol_version ?? d.protocol}) ${d.binary_path ?? 'not found'}${d.probe_error ? ' — ' + d.probe_error : ''}`,
    ),
  ].join('\n');
  await emitOutput(jsonMode, payload, lines);
}

async function runWorkerRepo(args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);
  const jsonMode = hasFlag(rest, '--json') || hasFlag(args, '--json');
  const configPath = readFlagValue(rest, '--config');

  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    await writeStdoutFinal(
      'Usage: gbrain relay worker repo <add <handle> [<path>|--path PATH] [--push-remote <name>=<url>] [--description TEXT] | list | remove <handle>> [--config PATH] [--json]\n',
    );
    return;
  }

  if (sub === 'list') {
    const repos = listWorkerRepos({ configPath });
    const lines =
      repos.length === 0
        ? 'No worker workspace repos configured. Add one with: gbrain relay worker repo add <handle> <path>'
        : repos.map((r) => `${r.handle}  ${r.root}${r.description ? '  (' + r.description + ')' : ''}`).join('\n');
    await emitOutput(jsonMode, { repos }, lines);
    return;
  }

  if (sub === 'add') {
    const pos = readPositionals(rest, new Set(['--description', '--config', '--path', '--push-remote']));
    const handle = pos[0];
    const rootPath = readFlagValue(rest, '--path') ?? pos[1];
    if (!handle || !rootPath) {
      throw new Error('gbrain relay worker repo add requires <handle> <path>');
    }
    const pinnedPushRemotes: Record<string, string> = {};
    for (let i = 0; i < rest.length; i++) {
      let spec: string | null = null;
      if (rest[i] === '--push-remote' && rest[i + 1]) { spec = rest[i + 1]!; i++; }
      if (spec !== null) {
        const sepIdx = spec.indexOf('=');
        if (sepIdx > 0 && sepIdx < spec.length - 1) {
          const rName = spec.slice(0, sepIdx).trim();
          const rUrl = spec.slice(sepIdx + 1).trim();
          const urlCheck = validatePinnedGitRemoteUrl(rUrl);
          if (!urlCheck.ok) {
            throw new Error('Invalid --push-remote URL for ' + rName + ' (' + urlCheck.reason + '): embedded credentials, queries, and file:// remotes are forbidden');
          }
          pinnedPushRemotes[rName] = rUrl;
        } else if (sepIdx === -1 && spec.trim().length > 0) {
          const rName = spec.trim();
          const urlRes = runHardenedGit(rootPath, ['remote', 'get-url', '--push', '--all', '--', rName]);
          const pushUrls = urlRes.stdout.toString('utf8').split('\n').map((s) => s.trim()).filter(Boolean);
          if (!urlRes.ok || pushUrls.length === 0) {
            throw new Error(`Could not resolve git push remote '${rName}' in ${rootPath}; pass --push-remote ${rName}=<url> explicitly`);
          }
          if (pushUrls.length > 1) {
            throw new Error(`Git remote '${rName}' has multiple push URLs (${pushUrls.length}); pass --push-remote ${rName}=<url> explicitly`);
          }
          const resolvedUrl = pushUrls[0]!;
          const urlCheck = validatePinnedGitRemoteUrl(resolvedUrl);
          if (!urlCheck.ok) {
            throw new Error('Invalid resolved git remote URL for ' + rName + ' (' + urlCheck.reason + '): embedded credentials, queries, and file:// remotes are forbidden');
          }
          pinnedPushRemotes[rName] = resolvedUrl;
        } else {
          throw new Error(`Invalid --push-remote '${spec}': expected <remote> or <remote>=<url>`);
        }
      }
    }
    const entry = addWorkerRepo(handle, rootPath, {
      description: readFlagValue(rest, '--description'),
      ...(Object.keys(pinnedPushRemotes).length > 0 ? { pinnedPushRemotes } : {}),
      configPath,
    });
    await emitOutput(jsonMode, { ok: true, repo: entry }, `Added worker repo ${entry.handle} -> ${entry.root}`);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    const pos = readPositionals(rest, new Set(['--config']));
    const handle = pos[0];
    if (!handle) {
      throw new Error('gbrain relay worker repo remove requires <handle>');
    }
    const removed = removeWorkerRepo(handle, { configPath });
    await emitOutput(
      jsonMode,
      { ok: removed, handle, removed },
      removed ? `Removed worker repo ${handle}` : `Worker repo not found: ${handle}`,
    );
    if (!removed) setCliExitVerdict(1);
    return;
  }

  throw new Error(`Unknown relay worker repo subcommand '${sub}'. Expected add, list, or remove.`);
}

function waitForShutdownSignal(onShutdown: () => Promise<void>): Promise<void> {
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
    releaseOwner = registerSignalOwner('relay-v2-worker', () => handler(), ['SIGTERM', 'SIGHUP']);
    process.on('SIGINT', handler);
    process.on('SIGTERM', handler);
  });
}

async function runWorkerStart(args: string[]): Promise<void> {
  const jsonMode = hasFlag(args, '--json');
  const coreUrl = readFlagValue(args, '--core-url') ?? readFlagValue(args, '--core');
  const socketPath = readFlagValue(args, '--socket');
  const secretPath = readFlagValue(args, '--secret-file') ?? readFlagValue(args, '--secret-path');
  const configPath = readFlagValue(args, '--config');
  const targetId = readFlagValue(args, '--target-id') ?? readFlagValue(args, '--target');
  const label = readFlagValue(args, '--label');
  const experimentalAcpV2Flag = hasFlag(args, '--experimental-acp-v2');
  const claudeBareFlag = hasFlag(args, '--claude-bare');
  const enableCodexFlag = hasFlag(args, '--enable-codex-app-server');
  const codexSchemaHashFlag = readFlagValue(args, '--codex-schema-hash');
  const liveProbe = hasFlag(args, '--live-probe');

  let daemon: RelayV2WorkerDaemon;
  if (coreUrl) {
    const grantId = readFlagValue(args, '--grant-id');
    const keyFile = readFlagValue(args, '--key-file');
    const tokenFile = readFlagValue(args, '--token-file');
    const audience = readFlagValue(args, '--audience');
    const cfg = loadWorkerConfig({ configPath });
    let rpc: RelayV2WorkerRpcClient;
    if (keyFile && grantId) {
      const fd = openSync(keyFile, fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0));
      let privateKeyPem: string;
      try {
        const st = fstatSync(fd);
        if (!st.isFile()) throw new Error(`Refusing non-regular private key: ${keyFile}`);
        if (process.platform !== 'win32') {
          if (st.nlink > 1) throw new Error(`Refusing hardlinked private key (nlink=${st.nlink}): ${keyFile}`);
          if ((st.mode & 0o077) !== 0) throw new Error(`Refusing loose permissions (${(st.mode & 0o777).toString(8)}) on private key ${keyFile}; expected 0600`);
          if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`Refusing private key owned by uid ${st.uid}: ${keyFile}`);
        }
        privateKeyPem = readFileSync(fd, 'utf8');
      } finally {
        closeSync(fd);
      }
      rpc = new RelayV2WorkerRpcClient({
        mode: 'http',
        baseUrl: coreUrl,
        ...(audience ? { audience } : {}),
        ed25519: { grantId, privateKeyPem },
      });
    } else if (tokenFile) {
      const bearerToken = readPrivateTokenFile(tokenFile);
      rpc = new RelayV2WorkerRpcClient({
        mode: 'http',
        baseUrl: coreUrl,
        ...(audience ? { audience } : {}),
        bearerToken,
      });
    } else {
      throw new Error('Remote worker start (--core-url) requires either (--grant-id + --key-file) or --token-file');
    }
    daemon = new RelayV2WorkerDaemon({
      targetId: targetId ?? cfg.target_id ?? 'remote-worker',
      label: label ?? cfg.label ?? 'Remote ACP Worker',
      kind: 'remote_sandbox',
      isolationLevel: cfg.isolation_level ?? 'same_uid_advisory',
      trustTier: cfg.trust_tier ?? 'standard',
      canEnforceApprovals: cfg.can_enforce_approvals ?? false,
      experimentalAcpV2: experimentalAcpV2Flag || Boolean(cfg.experimental_acp_v2),
      allowedDrivers: cfg.enabled_drivers,
      claudeBare: claudeBareFlag || Boolean(cfg.claude_bare),
      enableCodexAppServer: enableCodexFlag || Boolean(cfg.enable_codex_app_server),
      codexPinnedSchemaHashes: codexSchemaHashFlag
        ? [codexSchemaHashFlag, ...(cfg.codex_app_server_schema_hashes ?? [])]
        : cfg.codex_app_server_schema_hashes,
      ecosystemDrivers: resolveEcosystemDriversFromFlags(args, cfg.ecosystem_drivers),
      liveProbe,
      configPath,
      rpc,
    });
  } else {
    // Pass undefined when flags are omitted so worker-v2.config.json defaults apply cleanly.
    const localCfg = loadWorkerConfig({ configPath });
    const localEco = resolveEcosystemDriversFromFlags(args, localCfg.ecosystem_drivers);
    daemon = createLocalUdsWorkerDaemon({
      socketPath,
      secretPath,
      configPath,
      targetId,
      label,
      experimentalAcpV2: experimentalAcpV2Flag ? true : undefined,
      claudeBare: claudeBareFlag ? true : undefined,
      enableCodexAppServer: enableCodexFlag ? true : undefined,
      codexPinnedSchemaHashes: codexSchemaHashFlag ? [codexSchemaHashFlag] : undefined,
      ecosystemDrivers: localEco,
      liveProbe,
    });
  }

  const started = await daemon.start();
  const info = {
    status: 'running',
    target_id: daemon.targetId,
    worker_incarnation_id: daemon.workerIncarnationId,
    transport: coreUrl ? 'http' : 'uds',
    available_harnesses: [...new Set(started.drivers.filter((d) => d.available).map((d) => d.harness_id))],
    available_drivers: started.drivers.filter((d) => d.available).map((d) => d.driver_id),
    experimental_acp_v2: experimentalAcpV2Flag,
  };
  await emitOutput(
    jsonMode,
    info,
    `gbrain relay worker running (target=${daemon.targetId}, incarnation=${daemon.workerIncarnationId}, harnesses=${info.available_harnesses.join(',') || 'none'})`,
  );

  await waitForShutdownSignal(async () => {
    await daemon.stop();
  });
}

export async function runRelayV2Worker(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
    await printWorkerHelp();
    return;
  }
  const rest = args.slice(1);
  if (hasFlag(rest, '--help') || hasFlag(rest, '-h')) {
    await printWorkerHelp();
    return;
  }

  switch (sub) {
    case 'start':
      await runWorkerStart(rest);
      return;
    case 'probe':
      await runWorkerProbe(rest);
      return;
    case 'repo':
      await runWorkerRepo(rest);
      return;
    default:
      throw new Error(`Unknown relay worker subcommand '${sub}'. Run 'gbrain relay worker --help'.`);
  }
}

function readBoundedHookStdin(maxBytes = 256 * 1024, deadlineMs = 10_000): Promise<string> {
  return new Promise<string>((resolve) => {
    if (process.stdin.isTTY) { resolve(''); return; }
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const timer = setTimeout(done, deadlineMs);
    timer.unref?.();
    process.stdin.on('data', (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total <= maxBytes) chunks.push(buf);
      else done();
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

export async function runRelayV2HookBridge(args: string[]): Promise<void> {
  setCliExitVerdict(0);
  const configPath = readFlagValue(args, '--config');
  const stdinText = await readBoundedHookStdin();
  const resp = await runClaudeHookBridgeCli({ configPath, stdinText });
  await writeStdoutFinal(JSON.stringify(formatClaudeHookStdoutOutput(resp)) + '\n');
}
