/**
 * Unified southbound DriverRegistry for GBrain Agent Relay v2.
 *
 * Wires all 7 ACP stdio drivers, zero-dep ClaudeCliDriver (default + optional
 * `--bare` profile), and flag-gated CodexAppServerDriver into one registry used
 * by RelayV2WorkerDaemon and `gbrain relay worker probe|start`.
 *
 * Strictly engine-free; zero imports from src/relay/** or external npm deps.
 */
import type { RelayV2SanitizeOpts } from '../sanitize.ts';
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
import type {
  RelayV2DriverApprovalEvent,
  RelayV2DriverDescriptor,
  RelayV2DriverEmittedEvent,
  RelayV2ManagedSession,
} from './stream-helpers.ts';
import type { SessionDriverAdapter } from './types.ts';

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
  approvalPolicy?: string;
  extraAllowedEnvKeys?: readonly string[];
  mcpPassthrough?: { sessionId: string; sessionToken: string; mcpUrl: string };
  sanitizeOpts?: RelayV2SanitizeOpts;
  beforeEmitStdout?: () => boolean;
  onEvent: (event: RelayV2DriverEmittedEvent) => void;
  onApprovalRequest?: (req: RelayV2DriverApprovalEvent) => void;
  onApprovalConflict?: (info: { native_request_id: string; reason: string }) => void;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; fenced: boolean }) => void;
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

  async startManagedSession(
    req: StartManagedSessionRequest,
    probed: readonly RelayV2DriverDescriptor[] = [],
  ): Promise<RelayV2ManagedSession> {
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
    return null;
  }
}
