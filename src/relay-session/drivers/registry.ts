/**
 * Unified southbound DriverRegistry for GBrain Agent Relay v2.
 *
 * Wires all 7 ACP stdio drivers, zero-dep ClaudeCliDriver (default + optional
 * `--bare` profile), flag-gated CodexAppServerDriver, and ecosystem drivers
 * (OpenCode V2 HTTP+SSE, Hermes Gateway WS, OpenClaw Gateway WS v4) into one
 * registry used by RelayV2WorkerDaemon and `gbrain relay worker probe|start`.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { buildEnvSecretNeedles, type RelayV2SanitizeOpts } from '../sanitize.ts';
import {
  ACP_HARNESS_SPECS,
  isRelayV2AcpHarnessId,
  probeAcpHarness,
  probeAllAcpHarnesses,
  startAcpStdioSession,
  type AcpDriverDescriptor,
  type RelayV2AcpHarnessId,
} from './acp-stdio.ts';
import {
  CLAUDE_CLI_BARE_DRIVER_ID,
  CLAUDE_CLI_DRIVER_ID,
  ClaudeCliDriver,
  probeClaudeCliDriver,
  startClaudeCliSession,
} from './claude-cli.ts';
import {
  CODEX_APP_SERVER_DRIVER_ID,
  CodexAppServerDriver,
  probeCodexAppServerDriver,
  startCodexAppServerSession,
} from './codex-app-server.ts';
import type { GatewayTransportPolicyOptions } from './gateway-transport.ts';
import {
  HERMES_GATEWAY_DRIVER_ID,
  HERMES_GATEWAY_URL_ENV_VAR,
  HermesGatewayDriver,
  probeHermesGatewayDriver,
  resolveHermesGatewayToken,
  startHermesGatewaySession,
  type HermesGatewayDriverOptions,
} from './hermes-gateway.ts';
import {
  OPENCLAW_GATEWAY_DRIVER_ID,
  OPENCLAW_GATEWAY_URL_ENV_VAR,
  OpenClawGatewayDriver,
  probeOpenClawGatewayDriver,
  resolveOpenClawToken,
  startOpenClawGatewaySession,
  type OpenClawGatewayDriverOptions,
} from './openclaw-gateway.ts';
import {
  OPENCODE_V2_DRIVER_ID,
  OPENCODE_V2_URL_ENV_VAR,
  OpenCodeV2Driver,
  probeOpenCodeV2Driver,
  resolveOpenCodeAuth,
  startOpenCodeV2Session,
  type OpenCodeV2DriverOptions,
} from './opencode-v2.ts';
import type {
  RelayV2DriverApprovalEvent,
  RelayV2DriverDescriptor,
  RelayV2DriverEmittedEvent,
  RelayV2ManagedSession,
} from './stream-helpers.ts';
import type { SessionDriverAdapter } from './types.ts';

export interface EcosystemDriversConfig {
  opencode_v2?: {
    base_url?: string;
    username?: string;
    password?: string;
    password_file?: string;
    disable_env_credential_fallback?: boolean;
    policy?: GatewayTransportPolicyOptions;
    timeout_ms?: number;
  };
  hermes_gateway?: {
    url?: string;
    token?: string;
    token_file?: string;
    disable_env_credential_fallback?: boolean;
    use_attach_cli?: boolean;
    override_bin?: string;
    policy?: GatewayTransportPolicyOptions;
    timeout_ms?: number;
  };
  openclaw_gateway?: {
    url?: string;
    token?: string;
    token_file?: string;
    disable_env_credential_fallback?: boolean;
    device_id?: string;
    private_key_pem?: string;
    private_key_file?: string;
    role?: string;
    scopes?: readonly string[];
    policy?: GatewayTransportPolicyOptions;
    timeout_ms?: number;
  };
}

export interface DriverRegistryOptions {
  env?: Record<string, string | undefined>;
  experimentalAcpV2?: boolean;
  /** Optional explicit driver_id allowlist; when non-empty, restricts probeAll and session dispatch to matching drivers. */
  allowedDrivers?: readonly string[];
  /** Enable native claude-cli driver (defaults to true unless excluded by allowedDrivers). */
  enableClaudeCli?: boolean;
  claudeBare?: boolean;
  claudeApiKeyHelper?: string;
  claudeAllowedTools?: readonly string[];
  claudeDisallowedTools?: readonly string[];
  claudeHookCommand?: string;
  approvalTimeoutMs?: number;
  enableCodexAppServer?: boolean;
  codexListenUrl?: string;
  codexPinnedSchemaHashes?: readonly string[];
  /** Ecosystem gateway drivers (OpenCode V2, Hermes Gateway, OpenClaw Gateway). */
  opencodeV2?: OpenCodeV2DriverOptions;
  hermesGateway?: HermesGatewayDriverOptions;
  openclawGateway?: OpenClawGatewayDriverOptions;
  ecosystemDrivers?: EcosystemDriversConfig;
}

export interface StartManagedSessionRequest {
  sessionId: string;
  harnessId: string;
  driverId?: string | null;
  cwd: string;
  targetId?: string;
  workspaceHandle?: string;
  leaseEpoch?: number;
  workerIncarnationId?: string;
  initialPrompt?: string;
  nativeSessionIdToLoad?: string;
  idempotencyKey?: string;
  approvalPolicy?: string;
  extraAllowedEnvKeys?: readonly string[];
  mcpPassthrough?: { sessionId: string; sessionToken: string; mcpUrl: string };
  sanitizeOpts?: RelayV2SanitizeOpts;
  beforeEmitStdout?: () => boolean;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
  onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean; transportOnly?: boolean }) => void;
}

function acpToUnifiedDescriptor(d: AcpDriverDescriptor): RelayV2DriverDescriptor {
  return {
    driver_id: d.driver_id,
    harness_id: d.harness_id,
    protocol: 'acp-stdio',
    acp_protocol_version: d.acp_protocol_version,
    protocol_version: `acp-v${d.acp_protocol_version}`,
    available: d.available,
    binary_path: d.binary_path,
    binary_source: d.binary_source,
    supports_proven_mid_turn_steer: d.supports_proven_mid_turn_steer,
    supports_queued_prompt: d.supports_queued_prompt,
    supports_interrupt_turn: true,
    supports_approvals: d.supports_approvals,
    can_enforce_approvals: false,
    supports_elicitation_form: false,
    supports_elicitation_url: false,
    supports_native_resume: d.supports_session_load,
    supports_session_load: d.supports_session_load,
    experimental_acp_v2: d.experimental_acp_v2,
    ...(d.probe_error ? { probe_error: d.probe_error } : {}),
  };
}

export class RelayV2DriverRegistry {
  private readonly opts: DriverRegistryOptions;

  constructor(opts: DriverRegistryOptions = {}) {
    this.opts = opts;
  }

  private getOpenCodeV2Options(): OpenCodeV2DriverOptions | null {
    const env = this.opts.env ?? process.env;
    const cfg = this.opts.ecosystemDrivers?.opencode_v2;
    const direct = this.opts.opencodeV2;
    const baseUrl = direct?.baseUrl ?? cfg?.base_url ?? env[OPENCODE_V2_URL_ENV_VAR]?.trim();
    if (!direct && !cfg && !baseUrl) return null;
    return {
      baseUrl,
      username: direct?.username ?? cfg?.username,
      password: direct?.password ?? cfg?.password,
      passwordFile: direct?.passwordFile ?? cfg?.password_file,
      disableEnvCredentialFallback: direct?.disableEnvCredentialFallback ?? cfg?.disable_env_credential_fallback,
      policy: direct?.policy ?? cfg?.policy,
      timeoutMs: direct?.timeoutMs ?? cfg?.timeout_ms,
      env: this.opts.env,
    };
  }

  private getHermesGatewayOptions(): HermesGatewayDriverOptions | null {
    const env = this.opts.env ?? process.env;
    const cfg = this.opts.ecosystemDrivers?.hermes_gateway;
    const direct = this.opts.hermesGateway;
    const url = direct?.url ?? cfg?.url ?? env[HERMES_GATEWAY_URL_ENV_VAR]?.trim();
    if (!direct && !cfg && !url) return null;
    return {
      url,
      token: direct?.token ?? cfg?.token,
      tokenFile: direct?.tokenFile ?? cfg?.token_file,
      disableEnvCredentialFallback: direct?.disableEnvCredentialFallback ?? cfg?.disable_env_credential_fallback,
      useAttachCli: direct?.useAttachCli ?? cfg?.use_attach_cli,
      overrideBin: direct?.overrideBin ?? cfg?.override_bin,
      policy: direct?.policy ?? cfg?.policy,
      timeoutMs: direct?.timeoutMs ?? cfg?.timeout_ms,
      approvalTimeoutMs: direct?.approvalTimeoutMs ?? this.opts.approvalTimeoutMs,
      env: this.opts.env,
    };
  }

  private getOpenClawGatewayOptions(): OpenClawGatewayDriverOptions | null {
    const env = this.opts.env ?? process.env;
    const cfg = this.opts.ecosystemDrivers?.openclaw_gateway;
    const direct = this.opts.openclawGateway;
    const url = direct?.url ?? cfg?.url ?? env[OPENCLAW_GATEWAY_URL_ENV_VAR]?.trim();
    if (!direct && !cfg && !url) return null;
    return {
      url,
      token: direct?.token ?? cfg?.token,
      tokenFile: direct?.tokenFile ?? cfg?.token_file,
      disableEnvCredentialFallback: direct?.disableEnvCredentialFallback ?? cfg?.disable_env_credential_fallback,
      deviceId: direct?.deviceId ?? cfg?.device_id,
      privateKeyPem: direct?.privateKeyPem ?? cfg?.private_key_pem,
      privateKeyFile: direct?.privateKeyFile ?? cfg?.private_key_file,
      role: direct?.role ?? cfg?.role,
      scopes: direct?.scopes ?? cfg?.scopes,
      policy: direct?.policy ?? cfg?.policy,
      timeoutMs: direct?.timeoutMs ?? cfg?.timeout_ms,
      approvalTimeoutMs: direct?.approvalTimeoutMs ?? this.opts.approvalTimeoutMs,
      env: this.opts.env,
    };
  }

  async probeAll(opts: { liveHandshake?: boolean; harnessFilter?: string } = {}): Promise<RelayV2DriverDescriptor[]> {
    const out: RelayV2DriverDescriptor[] = [];
    const filter = opts.harnessFilter;

    if (filter) {
      if (isRelayV2AcpHarnessId(filter)) {
        const acp = await probeAcpHarness(filter, {
          env: this.opts.env,
          experimentalAcpV2: this.opts.experimentalAcpV2,
          liveHandshake: opts.liveHandshake,
        });
        out.push(acpToUnifiedDescriptor(acp));
      }
    } else {
      const acpAll = await probeAllAcpHarnesses({
        env: this.opts.env,
        experimentalAcpV2: this.opts.experimentalAcpV2,
        liveHandshake: opts.liveHandshake,
      });
      for (const d of acpAll) out.push(acpToUnifiedDescriptor(d));
    }

    if (this.opts.enableClaudeCli !== false && (!filter || filter === 'claude-code')) {
      out.push(probeClaudeCliDriver({
        env: this.opts.env,
        bare: false,
        apiKeyHelper: this.opts.claudeApiKeyHelper,
      }));
      if (this.opts.claudeBare) {
        out.push(probeClaudeCliDriver({
          env: this.opts.env,
          bare: true,
          apiKeyHelper: this.opts.claudeApiKeyHelper,
        }));
      }
    }

    if (this.opts.enableCodexAppServer && (!filter || filter === 'codex')) {
      out.push(probeCodexAppServerDriver({
        enabled: true,
        env: this.opts.env,
        pinnedSchemaHashes: this.opts.codexPinnedSchemaHashes,
        verifySchema: true,
      }));
    }

    const ocOpts = this.getOpenCodeV2Options();
    if (ocOpts && (!filter || filter === 'opencode')) {
      out.push(await probeOpenCodeV2Driver({ ...ocOpts, live: opts.liveHandshake }));
    }
    const hgOpts = this.getHermesGatewayOptions();
    if (hgOpts && (!filter || filter === 'hermes')) {
      out.push(await probeHermesGatewayDriver({ ...hgOpts, live: opts.liveHandshake }));
    }
    const clawOpts = this.getOpenClawGatewayOptions();
    if (clawOpts && (!filter || filter === 'openclaw')) {
      out.push(await probeOpenClawGatewayDriver({ ...clawOpts, live: opts.liveHandshake }));
    }

    if (this.opts.allowedDrivers && this.opts.allowedDrivers.length > 0) {
      const allow = new Set(this.opts.allowedDrivers);
      return out.filter((d) => allow.has(d.driver_id));
    }

    return out;
  }

  resolveDriverId(
    harnessId: string,
    requestedDriverId: string | null | undefined,
    probed: readonly RelayV2DriverDescriptor[] = [],
  ): { ok: true; driverId: string } | { ok: false; error_code: string } {
    const allowSet =
      this.opts.allowedDrivers && this.opts.allowedDrivers.length > 0
        ? new Set(this.opts.allowedDrivers)
        : null;
    if (requestedDriverId && requestedDriverId.trim().length > 0) {
      const reqId = requestedDriverId.trim();
      if (allowSet && !allowSet.has(reqId)) {
        return { ok: false, error_code: 'driver_not_allowed' };
      }
      if (reqId === CLAUDE_CLI_DRIVER_ID) {
        return harnessId === 'claude-code' ? { ok: true, driverId: reqId } : { ok: false, error_code: 'driver_harness_mismatch' };
      }
      if (reqId === CLAUDE_CLI_BARE_DRIVER_ID) {
        if (harnessId !== 'claude-code') return { ok: false, error_code: 'driver_harness_mismatch' };
        return this.opts.claudeBare ? { ok: true, driverId: reqId } : { ok: false, error_code: 'claude_bare_disabled' };
      }
      if (reqId === CODEX_APP_SERVER_DRIVER_ID) {
        if (harnessId !== 'codex') return { ok: false, error_code: 'driver_harness_mismatch' };
        return this.opts.enableCodexAppServer ? { ok: true, driverId: reqId } : { ok: false, error_code: 'codex_app_server_disabled' };
      }
      if (reqId === OPENCODE_V2_DRIVER_ID) {
        if (harnessId !== 'opencode') return { ok: false, error_code: 'driver_harness_mismatch' };
        return this.getOpenCodeV2Options() ? { ok: true, driverId: reqId } : { ok: false, error_code: 'opencode_v2_not_configured' };
      }
      if (reqId === HERMES_GATEWAY_DRIVER_ID) {
        if (harnessId !== 'hermes') return { ok: false, error_code: 'driver_harness_mismatch' };
        return this.getHermesGatewayOptions() ? { ok: true, driverId: reqId } : { ok: false, error_code: 'hermes_gateway_not_configured' };
      }
      if (reqId === OPENCLAW_GATEWAY_DRIVER_ID) {
        if (harnessId !== 'openclaw') return { ok: false, error_code: 'driver_harness_mismatch' };
        return this.getOpenClawGatewayOptions() ? { ok: true, driverId: reqId } : { ok: false, error_code: 'openclaw_gateway_not_configured' };
      }
      if (reqId.startsWith('acp-stdio:')) {
        const sub = reqId.slice('acp-stdio:'.length);
        if (!isRelayV2AcpHarnessId(sub) || sub !== harnessId) {
          return { ok: false, error_code: 'driver_harness_mismatch' };
        }
        return { ok: true, driverId: reqId };
      }
      return { ok: false, error_code: 'unsupported_driver' };
    }

    // Prefer first available probed driver matching harnessId (ACP first for backward compat, then native).
    const avail = probed.find((d) => d.available && d.harness_id === harnessId);
    if (avail && (!allowSet || allowSet.has(avail.driver_id))) return { ok: true, driverId: avail.driver_id };
    if (isRelayV2AcpHarnessId(harnessId)) {
      const acpId = ACP_HARNESS_SPECS[harnessId].driver_id;
      if (allowSet && !allowSet.has(acpId)) return { ok: false, error_code: 'driver_not_allowed' };
      return { ok: true, driverId: acpId };
    }
    return { ok: false, error_code: 'unsupported_harness' };
  }

  /** Logins GBrain itself uses on this machine: the worker's gateway passwords and tokens, and the keys and logins in GBrain's own files. Every session on the worker blocks them. */
  private hostSecrets(): string[] {
    const out: string[] = [];
    const collect = (read: () => readonly (string | null)[]): void => {
      try {
        for (const value of read()) if (value) out.push(value);
      } catch { // silent-read-ok: a gateway's own start reports its unreadable secret file; a missing GBrain file holds no logins
      }
    };
    const openCode = this.getOpenCodeV2Options();
    const hermes = this.getHermesGatewayOptions();
    const openClaw = this.getOpenClawGatewayOptions();
    if (openCode) collect(() => resolveOpenCodeAuth(openCode).secretNeedles);
    if (hermes) collect(() => [resolveHermesGatewayToken(hermes)]);
    if (openClaw) collect(() => [resolveOpenClawToken(openClaw)]);
    const env = this.opts.env ?? process.env;
    const gbrainFile = (name: string): string => readFileSync(join(env.GBRAIN_HOME?.trim() || env.HOME || homedir(), '.gbrain', name), 'utf8');
    for (const name of ['config.json', 'credentials.json', 'mounts.json']) {
      collect(() => {
        const fields: Record<string, string> = {};
        let n = 0;
        JSON.parse(gbrainFile(name), (key, value) => {
          if (typeof value === 'string') fields[value.includes('://') ? `${n++}_URL` : `${n++}_${key}`] = value;
          return value;
        });
        return buildEnvSecretNeedles(fields);
      });
    }
    collect(() => buildEnvSecretNeedles(Object.fromEntries([...gbrainFile('env').matchAll(/^\s*(?:export\s+)?(\w+)=(["']?)(.*?)\2\s*$/gm)].map(m => [m[1]!, m[3]!]))));
    return out;
  }

  async startManagedSession(
    request: StartManagedSessionRequest,
    probed: readonly RelayV2DriverDescriptor[] = [],
  ): Promise<RelayV2ManagedSession> {
    const req: StartManagedSessionRequest = {
      ...request,
      sanitizeOpts: {
        ...request.sanitizeOpts,
        allowedWorkspaceRoots: request.sanitizeOpts?.allowedWorkspaceRoots ?? [request.cwd],
        extraNeedles: [...(request.sanitizeOpts?.extraNeedles ?? []), ...this.hostSecrets()],
      },
    };
    const resolved = this.resolveDriverId(req.harnessId, req.driverId, probed);
    if (!resolved.ok) {
      throw new Error(resolved.error_code);
    }

    if (resolved.driverId === CLAUDE_CLI_DRIVER_ID || resolved.driverId === CLAUDE_CLI_BARE_DRIVER_ID) {
      const bare = resolved.driverId === CLAUDE_CLI_BARE_DRIVER_ID;
      return await startClaudeCliSession({
        sessionId: req.sessionId,
        cwd: req.cwd,
        targetId: req.targetId,
        workspaceHandle: req.workspaceHandle,
        leaseEpoch: req.leaseEpoch,
        workerIncarnationId: req.workerIncarnationId,
        initialPrompt: req.initialPrompt,
        nativeSessionIdToLoad: req.nativeSessionIdToLoad,
        bare,
        apiKeyHelper: this.opts.claudeApiKeyHelper,
        allowedTools: this.opts.claudeAllowedTools,
        disallowedTools: this.opts.claudeDisallowedTools,
        hookCommand: this.opts.claudeHookCommand,
        hookTimeoutMs: this.opts.approvalTimeoutMs,
        env: this.opts.env,
        extraAllowedEnvKeys: req.extraAllowedEnvKeys,
        mcpPassthrough: req.mcpPassthrough,
        sanitizeOpts: req.sanitizeOpts,
        beforeEmitStdout: req.beforeEmitStdout,
        onEvent: req.onEvent,
        onApprovalRequest: req.onApprovalRequest,
        onExit: req.onExit,
      });
    }

    if (resolved.driverId === CODEX_APP_SERVER_DRIVER_ID) {
      return await startCodexAppServerSession({
        sessionId: req.sessionId,
        cwd: req.cwd,
        enabled: Boolean(this.opts.enableCodexAppServer),
        targetId: req.targetId,
        workspaceHandle: req.workspaceHandle,
        leaseEpoch: req.leaseEpoch,
        workerIncarnationId: req.workerIncarnationId,
        initialPrompt: req.initialPrompt,
        nativeSessionIdToLoad: req.nativeSessionIdToLoad,
        approvalPolicy: req.approvalPolicy,
        listenUrl: this.opts.codexListenUrl,
        pinnedSchemaHashes: this.opts.codexPinnedSchemaHashes,
        approvalTimeoutMs: this.opts.approvalTimeoutMs,
        env: this.opts.env,
        extraAllowedEnvKeys: req.extraAllowedEnvKeys,
        mcpPassthrough: req.mcpPassthrough,
        sanitizeOpts: req.sanitizeOpts,
        beforeEmitStdout: req.beforeEmitStdout,
        onEvent: req.onEvent,
        onApprovalRequest: req.onApprovalRequest,
        onApprovalConflict: req.onApprovalConflict,
        onExit: req.onExit,
      });
    }

    if (resolved.driverId === OPENCODE_V2_DRIVER_ID) {
      if (req.mcpPassthrough) throw new Error('mcp_passthrough_unsupported_on_gateway_driver');
      const ocOpts = this.getOpenCodeV2Options();
      if (!ocOpts) throw new Error('opencode_v2_not_configured');
      return await startOpenCodeV2Session({
        ...ocOpts,
        sessionId: req.sessionId,
        cwd: req.cwd,
        initialPrompt: req.initialPrompt,
        nativeSessionIdToLoad: req.nativeSessionIdToLoad,
        idempotencyKey: req.idempotencyKey ?? 'oc_create_' + req.sessionId,
        sanitizeOpts: req.sanitizeOpts,
        beforeEmitStdout: req.beforeEmitStdout,
        onEvent: req.onEvent,
        onExit: req.onExit,
      });
    }

    if (resolved.driverId === HERMES_GATEWAY_DRIVER_ID) {
      if (req.mcpPassthrough) throw new Error('mcp_passthrough_unsupported_on_gateway_driver');
      const hgOpts = this.getHermesGatewayOptions();
      if (!hgOpts) throw new Error('hermes_gateway_not_configured');
      return await startHermesGatewaySession({
        ...hgOpts,
        sessionId: req.sessionId,
        cwd: req.cwd,
        targetId: req.targetId,
        workspaceHandle: req.workspaceHandle,
        leaseEpoch: req.leaseEpoch,
        workerIncarnationId: req.workerIncarnationId,
        initialPrompt: req.initialPrompt,
        nativeSessionIdToLoad: req.nativeSessionIdToLoad,
        idempotencyKey: req.idempotencyKey ?? 'hgw_create_' + req.sessionId,
        extraAllowedEnvKeys: req.extraAllowedEnvKeys,
        sanitizeOpts: req.sanitizeOpts,
        beforeEmitStdout: req.beforeEmitStdout,
        onEvent: req.onEvent,
        onApprovalRequest: req.onApprovalRequest,
        onApprovalConflict: req.onApprovalConflict,
        onExit: req.onExit,
      });
    }

    if (resolved.driverId === OPENCLAW_GATEWAY_DRIVER_ID) {
      if (req.mcpPassthrough) throw new Error('mcp_passthrough_unsupported_on_gateway_driver');
      const clawOpts = this.getOpenClawGatewayOptions();
      if (!clawOpts) throw new Error('openclaw_gateway_not_configured');
      return await startOpenClawGatewaySession({
        ...clawOpts,
        sessionId: req.sessionId,
        cwd: req.cwd,
        targetId: req.targetId,
        workspaceHandle: req.workspaceHandle,
        leaseEpoch: req.leaseEpoch,
        workerIncarnationId: req.workerIncarnationId,
        initialPrompt: req.initialPrompt,
        nativeSessionIdToLoad: req.nativeSessionIdToLoad,
        idempotencyKey: req.idempotencyKey ?? 'ocgw_create_' + req.sessionId,
        sanitizeOpts: req.sanitizeOpts,
        beforeEmitStdout: req.beforeEmitStdout,
        onEvent: req.onEvent,
        onApprovalRequest: req.onApprovalRequest,
        onApprovalConflict: req.onApprovalConflict,
        onExit: req.onExit,
      });
    }

    const harnessId = req.harnessId as RelayV2AcpHarnessId;
    return await startAcpStdioSession({
      sessionId: req.sessionId,
      harnessId,
      cwd: req.cwd,
      initialPrompt: req.initialPrompt,
      nativeSessionIdToLoad: req.nativeSessionIdToLoad,
      experimentalAcpV2: this.opts.experimentalAcpV2,
      env: this.opts.env,
      extraAllowedEnvKeys: req.extraAllowedEnvKeys,
      mcpPassthrough: req.mcpPassthrough,
      sanitizeOpts: req.sanitizeOpts,
      beforeEmitStdout: req.beforeEmitStdout,
      onEvent: req.onEvent,
      onApprovalRequest: req.onApprovalRequest,
      onExit: req.onExit,
    });
  }

  createDriverAdapter(driverId: string, opts: { targetId?: string } = {}): SessionDriverAdapter | null {
    if (driverId === CLAUDE_CLI_DRIVER_ID || driverId === CLAUDE_CLI_BARE_DRIVER_ID) {
      return new ClaudeCliDriver({
        bare: driverId === CLAUDE_CLI_BARE_DRIVER_ID,
        apiKeyHelper: this.opts.claudeApiKeyHelper,
        allowedTools: this.opts.claudeAllowedTools,
        disallowedTools: this.opts.claudeDisallowedTools,
        hookCommand: this.opts.claudeHookCommand,
        hookTimeoutMs: this.opts.approvalTimeoutMs,
        env: this.opts.env,
        targetId: opts.targetId,
      });
    }
    if (driverId === CODEX_APP_SERVER_DRIVER_ID) {
      return new CodexAppServerDriver({
        enabled: Boolean(this.opts.enableCodexAppServer),
        listenUrl: this.opts.codexListenUrl,
        pinnedSchemaHashes: this.opts.codexPinnedSchemaHashes,
        approvalTimeoutMs: this.opts.approvalTimeoutMs,
        env: this.opts.env,
        targetId: opts.targetId,
      });
    }
    if (driverId === OPENCODE_V2_DRIVER_ID) {
      return new OpenCodeV2Driver(this.getOpenCodeV2Options() ?? { env: this.opts.env });
    }
    if (driverId === HERMES_GATEWAY_DRIVER_ID) {
      return new HermesGatewayDriver(this.getHermesGatewayOptions() ?? { env: this.opts.env, approvalTimeoutMs: this.opts.approvalTimeoutMs });
    }
    if (driverId === OPENCLAW_GATEWAY_DRIVER_ID) {
      return new OpenClawGatewayDriver(this.getOpenClawGatewayOptions() ?? { env: this.opts.env, approvalTimeoutMs: this.opts.approvalTimeoutMs });
    }
    return null;
  }
}
