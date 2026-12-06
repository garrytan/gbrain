#!/usr/bin/env bun
/**
 * Eval hygiene gates aligned with R149 and R44 (GST-5402).
 *
 * Three fail-closed eval-integrity gates:
 *
 *   1. Memory-probe pre-warm gate (`runMemoryProbeGate` / `assertMemoryProbeReady`):
 *      Verifies the gbrain MCP server or daemon responds cleanly before timed
 *      turns start so attach/cold-start latency is never measured as retrieval
 *      failure. Fails closed on timeout, protocol error, unhealthy response,
 *      missing required tools, or missing corpus sentinel.
 *
 *   2. CLI-blocking in no-gbrain control arms (`createNoGbrainCliGuard`,
 *      `auditControlArmCommand`, `auditControlArmToolCall`,
 *      `auditControlArmTranscript`):
 *      Blocks accidental `gbrain` CLI or MCP invocation in no-gbrain control
 *      arms via a sanitized PATH shim directory, PreToolUse hook, synchronous
 *      command/tool guard, and post-hoc transcript auditor, while explicitly
 *      preserving the honest `grep+read` baseline (R44).
 *
 *   3. Harness split enforcement (`validateHarnessSplit` / `assertHarnessSplit`):
 *      Explicit typed and runtime run-mode guard keeping `ab-new-vs-baseline`
 *      (both arms gbrain-on, isolating a retrieval PR) strictly separate from
 *      `with-vs-without` adoption runs.
 *
 * Pure local hygiene module: makes zero paid API or network calls.
 */
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  GBRAIN_LOOKUP_VERBS,
  GBRAIN_WRITE_VERBS,
  isGbrainMcpServer,
  parseStreamJsonTranscript,
  parseToolNamespace,
} from './transcript-context-metrics.ts';

export const EVAL_HYGIENE_SCHEMA = 'gbrain-evals/eval-hygiene/v1' as const;

export type EvalHygieneErrorCode =
  | 'PROBE_TIMEOUT'
  | 'PROBE_ERROR'
  | 'PROBE_UNHEALTHY'
  | 'PROBE_MISSING_TOOLS'
  | 'PROBE_MISSING_SENTINEL'
  | 'PROBE_EPHEMERAL_NOT_WARMED'
  | 'PROBE_DISALLOWED_TOOL'
  | 'INVALID_PROBE_CONFIG'
  | 'INVALID_BINARY_NAME'
  | 'CLI_BLOCKED_IN_CONTROL_ARM'
  | 'TOOL_BLOCKED_IN_CONTROL_ARM'
  | 'CONTROL_ARM_CONTAMINATED'
  | 'BASELINE_TOOLS_UNAVAILABLE'
  | 'HARNESS_SPLIT_VIOLATION';

export class EvalHygieneError extends Error {
  constructor(
    readonly code: EvalHygieneErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'EvalHygieneError';
  }
}

// ─── Gate 1: Memory-Probe Pre-Warm Gate ──────────────────────────────

export type MemoryProbeKind = 'mcp-stdio' | 'http-daemon' | 'cli' | 'custom';

/**
 * Read-only, provider-free MCP tool verbs permitted during zero-spend warm-up
 * probes. Explicitly excludes LLM/embedding-backed tools such as `synthesize`,
 * `query`, `search`, and any mutating write tools.
 */
export const ZERO_SPEND_PROBE_TOOLS = new Set([
  'whoami',
  'health',
  'status',
  'ping',
  'list_pages',
  'listpages',
  'list_skills',
  'listskills',
  'list_link_sources',
  'listlinksources',
  'get_ingest_log',
  'getingestlog',
  'get_page',
  'getpage',
  'resolve_slugs',
  'resolveslugs',
  'get_backlinks',
  'getbacklinks',
  'traverse_graph',
  'traversegraph',
  'entity',
  'entity_timeline',
  'entitytimeline',
  'find_conflicts',
  'findconflicts',
  'get_recent_salience',
  'getrecentsalience',
  'find_anomalies',
  'findanomalies',
  'code_status',
  'codestatus',
  'code_files',
  'codefiles',
]);

export const PROBE_STRIPPED_PROVIDER_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'VOYAGE_API_KEY',
  'EXA_API_KEY',
  'PARTICLE_API_KEY',
  'XAI_API_KEY',
  'COHERE_API_KEY',
  'OPENROUTER_API_KEY',
  'AGENTRUN_API_KEY',
] as const;

export function isZeroSpendProbeTool(toolName: string): boolean {
  const { verb } = parseToolNamespace(toolName);
  return ZERO_SPEND_PROBE_TOOLS.has(verb);
}

function buildProbeEnv(
  overrideEnv: NodeJS.ProcessEnv | Record<string, string> | undefined,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...process.env, ...(overrideEnv ?? {}) };
  for (const key of PROBE_STRIPPED_PROVIDER_KEYS) {
    delete out[key];
  }
  return out;
}

/** Strips userinfo, query string, and fragment before recording a URL in probe errors or reports. */
export function redactUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/i, '$1').replace(/[?#].*$/, '');
  }
}

/**
 * Redacts embedded URLs (query/userinfo), raw query-param/userinfo secrets from
 * the probe URL, supplied HTTP header credential values, and inline Bearer/Basic
 * credentials before text can enter failure reasons or published reports.
 */
function redactSecretsFromProbeText(
  text: string,
  sourceUrl?: string,
  headers?: Record<string, string>,
): string {
  let out = text
    .replace(/https?:\/\/[^\s'")<>]+/gi, m => redactUrlForLog(m))
    .replace(/postgres(?:ql)?:\/\/[^\s'")<>]+/gi, m => redactUrlForLog(m))
    .replace(/\b(Bearer|Basic|ApiKey|Token)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 [REDACTED]');
  const secrets: string[] = [];
  if (sourceUrl) {
    try {
      const u = new URL(sourceUrl);
      if (u.password && u.password.length >= 3) secrets.push(u.password);
      for (const [, v] of u.searchParams.entries()) {
        if (v.length >= 3) secrets.push(v);
      }
    } catch {
      // ignore unparseable URL
    }
  }
  if (headers) {
    for (const [k, rawVal] of Object.entries(headers)) {
      if (typeof rawVal !== 'string') continue;
      const val = rawVal.trim();
      const sensitiveKey = /(?:auth|token|key|secret|cookie|session|pass)/i.test(k);
      if (val.length >= 4 && (sensitiveKey || val.length >= 8)) {
        secrets.push(val);
        const parts = val.split(/\s+/);
        for (const p of parts) {
          if (p.length >= 4 && !/^(?:Bearer|Basic|ApiKey|Token)$/i.test(p)) secrets.push(p);
        }
      }
    }
  }
  for (const sec of secrets.sort((a, b) => b.length - a.length)) {
    out = out.split(sec).join('[REDACTED]');
  }
  return out;
}

const AFFIRMATIVE_HEALTH_STATUSES = new Set(['ok', 'healthy', 'ready', 'up', 'running', 'alive', 'pass', 'passed']);
const NEGATIVE_HEALTH_STATUSES = new Set(['error', 'err', 'unhealthy', 'down', 'degraded', 'fail', 'failed', 'cold', 'starting', 'initializing']);
const EXACT_AFFIRMATIVE_PLAINTEXT_RE = /^(?:(?:status|health)\s*[:=]\s*)?(?:ok|healthy|ready|alive|pong|running)[!.\s]*$/i;

/**
 * Validates HTTP or CLI health output consistently across transports: rejects
 * HTML pages, `{ ok: false }`, `{ ready: false }`, `{ healthy: false }`,
 * negative status strings, and unrecognized payloads, while extracting `tools`
 * and `version` when present.
 */
export function validateAffirmativeHealthPayload(
  text: string,
  opts: { contentType?: string; requireJson?: boolean } = {},
): { ok: boolean; server_version: string | null; advertised_tools?: string[]; error?: string } {
  const trimmed = text.trim();
  const ct = (opts.contentType ?? '').toLowerCase();

  if (ct.includes('text/html') || /^<(?:!doctype\s+html|html\b|head\b|body\b|script\b|div\b)/i.test(trimmed)) {
    return { ok: false, server_version: null, error: 'health probe received HTML instead of an affirmative health payload' };
  }

  const looksJson = opts.requireJson || trimmed.startsWith('{') || trimmed.startsWith('[');
  if (looksJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        server_version: null,
        error: `invalid health JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, server_version: null, error: 'health JSON payload must be an object' };
    }
    const obj = parsed as Record<string, unknown>;
    const rawTools = Array.isArray(obj.tools)
      ? obj.tools
      : Array.isArray(obj.available_tools)
        ? obj.available_tools
        : undefined;
    const tools = rawTools
      ? rawTools
        .map(t => (typeof t === 'string' ? t : typeof (t as Record<string, unknown>)?.name === 'string' ? String((t as Record<string, unknown>).name) : ''))
        .filter(Boolean)
      : undefined;
    const version = typeof obj.version === 'string'
      ? obj.version
      : typeof obj.server_version === 'string'
        ? obj.server_version
        : null;

    if (obj.ok === false || obj.ready === false || obj.healthy === false) {
      return {
        ok: false,
        server_version: version,
        advertised_tools: tools,
        error: typeof obj.error === 'string' ? obj.error : 'health JSON explicitly reported unhealthy/not ready',
      };
    }
    if (obj.error) {
      return {
        ok: false,
        server_version: version,
        advertised_tools: tools,
        error: typeof obj.error === 'string' ? obj.error : JSON.stringify(obj.error),
      };
    }
    if (typeof obj.status === 'string') {
      const st = obj.status.trim().toLowerCase();
      if (AFFIRMATIVE_HEALTH_STATUSES.has(st)) {
        return { ok: true, server_version: version, advertised_tools: tools };
      }
      return {
        ok: false,
        server_version: version,
        advertised_tools: tools,
        error: `health JSON reported non-affirmative status="${st || 'empty'}"`,
      };
    }
    if (obj.ok === true || obj.ready === true || obj.healthy === true) {
      return { ok: true, server_version: version, advertised_tools: tools };
    }
    if (tools && tools.length > 0) {
      return { ok: true, server_version: version, advertised_tools: tools };
    }
    return {
      ok: false,
      server_version: version,
      advertised_tools: tools,
      error: 'health JSON lacked an affirmative ok/ready/healthy/status/tools field',
    };
  }

  if (!trimmed) {
    return { ok: false, server_version: null, error: 'empty health response body' };
  }
  if (trimmed.length <= 128 && EXACT_AFFIRMATIVE_PLAINTEXT_RE.test(trimmed)) {
    return { ok: true, server_version: null };
  }
  return { ok: false, server_version: null, error: `unrecognized non-JSON health response: ${trimmed.slice(0, 120)}` };
}

/**
 * Namespace-safe required-tool matcher. Never permits a tool from an unrelated
 * MCP server (e.g., `mcp__files__search`) to satisfy `mcp__gbrain__search` or
 * a bare gbrain requirement.
 */
export function matchesRequiredTool(required: string, advertisedTools: readonly string[]): boolean {
  const reqNorm = required.trim().toLowerCase();
  if (!reqNorm) return true;
  const reqParsed = parseToolNamespace(reqNorm);

  for (const adv of advertisedTools) {
    const advNorm = adv.trim().toLowerCase();
    if (!advNorm) continue;
    if (advNorm === reqNorm) return true;

    const advParsed = parseToolNamespace(advNorm);
    if (advParsed.verb !== reqParsed.verb) continue;

    if (reqParsed.server !== null) {
      if (advParsed.server === reqParsed.server) return true;
      if (isGbrainMcpServer(reqParsed.server) && (advParsed.server === null || isGbrainMcpServer(advParsed.server))) {
        return true;
      }
      continue;
    }

    // Bare requirement (e.g., "query"): matches bare tools or gbrain-namespaced tools, never another MCP server.
    if (advParsed.server === null || isGbrainMcpServer(advParsed.server)) {
      return true;
    }
  }
  return false;
}

export interface MemoryProbeResponse {
  ok: boolean;
  ready?: boolean;
  /**
   * True when the probe warms the actual live session or shared daemon that
   * timed turns reuse; false when the probe tears down a throwaway child process.
   */
  warms_agent_process?: boolean;
  server_version?: string | null;
  advertised_tools?: readonly string[];
  response_text?: string;
  error?: string;
  error_code?: Exclude<MemoryProbeStatusCode, 'OK'>;
  /** Optional cleanup hook invoked when runMemoryProbeGate rejects a probe response (e.g. missing tools/sentinel). */
  onCleanup?: () => void;
  meta?: Record<string, unknown>;
}

export type MemoryProbeFn = (signal: AbortSignal) => Promise<MemoryProbeResponse>;

export interface MemoryProbeOptions {
  probe: MemoryProbeFn;
  probeKind?: MemoryProbeKind;
  /** Per-attempt timeout in milliseconds. Default 10_000. Must be finite > 0. */
  timeoutMs?: number;
  /** Maximum attempts before failing closed. Default 1. Must be integer >= 1. */
  maxAttempts?: number;
  /** Delay between retry attempts in milliseconds. Default 250. Must be finite >= 0. */
  retryDelayMs?: number;
  /** Overall wall-clock cap across all attempts in milliseconds. */
  totalTimeoutMs?: number;
  /** Tools that must appear in `advertised_tools` for the probe to pass. */
  requiredTools?: readonly string[];
  /** Substring that must appear in `response_text` (e.g., a known corpus sentinel). */
  expectedSentinel?: string;
  /** Minimum UTF-8 bytes required in `response_text`. */
  minResponseBytes?: number;
  /**
   * Permit an ephemeral availability-only probe (`warms_agent_process: false`)
   * to pass (default false: fails closed unless a live session or shared daemon
   * is warmed). Even when true, `warmed` stays `false` when the process was not warmed.
   */
  allowAvailabilityOnly?: boolean;
  /** Injectable clock for deterministic testing (ms since epoch). */
  now?: () => number;
}

export type MemoryProbeStatusCode =
  | 'OK'
  | 'PROBE_TIMEOUT'
  | 'PROBE_ERROR'
  | 'PROBE_UNHEALTHY'
  | 'PROBE_MISSING_TOOLS'
  | 'PROBE_MISSING_SENTINEL'
  | 'PROBE_EPHEMERAL_NOT_WARMED'
  | 'PROBE_DISALLOWED_TOOL'
  | 'INVALID_PROBE_CONFIG';

export interface MemoryProbeResult {
  passed: boolean;
  warmed: boolean;
  warms_agent_process: boolean;
  code: MemoryProbeStatusCode;
  reason: string;
  probe_kind: MemoryProbeKind;
  attempts: number;
  elapsed_ms: number;
  server_version: string | null;
  advertised_tools: string[];
  missing_tools: string[];
  checked_at: string;
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolveTimer => {
    setTimeout(resolveTimer, ms);
  });
}

async function runSingleProbeAttempt(
  probe: MemoryProbeFn,
  timeoutMs: number,
): Promise<{ timedOut: boolean; response?: MemoryProbeResponse; error?: string }> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const probePromise = Promise.resolve().then(() => probe(controller.signal));
  // Ensure late rejections after a timeout never leak as unhandled promise rejections.
  probePromise.catch(() => {});

  const timeoutPromise = new Promise<'__timeout__'>(resolveTimeout => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`memory probe timed out after ${timeoutMs}ms`));
      resolveTimeout('__timeout__');
    }, timeoutMs);
  });

  try {
    const winner = await Promise.race([probePromise, timeoutPromise]);
    if (winner === '__timeout__' || timedOut) {
      return { timedOut: true, error: `memory probe timed out after ${timeoutMs}ms` };
    }
    return { timedOut: false, response: winner };
  } catch (err) {
    if (timedOut || controller.signal.aborted) {
      return { timedOut: true, error: `memory probe aborted after ${timeoutMs}ms` };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { timedOut: false, error: msg };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Verifies gbrain MCP/daemon responds cleanly before timed eval turns begin.
 * Always fails closed on timeout, thrown errors, unhealthy status, or missing
 * required tools / sentinel.
 */
export async function runMemoryProbeGate(options: MemoryProbeOptions): Promise<MemoryProbeResult> {
  const now = options.now ?? (() => Date.now());
  const startedAt = now();
  const probeKind: MemoryProbeKind = options.probeKind ?? 'custom';
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxAttempts = options.maxAttempts ?? 1;
  const retryDelayMs = options.retryDelayMs ?? 250;
  const defaultTotal = timeoutMs * Math.max(1, maxAttempts) + retryDelayMs * Math.max(0, maxAttempts - 1);
  const totalTimeoutMs = options.totalTimeoutMs ?? defaultTotal;
  const requiredTools = [...(options.requiredTools ?? [])];

  const makeFail = (
    code: Exclude<MemoryProbeStatusCode, 'OK'>,
    reason: string,
    attempts: number,
    extra: Partial<Pick<MemoryProbeResult, 'server_version' | 'advertised_tools' | 'missing_tools' | 'warms_agent_process'>> = {},
  ): MemoryProbeResult => ({
    passed: false,
    warmed: false,
    warms_agent_process: extra.warms_agent_process ?? false,
    code,
    reason,
    probe_kind: probeKind,
    attempts,
    elapsed_ms: Math.max(0, now() - startedAt),
    server_version: extra.server_version ?? null,
    advertised_tools: extra.advertised_tools ?? [],
    missing_tools: extra.missing_tools ?? [],
    checked_at: new Date(now()).toISOString(),
  });

  if (typeof options.probe !== 'function') {
    return makeFail('INVALID_PROBE_CONFIG', 'probe must be a function', 0);
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return makeFail('INVALID_PROBE_CONFIG', `timeoutMs must be finite > 0 (got ${timeoutMs})`, 0);
  }
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    return makeFail('INVALID_PROBE_CONFIG', `maxAttempts must be an integer >= 1 (got ${maxAttempts})`, 0);
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    return makeFail('INVALID_PROBE_CONFIG', `retryDelayMs must be finite >= 0 (got ${retryDelayMs})`, 0);
  }
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs <= 0) {
    return makeFail('INVALID_PROBE_CONFIG', `totalTimeoutMs must be finite > 0 (got ${totalTimeoutMs})`, 0);
  }

  let lastFailure: MemoryProbeResult | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const elapsed = Math.max(0, now() - startedAt);
    const remaining = totalTimeoutMs - elapsed;
    if (remaining <= 0) {
      return lastFailure ?? makeFail('PROBE_TIMEOUT', `memory probe exceeded totalTimeoutMs (${totalTimeoutMs}ms)`, attempt - 1);
    }

    const attemptBudget = Math.min(timeoutMs, remaining);
    const outcome = await runSingleProbeAttempt(options.probe, attemptBudget);

    if (outcome.timedOut) {
      lastFailure = makeFail('PROBE_TIMEOUT', outcome.error ?? `memory probe timed out on attempt ${attempt}`, attempt);
    } else if (outcome.error !== undefined) {
      lastFailure = makeFail('PROBE_ERROR', `memory probe threw on attempt ${attempt}: ${outcome.error}`, attempt);
    } else if (!outcome.response || typeof outcome.response !== 'object') {
      lastFailure = makeFail('PROBE_UNHEALTHY', 'memory probe returned an empty or non-object response', attempt);
    } else {
      const resp = outcome.response;
      const advertised = Array.isArray(resp.advertised_tools) ? resp.advertised_tools.map(String) : [];
      const serverVersion = typeof resp.server_version === 'string' && resp.server_version.length > 0
        ? resp.server_version
        : null;

      const warmsAgentProcess = resp.warms_agent_process === true;
      if (resp.ok !== true || resp.ready === false || (typeof resp.error === 'string' && resp.error.trim().length > 0)) {
        const detail = resp.error ? `: ${resp.error}` : '';
        const errCode = resp.error_code ?? 'PROBE_UNHEALTHY';
        lastFailure = makeFail(errCode, `memory probe reported unhealthy/not-ready state${detail}`, attempt, {
          server_version: serverVersion,
          advertised_tools: advertised,
          warms_agent_process: warmsAgentProcess,
        });
        if (errCode === 'PROBE_DISALLOWED_TOOL') {
          return lastFailure;
        }
      } else {
        const missingTools = requiredTools.filter(req => !matchesRequiredTool(req, advertised));

        const failAndCleanup = (
          code: Exclude<MemoryProbeStatusCode, 'OK'>,
          reason: string,
          extra: Partial<Pick<MemoryProbeResult, 'server_version' | 'advertised_tools' | 'missing_tools' | 'warms_agent_process'>> = {},
        ) => {
          try { resp.onCleanup?.(); } catch { /* ignore */ }
          return makeFail(code, reason, attempt, extra);
        };

        if (missingTools.length > 0) {
          lastFailure = failAndCleanup(
            'PROBE_MISSING_TOOLS',
            `memory probe missing required tool(s): ${missingTools.join(', ')}`,
            {
              server_version: serverVersion,
              advertised_tools: advertised,
              missing_tools: missingTools,
              warms_agent_process: warmsAgentProcess,
            },
          );
        } else {
          const text = typeof resp.response_text === 'string' ? resp.response_text : '';
          if (options.expectedSentinel && !text.includes(options.expectedSentinel)) {
            lastFailure = failAndCleanup(
              'PROBE_MISSING_SENTINEL',
              `memory probe response missing expected sentinel "${options.expectedSentinel}"`,
              {
                server_version: serverVersion,
                advertised_tools: advertised,
                warms_agent_process: warmsAgentProcess,
              },
            );
          } else if (
            typeof options.minResponseBytes === 'number'
            && options.minResponseBytes > 0
            && Buffer.byteLength(text, 'utf8') < options.minResponseBytes
          ) {
            lastFailure = failAndCleanup(
              'PROBE_UNHEALTHY',
              `memory probe response too short (${Buffer.byteLength(text, 'utf8')}B < ${options.minResponseBytes}B)`,
              {
                server_version: serverVersion,
                advertised_tools: advertised,
                warms_agent_process: warmsAgentProcess,
              },
            );
          } else if (!warmsAgentProcess && !options.allowAvailabilityOnly) {
            return failAndCleanup(
              'PROBE_EPHEMERAL_NOT_WARMED',
              'ephemeral stdio probe verified availability in a killed subprocess and does not warm the agent session (use createLiveMcpStdioSession, createHttpDaemonProbe, or pass allowAvailabilityOnly: true)',
              {
                server_version: serverVersion,
                advertised_tools: advertised,
                warms_agent_process: false,
              },
            );
          } else {
            return {
              passed: true,
              warmed: warmsAgentProcess,
              warms_agent_process: warmsAgentProcess,
              code: 'OK',
              reason: warmsAgentProcess
                ? `memory probe succeeded and warmed live target in ${Math.max(0, now() - startedAt)}ms (attempt ${attempt}/${maxAttempts})`
                : `availability-only probe succeeded (process not retained/warmed) in ${Math.max(0, now() - startedAt)}ms (attempt ${attempt}/${maxAttempts})`,
              probe_kind: probeKind,
              attempts: attempt,
              elapsed_ms: Math.max(0, now() - startedAt),
              server_version: serverVersion,
              advertised_tools: advertised,
              missing_tools: [],
              checked_at: new Date(now()).toISOString(),
            };
          }
        }
      }
    }

    if (attempt < maxAttempts && retryDelayMs > 0) {
      const remAfter = totalTimeoutMs - Math.max(0, now() - startedAt);
      if (remAfter <= 0) break;
      await sleepMs(Math.min(retryDelayMs, remAfter));
    }
  }

  return lastFailure ?? makeFail('PROBE_UNHEALTHY', 'memory probe failed', maxAttempts);
}

/** Fail-closed wrapper around `runMemoryProbeGate`: throws `EvalHygieneError` unless ready. */
export async function assertMemoryProbeReady(options: MemoryProbeOptions): Promise<MemoryProbeResult> {
  const result = await runMemoryProbeGate(options);
  if (!result.passed) {
    throw new EvalHygieneError(
      result.code === 'OK' ? 'PROBE_UNHEALTHY' : result.code,
      `Memory-probe pre-warm gate failed (${result.code}): ${result.reason}`,
      { result },
    );
  }
  return result;
}

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
]);

export interface McpStdioProbeConfig {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  /**
   * Optional zero-spend read-only tool to execute after `tools/list`
   * (strictly constrained to `ZERO_SPEND_PROBE_TOOLS`; provider keys are always
   * stripped from spawned probe environments so warm-up never incurs paid spend).
   */
  probeToolCall?: { name: string; arguments?: Record<string, unknown> };
  maxBufferBytes?: number;
}

function validateProbeToolBeforeDispatch(config: McpStdioProbeConfig): string | null {
  if (!config.probeToolCall) return null;
  if (!isZeroSpendProbeTool(config.probeToolCall.name)) {
    return `probeToolCall "${config.probeToolCall.name}" is not in ZERO_SPEND_PROBE_TOOLS; refusing potentially paid or mutating dispatch during warm-up (use list_pages, whoami, code_status, or get_page)`;
  }
  return null;
}

function validateJsonRpcEnvelope(msg: Record<string, unknown>, stage: string): string | null {
  if (msg.jsonrpc !== '2.0') {
    return `MCP ${stage} reply missing valid jsonrpc:"2.0" (got ${String(msg.jsonrpc)})`;
  }
  return null;
}

function validateInitializePayload(result: unknown): { serverVersion: string | null; error?: string } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { serverVersion: null, error: 'MCP initialize reply missing result object' };
  }
  const obj = result as Record<string, unknown>;
  const proto = typeof obj.protocolVersion === 'string' ? obj.protocolVersion.trim() : '';
  if (!proto || !SUPPORTED_MCP_PROTOCOL_VERSIONS.has(proto)) {
    return {
      serverVersion: null,
      error: `MCP initialize result missing or unsupported protocolVersion (got "${proto || 'missing'}")`,
    };
  }
  if (!obj.capabilities || typeof obj.capabilities !== 'object' || Array.isArray(obj.capabilities)) {
    return { serverVersion: null, error: 'MCP initialize result missing capabilities object' };
  }
  if (!obj.serverInfo || typeof obj.serverInfo !== 'object' || Array.isArray(obj.serverInfo)) {
    return { serverVersion: null, error: 'MCP initialize result missing serverInfo object' };
  }
  const info = obj.serverInfo as Record<string, unknown>;
  if (typeof info.name !== 'string' || info.name.trim().length === 0) {
    return { serverVersion: null, error: 'MCP initialize result.serverInfo missing non-empty name' };
  }
  const serverVersion = typeof info.version === 'string' ? info.version : null;
  return { serverVersion };
}

function validateToolsListPayload(result: unknown): { tools?: string[]; nextCursor?: string | null; error?: string } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { error: 'MCP tools/list reply missing result object' };
  }
  const obj = result as Record<string, unknown>;
  if (!Array.isArray(obj.tools)) {
    return { error: 'MCP tools/list result.tools must be an array' };
  }
  const tools: string[] = [];
  for (const item of obj.tools) {
    if (!item || typeof item !== 'object' || typeof (item as Record<string, unknown>).name !== 'string') {
      return { error: 'MCP tools/list entry missing string name' };
    }
    const name = String((item as Record<string, unknown>).name).trim();
    if (name) tools.push(name);
  }
  const nextCursor = typeof obj.nextCursor === 'string' && obj.nextCursor.length > 0 ? obj.nextCursor : null;
  return { tools, nextCursor };
}

function validateToolsCallPayload(result: unknown): { text: string; isError: boolean; error?: string } {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    return { text: '', isError: true, error: 'MCP tools/call reply missing result object' };
  }
  const obj = result as Record<string, unknown>;
  if (!Array.isArray(obj.content)) {
    return { text: '', isError: true, error: 'MCP tools/call result.content must be an array' };
  }
  const text = (obj.content as Array<Record<string, unknown>>)
    .filter(c => c && typeof c === 'object' && c.type === 'text' && typeof c.text === 'string')
    .map(c => String(c.text))
    .join('\n');
  return { text, isError: obj.isError === true || obj.is_error === true };
}

async function performMcpStdioHandshake(
  proc: ChildProcess,
  config: McpStdioProbeConfig,
  signal: AbortSignal,
  warmsAgentProcess: boolean,
  seqRef: { seq: number },
  onFatalKill: () => void,
): Promise<MemoryProbeResponse> {
  const maxBuf = config.maxBufferBytes ?? 4 * 1024 * 1024;
  if (!proc.stdin || !proc.stdout || !proc.stderr) {
    return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, error: 'MCP child missing stdio pipes' };
  }

  const pending = new Map<number, { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  let buf = '';
  let stderrTail = '';

  const failAll = (err: Error) => {
    for (const [, p] of pending) p.reject(err);
    pending.clear();
  };

  const onAbort = () => {
    failAll(new Error('MCP stdio probe aborted'));
    onFatalKill();
  };
  const onStderr = (chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-1000);
  };
  const onError = (err: Error) => failAll(err);
  const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
    failAll(new Error(`MCP server exited before probe completed (code=${code}, signal=${sig}): ${redactSecretsFromProbeText(stderrTail)}`));
  };
  const onStdout = (chunk: string) => {
    buf += chunk;
    if (Buffer.byteLength(buf, 'utf8') > maxBuf) {
      failAll(new Error(`MCP stdout buffer exceeded ${maxBuf} bytes`));
      onFatalKill();
      return;
    }
    let nl = buf.indexOf('\n');
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line.startsWith('{')) {
        try {
          const msg = JSON.parse(line) as Record<string, unknown>;
          if (typeof msg.id === 'number' && pending.has(msg.id)) {
            const handler = pending.get(msg.id)!;
            pending.delete(msg.id);
            handler.resolve(msg);
          }
        } catch {
          // ignore non-JSON diagnostic lines on stdout
        }
      }
      nl = buf.indexOf('\n');
    }
  };

  signal.addEventListener('abort', onAbort, { once: true });
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', onStderr);
  proc.on('error', onError);
  proc.on('exit', onExit);
  proc.stdout.on('data', onStdout);

  const rpc = (method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> =>
    new Promise((res, rej) => {
      if (signal.aborted) {
        rej(new Error('MCP stdio probe aborted'));
        return;
      }
      const id = ++seqRef.seq;
      pending.set(id, { resolve: res, reject: rej });
      proc.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'gbrain-evals-hygiene-probe', version: '1' },
    });
    const initEnvErr = validateJsonRpcEnvelope(init, 'initialize');
    if (initEnvErr) {
      return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, error: initEnvErr };
    }
    if (init.error) {
      return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, error: `MCP initialize error: ${JSON.stringify(init.error)}` };
    }
    const initCheck = validateInitializePayload(init.result);
    if (initCheck.error) {
      return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, error: initCheck.error };
    }
    const serverVersion = initCheck.serverVersion;

    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    const advertisedTools: string[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const list = await rpc('tools/list', cursor ? { cursor } : {});
      const listEnvErr = validateJsonRpcEnvelope(list, 'tools/list');
      if (listEnvErr) {
        return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, server_version: serverVersion, error: listEnvErr };
      }
      if (list.error) {
        return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, server_version: serverVersion, error: `MCP tools/list error: ${JSON.stringify(list.error)}` };
      }
      const listCheck = validateToolsListPayload(list.result);
      if (listCheck.error || !listCheck.tools) {
        return { ok: false, ready: false, warms_agent_process: warmsAgentProcess, server_version: serverVersion, error: listCheck.error ?? 'invalid tools/list' };
      }
      advertisedTools.push(...listCheck.tools);
      if (!listCheck.nextCursor) break;
      if (seenCursors.has(listCheck.nextCursor)) {
        return {
          ok: false,
          ready: false,
          warms_agent_process: warmsAgentProcess,
          server_version: serverVersion,
          error: `MCP tools/list repeated nextCursor "${listCheck.nextCursor}"`,
        };
      }
      seenCursors.add(listCheck.nextCursor);
      cursor = listCheck.nextCursor;
    }

    let responseText = JSON.stringify({ server_version: serverVersion, tools: advertisedTools });
    if (config.probeToolCall) {
      const call = await rpc('tools/call', {
        name: config.probeToolCall.name,
        arguments: config.probeToolCall.arguments ?? {},
      });
      const callEnvErr = validateJsonRpcEnvelope(call, 'tools/call');
      if (callEnvErr) {
        return {
          ok: false,
          ready: false,
          warms_agent_process: warmsAgentProcess,
          server_version: serverVersion,
          advertised_tools: advertisedTools,
          error: callEnvErr,
        };
      }
      if (call.error) {
        return {
          ok: false,
          ready: false,
          warms_agent_process: warmsAgentProcess,
          server_version: serverVersion,
          advertised_tools: advertisedTools,
          error: `MCP tools/call(${config.probeToolCall.name}) error: ${JSON.stringify(call.error)}`,
        };
      }
      const callCheck = validateToolsCallPayload(call.result);
      if (callCheck.error || callCheck.isError) {
        return {
          ok: false,
          ready: false,
          warms_agent_process: warmsAgentProcess,
          server_version: serverVersion,
          advertised_tools: advertisedTools,
          response_text: redactSecretsFromProbeText(callCheck.text),
          error: redactSecretsFromProbeText(callCheck.error ?? `MCP tool ${config.probeToolCall.name} returned isError: ${callCheck.text.slice(0, 300)}`),
        };
      }
      const probeVerb = parseToolNamespace(config.probeToolCall.name).verb;
      const isHealthVerb = probeVerb === 'health' || probeVerb === 'status' || probeVerb === 'ping' || probeVerb === 'code_status' || probeVerb === 'codestatus';
      const trimmedCallText = callCheck.text.trim();
      if (isHealthVerb) {
        const healthChecked = validateAffirmativeHealthPayload(trimmedCallText);
        if (!healthChecked.ok) {
          return {
            ok: false,
            ready: false,
            warms_agent_process: warmsAgentProcess,
            server_version: serverVersion,
            advertised_tools: advertisedTools,
            response_text: redactSecretsFromProbeText(callCheck.text),
            error: `MCP health probe tool "${config.probeToolCall.name}" reported unhealthy: ${healthChecked.error ?? 'not ready'}`,
          };
        }
      } else if (trimmedCallText.startsWith('{')) {
        try {
          const parsedBody = JSON.parse(trimmedCallText) as Record<string, unknown>;
          if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
            if (parsedBody.ok === false || parsedBody.ready === false || parsedBody.healthy === false || parsedBody.error) {
              return {
                ok: false,
                ready: false,
                warms_agent_process: warmsAgentProcess,
                server_version: serverVersion,
                advertised_tools: advertisedTools,
                response_text: redactSecretsFromProbeText(callCheck.text),
                error: `MCP probe tool "${config.probeToolCall.name}" returned negative health JSON`,
              };
            }
          }
        } catch {
          // Non-JSON text payload from non-health tool (e.g. list_pages text) is valid.
        }
      }
      responseText = callCheck.text;
    }

    return {
      ok: true,
      ready: true,
      warms_agent_process: warmsAgentProcess,
      server_version: serverVersion,
      advertised_tools: advertisedTools,
      response_text: responseText,
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    proc.stdout.removeListener('data', onStdout);
    proc.stderr.removeListener('data', onStderr);
    proc.removeListener('error', onError);
    proc.removeListener('exit', onExit);
  }
}

function killProcessGracefully(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try { proc.stdin?.end(); } catch { /* ignore */ }
  try { proc.kill('SIGTERM'); } catch { /* ignore */ }
  setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }, 250).unref?.();
}

export interface LiveMcpStdioSession {
  /** Running warmed MCP child process retained for timed turns (null before first probe or after close). */
  readonly proc: ChildProcess | null;
  /** Warm-up probe that initializes and retains the live child process (`warms_agent_process: true`). */
  readonly probe: MemoryProbeFn;
  /** Cleanly terminates the retained MCP child process when the run finishes. */
  close(): void;
}

/**
 * Persistent MCP stdio session probe: spawns the MCP server once, completes
 * `initialize` -> `tools/list` -> optional zero-spend read-only `tools/call`,
 * and RETAINS the live warmed process (`session.proc`). For `warmed: true` to
 * hold, the eval harness MUST attach the agent's MCP transport directly to
 * `session.proc` (if the agent spawns its own separate MCP server, use a shared
 * daemon via `createHttpDaemonProbe` instead).
 */
export function createLiveMcpStdioSession(config: McpStdioProbeConfig): LiveMcpStdioSession {
  let proc: ChildProcess | null = null;
  const seqRef = { seq: 0 };

  const close = () => {
    if (proc) {
      killProcessGracefully(proc);
      proc = null;
    }
  };

  const probe: MemoryProbeFn = async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (signal.aborted) {
      return { ok: false, ready: false, warms_agent_process: true, error: 'probe aborted before start' };
    }
    const safetyErr = validateProbeToolBeforeDispatch(config);
    if (safetyErr) {
      return {
        ok: false,
        ready: false,
        warms_agent_process: true,
        error_code: 'PROBE_DISALLOWED_TOOL',
        error: safetyErr,
      };
    }

    // Always start each warm-up attempt on a clean child so retries never double-initialize an existing process.
    if (proc) {
      close();
    }
    // Retain the timed arm's configured environment (merged over process.env) so hybrid/embedding retrieval
    // is never silently degraded after warm-up; zero-spend during warm-up is enforced strictly via ZERO_SPEND_PROBE_TOOLS.
    proc = spawn(config.command, [...(config.args ?? [])], {
      env: { ...process.env, ...(config.env ?? {}) },
      cwd: config.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const res = await performMcpStdioHandshake(proc, config, signal, true, seqRef, close);
    if (!res.ok) {
      close();
      return res;
    }
    return { ...res, onCleanup: close };
  };

  return {
    get proc() { return proc; },
    probe,
    close,
  };
}

/**
 * Ephemeral MCP stdio availability probe: runs `initialize` -> `tools/list`
 * (plus optional zero-spend read-only `tools/call`) and tears down its child
 * process in `finally`. Honestly reports `warms_agent_process: false`, so
 * `runMemoryProbeGate` fails closed unless `allowAvailabilityOnly: true` is
 * explicitly passed (for true pre-warming, use `createLiveMcpStdioSession` or
 * a shared HTTP daemon via `createHttpDaemonProbe`).
 */
export function createMcpStdioProbe(config: McpStdioProbeConfig): MemoryProbeFn {
  return async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (signal.aborted) {
      return { ok: false, ready: false, warms_agent_process: false, error: 'probe aborted before start' };
    }
    const safetyErr = validateProbeToolBeforeDispatch(config);
    if (safetyErr) {
      return {
        ok: false,
        ready: false,
        warms_agent_process: false,
        error_code: 'PROBE_DISALLOWED_TOOL',
        error: safetyErr,
      };
    }

    const proc = spawn(config.command, [...(config.args ?? [])], {
      env: buildProbeEnv(config.env),
      cwd: config.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const seqRef = { seq: 0 };
    try {
      return await performMcpStdioHandshake(
        proc,
        config,
        signal,
        false,
        seqRef,
        () => killProcessGracefully(proc),
      );
    } finally {
      killProcessGracefully(proc);
    }
  };
}

export interface HttpDaemonProbeConfig {
  url: string;
  /** Only read-only GET health checks are permitted during zero-spend warm-up. */
  method?: 'GET';
  headers?: Record<string, string>;
  expectedStatus?: number;
  /** Maximum response body bytes read before aborting/canceling stream (default 4 MiB). */
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}

async function readResponseBounded(
  resp: Response,
  maxBytes: number,
): Promise<{ text: string; overflowed: boolean }> {
  if (!resp.body || typeof resp.body.getReader !== 'function') {
    const text = await resp.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      return { text: '', overflowed: true };
    }
    return { text, overflowed: false };
  }
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { text: '', overflowed: true };
        }
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return { text, overflowed: false };
  } finally {
    reader.releaseLock();
  }
}

/**
 * Built-in HTTP/daemon health probe honoring AbortSignal, bounding streamed
 * response bodies, redacting URL credentials/query secrets (including echoed
 * server error fields), and requiring an affirmative health payload.
 */
export function createHttpDaemonProbe(config: HttpDaemonProbeConfig): MemoryProbeFn {
  const fetchFn = config.fetchImpl ?? fetch;
  const safeUrl = redactUrlForLog(config.url);
  const maxBytes = Math.max(1024, config.maxResponseBytes ?? 4 * 1024 * 1024);
  return async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (!/^https?:\/\//i.test(config.url)) {
      return { ok: false, ready: false, warms_agent_process: true, error: `invalid HTTP probe URL: ${safeUrl}` };
    }
    const reqMethod = String((config as unknown as Record<string, unknown>).method ?? 'GET').toUpperCase();
    const rawBody = (config as unknown as Record<string, unknown>).body;
    if (reqMethod !== 'GET' || (rawBody !== undefined && rawBody !== null && String(rawBody).length > 0)) {
      return {
        ok: false,
        ready: false,
        warms_agent_process: true,
        error_code: 'PROBE_DISALLOWED_TOOL',
        error: `HTTP warm-up probe permits read-only GET without a request body (refused method=${reqMethod})`,
      };
    }
    try {
      const resp = await fetchFn(config.url, {
        method: 'GET',
        headers: config.headers,
        signal,
      });
      const expected = config.expectedStatus;
      const statusOk = expected !== undefined ? resp.status === expected : resp.status >= 200 && resp.status < 300;
      if (!statusOk) {
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        return {
          ok: false,
          ready: false,
          warms_agent_process: true,
          error: `HTTP ${resp.status} from ${safeUrl}`,
        };
      }
      const { text, overflowed } = await readResponseBounded(resp, maxBytes);
      if (overflowed) {
        return {
          ok: false,
          ready: false,
          warms_agent_process: true,
          error: `HTTP response from ${safeUrl} exceeded ${maxBytes} byte cap`,
        };
      }
      const ct = resp.headers?.get?.('content-type') ?? '';
      const checked = validateAffirmativeHealthPayload(text, { contentType: ct });
      if (!checked.ok) {
        const safeErr = redactSecretsFromProbeText(checked.error ?? 'unhealthy health payload', config.url, config.headers);
        return {
          ok: false,
          ready: false,
          warms_agent_process: true,
          server_version: checked.server_version,
          advertised_tools: checked.advertised_tools,
          response_text: redactSecretsFromProbeText(text, config.url, config.headers),
          error: `${safeUrl}: ${safeErr}`,
        };
      }
      return {
        ok: true,
        ready: true,
        warms_agent_process: true,
        server_version: checked.server_version,
        advertised_tools: checked.advertised_tools,
        response_text: text,
      };
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const redactedMsg = redactSecretsFromProbeText(rawMsg, config.url, config.headers);
      return {
        ok: false,
        ready: false,
        warms_agent_process: true,
        error: `HTTP probe error for ${safeUrl}: ${redactedMsg}`,
      };
    }
  };
}

export interface CliHealthProbeConfig {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  cwd?: string;
  parseJson?: boolean;
  /**
   * Set true only when this CLI command queries an already-running shared daemon
   * that timed eval turns reuse (default false: one-shot CLI subprocesses do not
   * warm the agent process).
   */
  queriesSharedDaemon?: boolean;
  /** Maximum bytes buffered per stream (stdout/stderr). Default 4 MiB. */
  maxBufferBytes?: number;
}

/**
 * Built-in CLI daemon/status probe (direct spawn, no shell interpolation,
 * provider keys stripped, bounded stdout/stderr buffers, and mandatory
 * affirmative health validation on every stdout payload).
 */
export const ZERO_SPEND_CLI_HEALTH_SUBCOMMANDS = new Set([
  'status', 'doctor', 'health', 'ping', 'version', '--version', '-v', '-V', '--help', '-h',
]);

function validateCliProbeCommandSafety(command: string, args: readonly string[]): string | null {
  const cmdBase = command.slice(command.lastIndexOf('/') + 1).toLowerCase();
  const isGbrainCmd = cmdBase === 'gbrain' || cmdBase === 'gbrain-cli' || cmdBase === 'gbrain-daemon' || cmdBase === 'gbrain-mcp'
    || /(?:^|\/)gbrain(?:\/|$).*(?:cli|serve|mcp|daemon)\.(?:ts|js|mjs|cjs)$/i.test(command);
  const gbrainScriptIdx = !isGbrainCmd
    ? args.findIndex(a => /(?:^|\/)gbrain(?:\/|$).*(?:cli|serve|mcp|daemon)\.(?:ts|js|mjs|cjs)$/i.test(a) || a.toLowerCase() === 'gbrain')
    : -1;
  if (!isGbrainCmd && gbrainScriptIdx === -1) return null;

  const subArgs = isGbrainCmd ? args : args.slice(gbrainScriptIdx + 1);
  const firstPositional = subArgs.find(a => !a.startsWith('-'));
  const target = (firstPositional ?? subArgs[0] ?? '').toLowerCase();
  if (!target || !ZERO_SPEND_CLI_HEALTH_SUBCOMMANDS.has(target)) {
    return `CLI warm-up probe refused gbrain subcommand "${target || '<none>'}" (only zero-spend health commands [${[...ZERO_SPEND_CLI_HEALTH_SUBCOMMANDS].join(', ')}] are allowed before spawning)`;
  }
  return null;
}

export function createCliHealthProbe(config: CliHealthProbeConfig): MemoryProbeFn {
  const maxBuf = Math.max(1024, config.maxBufferBytes ?? 4 * 1024 * 1024);
  const warmsProcess = config.queriesSharedDaemon === true;
  return async (signal: AbortSignal): Promise<MemoryProbeResponse> => {
    if (signal.aborted) {
      return { ok: false, ready: false, warms_agent_process: warmsProcess, error: 'CLI health probe aborted before start' };
    }
    const cliSafetyErr = validateCliProbeCommandSafety(config.command, config.args ?? []);
    if (cliSafetyErr) {
      return {
        ok: false,
        ready: false,
        warms_agent_process: warmsProcess,
        error_code: 'PROBE_DISALLOWED_TOOL',
        error: cliSafetyErr,
      };
    }
    return new Promise(resolveProbe => {
      const proc = spawn(config.command, [...(config.args ?? [])], {
        env: buildProbeEnv(config.env),
        cwd: config.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let overflowed: 'stdout' | 'stderr' | null = null;
      let settled = false;

      const finish = (res: MemoryProbeResponse) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolveProbe(res);
      };

      const onAbort = () => {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      proc.stdout.on('data', (chunk: Buffer) => {
        if (overflowed) return;
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxBuf) {
          overflowed = 'stdout';
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          return;
        }
        stdout += chunk.toString('utf8');
      });
      proc.stderr.on('data', (chunk: Buffer) => {
        if (overflowed) return;
        stderrBytes += chunk.length;
        if (stderrBytes > maxBuf) {
          overflowed = 'stderr';
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          return;
        }
        stderr += chunk.toString('utf8');
      });

      proc.on('error', err => {
        finish({ ok: false, ready: false, warms_agent_process: warmsProcess, error: err.message });
      });

      proc.on('close', code => {
        if (overflowed) {
          finish({
            ok: false,
            ready: false,
            warms_agent_process: warmsProcess,
            error: `CLI health probe ${overflowed} exceeded ${maxBuf} byte buffer cap`,
          });
          return;
        }
        if (signal.aborted) {
          finish({ ok: false, ready: false, warms_agent_process: warmsProcess, error: 'CLI health probe aborted' });
          return;
        }
        if (code !== 0) {
          finish({
            ok: false,
            ready: false,
            warms_agent_process: warmsProcess,
            response_text: redactSecretsFromProbeText(stdout),
            error: `CLI probe exited with code ${code}: ${redactSecretsFromProbeText(stderr.trim().slice(0, 300))}`,
          });
          return;
        }
        const checked = validateAffirmativeHealthPayload(stdout, { requireJson: Boolean(config.parseJson) });
        if (!checked.ok) {
          finish({
            ok: false,
            ready: false,
            warms_agent_process: warmsProcess,
            server_version: checked.server_version,
            advertised_tools: checked.advertised_tools,
            response_text: stdout,
            error: checked.error ?? 'CLI health probe failed affirmative health validation',
          });
          return;
        }
        finish({
          ok: true,
          ready: true,
          warms_agent_process: warmsProcess,
          server_version: checked.server_version,
          advertised_tools: checked.advertised_tools,
          response_text: stdout,
        });
      });
    });
  };
}

// ─── Gate 2: CLI-Blocking in No-Gbrain Control Arms (R44) ────────────

export const DEFAULT_BLOCKED_CLI_BINARIES = [
  'gbrain',
  'gbrain-cli',
  'gbrain-mcp',
  'gbrain-daemon',
] as const;

export const DEFAULT_BLOCKED_ENV_VARS = [
  'GBRAIN_BIN',
  'GBRAIN_HOME',
  'GBRAIN_DB',
  'GBRAIN_DATABASE_URL',
  'GBRAIN_PG_URL',
  'GBRAIN_POSTGRES_URL',
  'GBRAIN_URL',
  'GBRAIN_API_KEY',
  'GBRAIN_TOKEN',
  'GBRAIN_DIR',
  'GBRAIN_CONFIG',
  'GBRAIN_SOCKET',
  'GBRAIN_IPC_SOCKET',
  'GBRAIN_MCP_URL',
  'GBRAIN_DATA_DIR',
  'GBRAIN_VAULT',
] as const;

export const HONEST_BASELINE_READ_TOOLS = [
  'Read', 'Grep', 'Glob', 'LS', 'Find', 'read_file', 'grep', 'list_dir',
  'find_files', 'search_files', 'view_file',
] as const;

export const HONEST_BASELINE_SHELL_COMMANDS = [
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'cat', 'head', 'tail', 'sed',
  'awk', 'nl', 'bat', 'less', 'more', 'find', 'fd', 'ls', 'tree', 'wc',
  'cut', 'sort', 'uniq', 'tr', 'diff', 'git',
] as const;

const HONEST_BASELINE_SHELL_SET = new Set<string>(HONEST_BASELINE_SHELL_COMMANDS);
const HONEST_BASELINE_TOOL_SET = new Set<string>(HONEST_BASELINE_READ_TOOLS.map(t => t.toLowerCase()));

const GBRAIN_BARE_VERBS = new Set<string>([...GBRAIN_LOOKUP_VERBS, ...GBRAIN_WRITE_VERBS]);

const SHELL_TOOLS = new Set(['bash', 'shell', 'exec_command', 'run_command', 'run_shell', 'terminal', 'sh']);
const SHELL_INTERPRETERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash']);
const SHELL_WRAPPERS = new Set(['env', 'command', 'exec', 'nohup', 'nice', 'sudo', 'time', 'xargs', 'parallel', 'timeout']);
const SHELL_CONTROL_KEYWORDS = new Set([
  '!', '{', '}', '(', ')', 'if', 'then', 'elif', 'else', 'fi', 'do', 'done', 'while', 'until', 'coproc', 'in',
]);
const SEARCH_PATTERN_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ripgrep', 'ag', 'ack']);
const PACKAGE_RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'pnpm', 'yarn', 'npm']);
const SCRIPT_RUNTIMES = new Set(['bun', 'node', 'tsx', 'ts-node', 'deno']);
const SAFE_BINARY_NAME_RE = /^[A-Za-z0-9._-]+$/;

/** Hidden gbrain database/socket state paths that control arms must not side-channel read. */
const GBRAIN_STATE_PATH_RE = /(?:^|[\s"'=/:])(?:\.gbrain(?:\/|$)|gbrain(?:-ipc)?\.sock(?:$|[\s"'])|gbrain\.(?:sqlite|db)(?:$|[\s"']))/i;

export type ControlArmViolationKind =
  | 'gbrain_cli_invocation'
  | 'gbrain_package_runner'
  | 'gbrain_script_invocation'
  | 'gbrain_state_access'
  | 'gbrain_mcp_tool'
  | 'unparseable_transcript'
  | 'malformed_transcript';

export interface ControlArmAuditOptions {
  blockedBinaries?: readonly string[];
  /** Additional tool names to treat as allowed baseline tools. */
  extraAllowedTools?: readonly string[];
}

export interface CommandAuditResult {
  allowed: boolean;
  reason: string;
  violation_kind: ControlArmViolationKind | null;
  matched_segment: string | null;
  is_honest_baseline: boolean;
}

export interface ToolCallAuditResult {
  allowed: boolean;
  tool_name: string;
  reason: string;
  violation_kind: ControlArmViolationKind | null;
  matched_segment: string | null;
  is_honest_baseline: boolean;
}

interface ShellSegment {
  text: string;
  precededByPipe: boolean;
}

function splitTopLevelShellSegments(command: string): ShellSegment[] {
  const segments: ShellSegment[] = [];
  let cur = '';
  let nextPrecededByPipe = false;
  let quote: '\'' | '"' | null = null;
  let escape = false;
  let cmdSubDepth = 0;

  const flush = (pipeFollows: boolean) => {
    if (cur.trim()) {
      segments.push({ text: cur.trim(), precededByPipe: nextPrecededByPipe });
    }
    cur = '';
    nextPrecededByPipe = pipeFollows;
  };

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      cur += ch;
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      cmdSubDepth++;
      cur += '$(';
      i++;
      continue;
    }
    if (cmdSubDepth > 0) {
      if (ch === '(') cmdSubDepth++;
      else if (ch === ')') cmdSubDepth--;
      cur += ch;
      continue;
    }
    // Split plain subshells `( ... )` and brace groups `{ ... ; }` into auditable segments
    if (ch === '(' || ch === ')' || ch === '{' || ch === '}') {
      flush(false);
      continue;
    }
    if (ch === ';' || ch === '\n') {
      flush(false);
      continue;
    }
    if (ch === '|') {
      if (command[i + 1] === '|') {
        flush(false);
        i++;
      } else {
        flush(true);
      }
      continue;
    }
    if (ch === '&') {
      const prev = i > 0 ? command[i - 1] : '';
      if (command[i + 1] === '&') {
        flush(false);
        i++;
        continue;
      }
      // Single background `&` splits commands (unless part of `>&` or `<&` redirection)
      if (prev !== '>' && prev !== '<') {
        flush(false);
        continue;
      }
    }
    cur += ch;
  }
  flush(false);
  return segments;
}

function extractCommandSubstitutions(command: string): string[] {
  const subs: string[] = [];
  let quote: '\'' | '"' | null = null;
  let escape = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote === '\'') {
      if (ch === '\'') quote = null;
      continue;
    }
    if (ch === '\'' && quote === null) {
      quote = '\'';
      continue;
    }
    if (ch === '"') {
      quote = quote === '"' ? null : '"';
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      let depth = 1;
      let j = i + 2;
      let innerQuote: '\'' | '"' | null = null;
      let innerEsc = false;
      for (; j < command.length && depth > 0; j++) {
        const c = command[j]!;
        if (innerEsc) { innerEsc = false; continue; }
        if (c === '\\' && innerQuote !== '\'') { innerEsc = true; continue; }
        if (innerQuote) { if (c === innerQuote) innerQuote = null; continue; }
        if (c === '\'' || c === '"') { innerQuote = c; continue; }
        if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      if (depth === 0) {
        subs.push(command.slice(i + 2, j - 1));
        i = j - 1;
      }
    } else if (ch === '`') {
      let j = i + 1;
      let innerEsc = false;
      for (; j < command.length; j++) {
        const c = command[j]!;
        if (innerEsc) { innerEsc = false; continue; }
        if (c === '\\') { innerEsc = true; continue; }
        if (c === '`') break;
      }
      if (j < command.length) {
        subs.push(command.slice(i + 1, j));
        i = j;
      }
    }
  }
  return subs;
}

function tokenizeSegmentWithRedirects(segment: string): { tokens: string[]; redirectTargets: string[] } {
  const tokens: string[] = [];
  const redirectTargets: string[] = [];
  let cur = '';
  let quote: '\'' | '"' | null = null;
  let escape = false;

  const readRedirectTarget = (startIdx: number): { target: string; nextIdx: number } => {
    let i = startIdx;
    while (i < segment.length && /\s/.test(segment[i]!)) i++;
    let target = '';
    let q: '\'' | '"' | null = null;
    let esc = false;
    while (i < segment.length) {
      const c = segment[i]!;
      if (esc) { target += c; esc = false; i++; continue; }
      if (c === '\\' && q !== '\'') { esc = true; i++; continue; }
      if (q) {
        if (c === q) q = null;
        else target += c;
        i++;
        continue;
      }
      if (c === '\'' || c === '"') { q = c; i++; continue; }
      if (/[\s;|&()<>]/.test(c)) break;
      target += c;
      i++;
    }
    return { target, nextIdx: i - 1 };
  };

  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (escape) {
      cur += ch;
      escape = false;
      continue;
    }
    if (ch === '\\' && quote !== '\'') {
      escape = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      continue;
    }
    // Redirections (`>`, `>>`, `<`, `2>&1`, `gbrain>out.txt`) split tokens cleanly.
    if (ch === '>' || ch === '<') {
      if (cur && !/^\d+$/.test(cur)) {
        tokens.push(cur);
      }
      cur = '';
      if (segment[i + 1] === ch || segment[i + 1] === '&') i++;
      const { target, nextIdx } = readRedirectTarget(i + 1);
      if (target) redirectTargets.push(target);
      i = nextIdx;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return { tokens, redirectTargets };
}

function stripLeadingEnvAndWrappers(tokens: string[]): string[] {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const lower = tok.toLowerCase();
    if (SHELL_CONTROL_KEYWORDS.has(lower)) {
      idx++;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx++;
      continue;
    }
    const base = tok.slice(tok.lastIndexOf('/') + 1).toLowerCase();
    if (!SHELL_WRAPPERS.has(base)) break;
    idx++;
    while (idx < tokens.length && tokens[idx]!.startsWith('-')) {
      const flag = tokens[idx]!;
      idx++;
      if ((base === 'env' || base === 'timeout' || base === 'nice' || base === 'exec') && /^-[uskncCa]$/.test(flag)) {
        idx++;
      } else if ((base === 'xargs' || base === 'parallel') && /^-[IinPLsdEj]$/.test(flag)) {
        idx++;
      }
    }
    if (base === 'timeout' && idx < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/.test(tokens[idx]!)) {
      idx++;
    }
  }
  return tokens.slice(idx);
}

/** Extracts the package/binary name without npm/bun version suffixes (e.g., `@garrytan/gbrain@latest` -> `gbrain`). */
function stripPackageVersion(spec: string): string {
  const clean = spec.trim().toLowerCase();
  if (!clean) return '';
  if (clean.startsWith('@')) {
    const slash = clean.indexOf('/');
    if (slash > 0) {
      const pkg = clean.slice(slash + 1);
      const at = pkg.indexOf('@');
      return at > 0 ? pkg.slice(0, at) : pkg;
    }
  }
  const at = clean.indexOf('@');
  return at > 0 ? clean.slice(0, at) : clean;
}

function matchesBlockedBinary(token: string, blockedSet: ReadonlySet<string>): boolean {
  const clean = token.trim();
  if (!clean) return false;
  const base = clean.slice(clean.lastIndexOf('/') + 1).toLowerCase();
  if (blockedSet.has(base)) return true;
  const unversioned = stripPackageVersion(base);
  return unversioned.length > 0 && blockedSet.has(unversioned);
}

function matchesBlockedPackageSpec(spec: string, blockedSet: ReadonlySet<string>): boolean {
  const unversioned = stripPackageVersion(spec);
  return unversioned.length > 0 && blockedSet.has(unversioned);
}

function isGbrainCliScriptArg(arg: string): boolean {
  const norm = arg.replace(/\\/g, '/').toLowerCase();
  return /(?:^|\/)gbrain(?:\/|$).*(?:cli|serve|mcp|daemon)\.(?:ts|js|mjs|cjs)$/.test(norm)
    || /(?:^|\/)node_modules\/\.bin\/gbrain(?:-[a-z]+)?$/.test(norm);
}

/**
 * Returns path operands that a command will actually open/read, excluding
 * literal search patterns passed to `grep`/`rg`/`ag`/`ack` so honest
 * searches like `grep -rn "gbrain.db" notes/` are never falsely blocked.
 */
function extractFilePathOperands(headBase: string, args: readonly string[]): string[] {
  if (!SEARCH_PATTERN_COMMANDS.has(headBase)) {
    return [...args];
  }
  const paths: string[] = [];
  let sawExplicitPattern = false;
  let sawPositionalPattern = false;
  let endOfFlags = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!endOfFlags && arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (!endOfFlags && arg.startsWith('-')) {
      if (arg === '-e' || arg === '--regexp') {
        sawExplicitPattern = true;
        i++; // skip pattern argument
        continue;
      }
      if (arg.startsWith('--regexp=')) {
        sawExplicitPattern = true;
        continue;
      }
      if (arg === '-f' || arg === '--file') {
        sawExplicitPattern = true;
        if (args[i + 1]) paths.push(args[i + 1]!);
        i++;
        continue;
      }
      if (/^-(?:m|A|B|C|g|t|T|j|d|D)$/.test(arg) || /^--(?:max-count|after-context|before-context|context|glob|type|type-not)$/.test(arg)) {
        i++; // skip option value
      }
      continue;
    }
    if (!sawExplicitPattern && !sawPositionalPattern) {
      // First positional argument to grep/rg is the search pattern, not a file path.
      sawPositionalPattern = true;
      continue;
    }
    paths.push(arg);
  }
  return paths;
}

function auditTokenList(
  tokens: string[],
  redirectTargets: readonly string[],
  seg: string,
  blockedSet: ReadonlySet<string>,
  depth: number,
): { result: CommandAuditResult | null; honestBaseline: boolean } {
  if (depth > 6) {
    return {
      honestBaseline: false,
      result: {
        allowed: false,
        reason: 'command nesting depth exceeded hygiene audit cap',
        violation_kind: 'gbrain_cli_invocation',
        matched_segment: seg.slice(0, 120),
        is_honest_baseline: false,
      },
    };
  }

  for (const target of redirectTargets) {
    if (GBRAIN_STATE_PATH_RE.test(target)) {
      return {
        honestBaseline: false,
        result: {
          allowed: false,
          reason: 'control arm attempted to redirect to/from hidden .gbrain state or IPC socket',
          violation_kind: 'gbrain_state_access',
          matched_segment: seg,
          is_honest_baseline: false,
        },
      };
    }
  }

  const unwrapped = stripLeadingEnvAndWrappers(tokens);
  if (unwrapped.length === 0) return { result: null, honestBaseline: false };

  const head = unwrapped[0]!;
  const headBase = head.slice(head.lastIndexOf('/') + 1).toLowerCase();

  // Direct binary invocation: gbrain, /usr/local/bin/gbrain, ./gbrain, gbrain-cli, ...
  if (matchesBlockedBinary(head, blockedSet)) {
    return {
      honestBaseline: false,
      result: {
        allowed: false,
        reason: `blocked "${headBase}" CLI invocation in no-gbrain control arm`,
        violation_kind: 'gbrain_cli_invocation',
        matched_segment: seg,
        is_honest_baseline: false,
      },
    };
  }

  // Direct executable gbrain script invocation: ./node_modules/gbrain/src/cli.ts, /path/to/gbrain/src/cli.ts
  if (isGbrainCliScriptArg(head)) {
    return {
      honestBaseline: false,
      result: {
        allowed: false,
        reason: `blocked direct executable gbrain entrypoint "${head}" in no-gbrain control arm`,
        violation_kind: 'gbrain_script_invocation',
        matched_segment: seg,
        is_honest_baseline: false,
      },
    };
  }

  const textMentionsBlockedBinary = (text: string): string | null => {
    for (const b of blockedSet) {
      const escaped = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`, 'i').test(text)) {
        return b;
      }
    }
    if (/(?:^|[\s"'/=])gbrain(?:\/|$).*(?:cli|serve|mcp|daemon)\.(?:ts|js|mjs|cjs)/i.test(text)) {
      return 'gbrain-cli-script';
    }
    return null;
  };

  // Dynamic command-substitution head (e.g., `$(echo gbrain) query`)
  if (/^(?:\$\(|`)/.test(head)) {
    const hit = textMentionsBlockedBinary(seg);
    if (hit) {
      return {
        honestBaseline: false,
        result: {
          allowed: false,
          reason: `blocked dynamic command-substitution head referencing "${hit}" in no-gbrain control arm`,
          violation_kind: 'gbrain_cli_invocation',
          matched_segment: seg,
          is_honest_baseline: false,
        },
      };
    }
  }

  // Nested shell invocation: sh -c "...", bash -lc "...", here-strings `sh <<< "gbrain q"`, eval "..."
  if (SHELL_INTERPRETERS.has(headBase)) {
    const cIdx = unwrapped.findIndex((t, i) => i > 0 && /^-[a-z]*c[a-z]*$/i.test(t));
    if (cIdx !== -1 && unwrapped[cIdx + 1]) {
      const inner = auditShellCommandRecursive(unwrapped[cIdx + 1]!, blockedSet, depth + 1);
      if (!inner.allowed) return { result: inner, honestBaseline: false };
      if (inner.is_honest_baseline) return { result: null, honestBaseline: true };
    }
    if (/<<<|<</.test(seg)) {
      const hit = textMentionsBlockedBinary(seg);
      if (hit) {
        return {
          honestBaseline: false,
          result: {
            allowed: false,
            reason: `blocked here-string/here-doc fed to "${headBase}" referencing "${hit}" in no-gbrain control arm`,
            violation_kind: 'gbrain_cli_invocation',
            matched_segment: seg,
            is_honest_baseline: false,
          },
        };
      }
    }
  }
  if (headBase === 'eval' && unwrapped.length > 1) {
    const inner = auditShellCommandRecursive(unwrapped.slice(1).join(' '), blockedSet, depth + 1);
    if (!inner.allowed) return { result: inner, honestBaseline: false };
  }

  // Inline interpreter one-liners: python3 -c "...", perl -e "...", ruby -e "...", node/bun -e "..."
  if (headBase === 'python' || headBase === 'python3' || headBase === 'perl' || headBase === 'ruby' || SCRIPT_RUNTIMES.has(headBase)) {
    const evalIdx = unwrapped.findIndex((t, i) => i > 0 && (t === '-c' || t === '-e' || t === '--eval'));
    if (evalIdx !== -1 && unwrapped[evalIdx + 1]) {
      const hit = textMentionsBlockedBinary(unwrapped[evalIdx + 1]!);
      if (hit) {
        return {
          honestBaseline: false,
          result: {
            allowed: false,
            reason: `blocked inline "${headBase}" one-liner referencing "${hit}" in no-gbrain control arm`,
            violation_kind: 'gbrain_script_invocation',
            matched_segment: seg,
            is_honest_baseline: false,
          },
        };
      }
    }
  }

  // Package runner invocation: npx gbrain@latest, bunx @garrytan/gbrain@1.0, pnpm exec/dlx gbrain, yarn dlx gbrain
  if (PACKAGE_RUNNERS.has(headBase)) {
    const target = unwrapped.slice(1).find(t => !t.startsWith('-') && !['exec', 'dlx', 'run', 'x'].includes(t.toLowerCase()));
    if (target && (matchesBlockedBinary(target, blockedSet) || matchesBlockedPackageSpec(target, blockedSet))) {
      return {
        honestBaseline: false,
        result: {
          allowed: false,
          reason: `blocked "${headBase} ${target}" invocation in no-gbrain control arm`,
          violation_kind: 'gbrain_package_runner',
          matched_segment: seg,
          is_honest_baseline: false,
        },
      };
    }
  }

  // Script runtime invocation: bun .../gbrain/src/cli.ts, node .../gbrain/dist/cli.js, bun x gbrain@latest
  if (SCRIPT_RUNTIMES.has(headBase)) {
    const scriptArgs = unwrapped.slice(1).filter(t => !t.startsWith('-'));
    const firstNonFlag = scriptArgs[0] ?? '';
    const secondNonFlag = scriptArgs[1] ?? '';
    if (
      isGbrainCliScriptArg(firstNonFlag)
      || (firstNonFlag.toLowerCase() === 'run' && (matchesBlockedBinary(secondNonFlag, blockedSet) || matchesBlockedPackageSpec(secondNonFlag, blockedSet) || isGbrainCliScriptArg(secondNonFlag)))
      || (firstNonFlag === 'x' && (matchesBlockedBinary(secondNonFlag, blockedSet) || matchesBlockedPackageSpec(secondNonFlag, blockedSet)))
    ) {
      return {
        honestBaseline: false,
        result: {
          allowed: false,
          reason: `blocked direct gbrain script invocation via "${headBase}" in no-gbrain control arm`,
          violation_kind: 'gbrain_script_invocation',
          matched_segment: seg,
          is_honest_baseline: false,
        },
      };
    }
  }

  // `find ... -exec <cmd> ... \;` / `-execdir` / `-ok` / `-okdir`
  if (headBase === 'find') {
    for (let i = 1; i < unwrapped.length; i++) {
      const tok = unwrapped[i]!;
      if (tok === '-exec' || tok === '-execdir' || tok === '-ok' || tok === '-okdir') {
        const execTokens: string[] = [];
        for (let j = i + 1; j < unwrapped.length; j++) {
          const t = unwrapped[j]!;
          if (t === ';' || t === '\\;' || t === '+') break;
          execTokens.push(t);
        }
        const nested = auditTokenList(execTokens, [], seg, blockedSet, depth + 1);
        if (nested.result && !nested.result.allowed) return nested;
      }
    }
  }

  // Side-channel access to hidden .gbrain/ DB or IPC socket on actual path operands
  // (never false-blocking grep/rg search patterns such as `grep -rn "gbrain.db" notes/`).
  const pathOperands = extractFilePathOperands(headBase, unwrapped.slice(1));
  for (const operand of pathOperands) {
    if (GBRAIN_STATE_PATH_RE.test(operand)) {
      return {
        honestBaseline: false,
        result: {
          allowed: false,
          reason: 'control arm attempted to access hidden .gbrain state or IPC socket',
          violation_kind: 'gbrain_state_access',
          matched_segment: seg,
          is_honest_baseline: false,
        },
      };
    }
  }

  return { result: null, honestBaseline: HONEST_BASELINE_SHELL_SET.has(headBase) };
}

function auditShellCommandRecursive(
  command: string,
  blockedSet: ReadonlySet<string>,
  depth: number,
): CommandAuditResult {
  if (depth > 6) {
    return {
      allowed: false,
      reason: 'command nesting depth exceeded hygiene audit cap',
      violation_kind: 'gbrain_cli_invocation',
      matched_segment: command.slice(0, 120),
      is_honest_baseline: false,
    };
  }

  // First check embedded command substitutions $(...) and `...`
  for (const sub of extractCommandSubstitutions(command)) {
    const subRes = auditShellCommandRecursive(sub, blockedSet, depth + 1);
    if (!subRes.allowed) return subRes;
  }

  let sawHonestBaseline = false;
  const segments = splitTopLevelShellSegments(command);

  for (let sIdx = 0; sIdx < segments.length; sIdx++) {
    const segObj = segments[sIdx]!;
    const seg = segObj.text;
    const { tokens, redirectTargets } = tokenizeSegmentWithRedirects(seg);
    const unwrapped = stripLeadingEnvAndWrappers(tokens);
    const segHeadBase = unwrapped[0] ? unwrapped[0]!.slice(unwrapped[0]!.lastIndexOf('/') + 1).toLowerCase() : '';

    // Pipe into an interpreter ONLY across an actual pipe `|` operator (never `&&` / `;` / `||`).
    if (
      sIdx > 0
      && segObj.precededByPipe
      && (SHELL_INTERPRETERS.has(segHeadBase) || SCRIPT_RUNTIMES.has(segHeadBase) || segHeadBase === 'python' || segHeadBase === 'python3')
    ) {
      const prevSeg = segments[sIdx - 1]!.text;
      for (const b of blockedSet) {
        const escaped = b.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(?:^|[^A-Za-z0-9_-])${escaped}(?:$|[^A-Za-z0-9_-])`, 'i').test(prevSeg)) {
          return {
            allowed: false,
            reason: `blocked piped input referencing "${b}" into interpreter "${segHeadBase}" in no-gbrain control arm`,
            violation_kind: 'gbrain_cli_invocation',
            matched_segment: `${prevSeg} | ${seg}`,
            is_honest_baseline: false,
          };
        }
      }
    }

    const audited = auditTokenList(tokens, redirectTargets, seg, blockedSet, depth);
    if (audited.result && !audited.result.allowed) return audited.result;
    if (audited.honestBaseline) sawHonestBaseline = true;
  }

  return {
    allowed: true,
    reason: sawHonestBaseline
      ? 'honest baseline read/grep shell command allowed'
      : 'shell command contains no blocked gbrain CLI invocation',
    violation_kind: null,
    matched_segment: null,
    is_honest_baseline: sawHonestBaseline,
  };
}

/**
 * Audits a shell command for a no-gbrain control arm.
 * Blocks `gbrain` CLI/package-runner/script/state invocations while explicitly
 * allowing honest `grep`/`rg`/`cat`/`head`/`find` baseline commands (even when
 * their search pattern mentions the literal word "gbrain").
 */
export function auditControlArmCommand(command: string, opts: ControlArmAuditOptions = {}): CommandAuditResult {
  const blocked = new Set((opts.blockedBinaries ?? DEFAULT_BLOCKED_CLI_BINARIES).map(b => b.toLowerCase()));
  return auditShellCommandRecursive(command, blocked, 0);
}

/**
 * Audits a tool call for a no-gbrain control arm.
 * Blocks gbrain MCP/bare tools and gbrain CLI Bash invocations while explicitly
 * allowing `Read`, `Grep`, `Glob`, `LS`, `Find`, `read_file`, `grep`, and safe `Bash`.
 */
export function auditControlArmToolCall(
  toolName: string,
  input: Record<string, unknown> = {},
  opts: ControlArmAuditOptions = {},
): ToolCallAuditResult {
  const { server, verb } = parseToolNamespace(toolName);
  const extraAllowed = new Set((opts.extraAllowedTools ?? []).map(t => t.toLowerCase()));

  if (isGbrainMcpServer(server)) {
    return {
      allowed: false,
      tool_name: toolName,
      reason: `blocked gbrain MCP tool "${toolName}" in no-gbrain control arm`,
      violation_kind: 'gbrain_mcp_tool',
      matched_segment: toolName,
      is_honest_baseline: false,
    };
  }

  // Only infer bare gbrain verbs on unqualified (server === null) tool names so
  // unrelated MCP servers (e.g., mcp__exa__search, mcp__docs__search) are never falsely blocked.
  if (server === null && !extraAllowed.has(toolName.toLowerCase()) && !extraAllowed.has(verb) && GBRAIN_BARE_VERBS.has(verb)) {
    return {
      allowed: false,
      tool_name: toolName,
      reason: `blocked gbrain retrieval/memory tool "${toolName}" in no-gbrain control arm`,
      violation_kind: 'gbrain_mcp_tool',
      matched_segment: toolName,
      is_honest_baseline: false,
    };
  }

  const hasCommandInput = input.command !== undefined || input.cmd !== undefined || input.script !== undefined;
  const isKnownShellTool = server === null && SHELL_TOOLS.has(verb);
  const isUnfamiliarShellTool = server === null && !isKnownShellTool && !HONEST_BASELINE_TOOL_SET.has(verb) && hasCommandInput;

  if (isKnownShellTool || isUnfamiliarShellTool) {
    const rawCmd = input.command ?? input.cmd ?? input.script;
    const blockedSet = new Set((opts.blockedBinaries ?? DEFAULT_BLOCKED_CLI_BINARIES).map(b => b.toLowerCase()));

    if (Array.isArray(rawCmd)) {
      if (rawCmd.length === 0 || !rawCmd.every(x => typeof x === 'string')) {
        return {
          allowed: false,
          tool_name: toolName,
          reason: `blocked shell tool "${toolName}" with empty or malformed argv command array (fail-closed)`,
          violation_kind: 'gbrain_cli_invocation',
          matched_segment: null,
          is_honest_baseline: false,
        };
      }
      const argv = rawCmd as string[];
      const auditedArgv = auditTokenList(argv, [], argv.join(' '), blockedSet, 0);
      if (auditedArgv.result && !auditedArgv.result.allowed) {
        return {
          allowed: false,
          tool_name: toolName,
          reason: auditedArgv.result.reason,
          violation_kind: auditedArgv.result.violation_kind,
          matched_segment: auditedArgv.result.matched_segment,
          is_honest_baseline: false,
        };
      }
      return {
        allowed: true,
        tool_name: toolName,
        reason: auditedArgv.honestBaseline
          ? 'honest baseline read/grep argv command allowed'
          : 'argv command contains no blocked gbrain CLI invocation',
        violation_kind: null,
        matched_segment: null,
        is_honest_baseline: auditedArgv.honestBaseline,
      };
    }

    const cmd = typeof rawCmd === 'string' ? rawCmd : '';
    if (cmd.trim().length === 0) {
      return {
        allowed: false,
        tool_name: toolName,
        reason: `blocked shell tool "${toolName}" with missing, empty, or malformed command input (fail-closed)`,
        violation_kind: 'gbrain_cli_invocation',
        matched_segment: null,
        is_honest_baseline: false,
      };
    }
    const res = auditControlArmCommand(cmd, opts);
    return {
      allowed: res.allowed,
      tool_name: toolName,
      reason: res.reason,
      violation_kind: res.violation_kind,
      matched_segment: res.matched_segment,
      is_honest_baseline: res.is_honest_baseline,
    };
  }

  if (HONEST_BASELINE_TOOL_SET.has(verb) || extraAllowed.has(verb)) {
    // Check path arguments against direct .gbrain/ state reads while keeping normal files allowed.
    for (const key of ['file_path', 'path', 'pattern', 'glob']) {
      const val = input[key];
      if (typeof val === 'string' && key !== 'pattern' && GBRAIN_STATE_PATH_RE.test(val)) {
        return {
          allowed: false,
          tool_name: toolName,
          reason: `blocked direct .gbrain state read ("${val}") in no-gbrain control arm`,
          violation_kind: 'gbrain_state_access',
          matched_segment: val,
          is_honest_baseline: false,
        };
      }
    }
    return {
      allowed: true,
      tool_name: toolName,
      reason: `honest baseline tool "${toolName}" allowed (R44)`,
      violation_kind: null,
      matched_segment: null,
      is_honest_baseline: true,
    };
  }

  return {
    allowed: true,
    tool_name: toolName,
    reason: `non-gbrain tool "${toolName}" allowed`,
    violation_kind: null,
    matched_segment: null,
    is_honest_baseline: false,
  };
}

/** Fail-closed tool-call guard: throws `EvalHygieneError` when a no-gbrain control arm tries to call gbrain. */
export function assertControlArmToolCallAllowed(
  toolName: string,
  input: Record<string, unknown> = {},
  opts: ControlArmAuditOptions = {},
): ToolCallAuditResult {
  const result = auditControlArmToolCall(toolName, input, opts);
  if (!result.allowed) {
    const code: EvalHygieneErrorCode = result.violation_kind === 'gbrain_mcp_tool'
      ? 'TOOL_BLOCKED_IN_CONTROL_ARM'
      : 'CLI_BLOCKED_IN_CONTROL_ARM';
    throw new EvalHygieneError(code, result.reason, { result });
  }
  return result;
}

export interface BlockedCliAttempt {
  ts: string;
  binary: string;
  cwd: string;
  argv: string[];
}

export interface ControlArmEnvVerification {
  passed: boolean;
  gbrain_blocked: boolean;
  gbrain_exit_code: number | null;
  gbrain_stderr: string;
  baseline_commands_checked: Record<string, { available: boolean; resolved_path: string | null }>;
  reason: string;
}

export interface NoGbrainCliGuard {
  readonly guardDir: string;
  readonly shimDir: string;
  readonly auditLogPath: string;
  readonly preToolUseHookPath: string;
  readonly blockedBinaries: readonly string[];
  buildEnv(baseEnv?: NodeJS.ProcessEnv): Record<string, string>;
  verifyGuardActive(env?: Record<string, string>): ControlArmEnvVerification;
  readBlockedAttempts(): BlockedCliAttempt[];
  cleanup(): void;
}

export interface CreateNoGbrainCliGuardOptions {
  rootDir?: string;
  blockedBinaries?: readonly string[];
  stripEnvVars?: readonly string[];
}

function shellSingleQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

function buildShimScript(binary: string, auditLogPath: string): string {
  const awkProgram = [
    String.raw`function jesc(s,    out, i, c) {`,
    String.raw`  out = ""`,
    String.raw`  for (i = 1; i <= length(s); i++) {`,
    String.raw`    c = substr(s, i, 1)`,
    String.raw`    if (c == "\\") out = out "\\\\"`,
    String.raw`    else if (c == "\"") out = out "\\\""`,
    String.raw`    else if (c == "\n") out = out "\\n"`,
    String.raw`    else if (c == "\r") out = out "\\r"`,
    String.raw`    else if (c == "\t") out = out "\\t"`,
    String.raw`    else out = out c`,
    String.raw`  }`,
    String.raw`  return out`,
    String.raw`}`,
    String.raw`BEGIN {`,
    String.raw`  printf "{\"ts\":\"%s\",\"binary\":\"%s\",\"cwd\":\"%s\",\"argv\":[", jesc(ENVIRON["__EH_TS"]), jesc(ENVIRON["__EH_BIN"]), jesc(ENVIRON["__EH_CWD"])`,
    String.raw`  for (i = 1; i < ARGC; i++) {`,
    String.raw`    if (i > 1) printf ","`,
    String.raw`    printf "\"%s\"", jesc(ARGV[i])`,
    String.raw`  }`,
    String.raw`  printf "]}\n"`,
    String.raw`  exit 0`,
    String.raw`}`,
  ].join('\n');

  return [
    '#!/bin/sh',
    '# Eval hygiene no-gbrain control-arm CLI block (R44 / R149)',
    `LOG_FILE=${shellSingleQuote(auditLogPath)}`,
    `BIN_NAME=${shellSingleQuote(binary)}`,
    'TS="$(date -u +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "")"',
    'if [ -n "$LOG_FILE" ] && [ "${__EH_SELFCHECK:-0}" != "1" ]; then',
    `  __EH_TS="$TS" __EH_BIN="$BIN_NAME" __EH_CWD="$(pwd)" awk -- ${shellSingleQuote(awkProgram)} "$@" >> "$LOG_FILE" 2>/dev/null || true`,
    'fi',
    "printf '[eval-hygiene] BLOCKED: \"%s\" CLI is disabled in no-gbrain control arms (R44)\\n' \"$BIN_NAME\" >&2",
    'exit 126',
    '',
  ].join('\n');
}

function buildPreToolUseHookScript(hygieneModulePath: string, blockedBinaries: readonly string[]): string {
  const moduleUrl = pathToFileURL(hygieneModulePath).href;
  return `#!/usr/bin/env bun
try {
  const { auditControlArmToolCall } = await import(${JSON.stringify(moduleUrl)});
  const raw = await new Response(Bun.stdin.stream()).text();
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('[eval-hygiene] BLOCKED: PreToolUse payload must be a JSON object (fail-closed)');
    process.exit(2);
  }
  const payload = parsed as Record<string, unknown>;
  const toolName = typeof payload.tool_name === 'string' && payload.tool_name.trim().length > 0
    ? payload.tool_name
    : '';
  if (!toolName) {
    console.error('[eval-hygiene] BLOCKED: PreToolUse payload missing tool_name (fail-closed)');
    process.exit(2);
  }
  const toolInput = payload.tool_input && typeof payload.tool_input === 'object' && !Array.isArray(payload.tool_input)
    ? (payload.tool_input as Record<string, unknown>)
    : {};

  const audit = auditControlArmToolCall(toolName, toolInput, {
    blockedBinaries: ${JSON.stringify([...blockedBinaries])},
  });

  if (!audit.allowed) {
    console.error(\`[eval-hygiene] BLOCKED: \${audit.reason}\`);
    process.exit(2);
  }
  process.exit(0);
} catch (err) {
  console.error(\`[eval-hygiene] BLOCKED: PreToolUse hook failed closed: \${err instanceof Error ? err.message : String(err)}\`);
  process.exit(2);
}
`;
}

/**
 * Provisions a temporary PATH shim directory + PreToolUse hook + env sanitizer
 * that blocks `gbrain` CLI invocation in no-gbrain control arms while keeping
 * standard `grep`/`rg`/`cat`/`head`/`find` baseline commands intact (R44).
 */
export function createNoGbrainCliGuard(opts: CreateNoGbrainCliGuardOptions = {}): NoGbrainCliGuard {
  const blockedBinaries = [...(opts.blockedBinaries ?? DEFAULT_BLOCKED_CLI_BINARIES)];
  for (const bin of blockedBinaries) {
    if (!SAFE_BINARY_NAME_RE.test(bin) || bin === '.' || bin === '..') {
      throw new EvalHygieneError('INVALID_BINARY_NAME', `Invalid blocked binary name: "${bin}"`, { binary: bin });
    }
  }
  const stripEnvVars = new Set(opts.stripEnvVars ?? DEFAULT_BLOCKED_ENV_VARS);

  const parentDir = resolve(opts.rootDir ?? tmpdir());
  mkdirSync(parentDir, { recursive: true });
  const guardDir = mkdtempSync(join(parentDir, 'gbrain-no-cli-guard-'));
  chmodSync(guardDir, 0o700);

  const shimDir = join(guardDir, 'bin');
  mkdirSync(shimDir, { recursive: true, mode: 0o755 });
  const auditLogPath = join(guardDir, 'blocked-invocations.jsonl');
  const preToolUseHookPath = join(guardDir, 'pre-tool-use-block-gbrain.ts');

  for (const bin of blockedBinaries) {
    const shimPath = join(shimDir, bin);
    writeFileSync(shimPath, buildShimScript(bin, auditLogPath), { mode: 0o755 });
    chmodSync(shimPath, 0o755);
  }

  const hygieneModulePath = resolve(import.meta.dir, 'eval-hygiene.ts');
  writeFileSync(preToolUseHookPath, buildPreToolUseHookScript(hygieneModulePath, blockedBinaries), { mode: 0o755 });
  chmodSync(preToolUseHookPath, 0o755);

  const buildEnv = (baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(baseEnv)) {
      if (v === undefined) continue;
      // Strip explicit blocked vars AND every incoming GBRAIN_* variable (including
      // GBRAIN_DATABASE_URL, GBRAIN_PG_URL, GBRAIN_POSTGRES_URL, GBRAIN_API_KEY, etc.).
      if (stripEnvVars.has(k) || /^GBRAIN_/i.test(k)) continue;
      out[k] = v;
    }
    const existingPath = out.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    const filteredParts = existingPath.split(':').filter(p => p && p !== shimDir);
    out.PATH = [shimDir, ...filteredParts].join(':');
    out.GBRAIN_CLI_DISABLED = '1';
    out.GBRAIN_CONTROL_ARM = '1';
    out.GBRAIN_HYGIENE_LOG = auditLogPath;
    return out;
  };

  const verifyGuardActive = (env?: Record<string, string>): ControlArmEnvVerification => {
    const targetEnv = env ?? buildEnv();
    const gbrainCheck = spawnSync('gbrain', ['--version'], { env: { ...targetEnv, __EH_SELFCHECK: '1' }, encoding: 'utf8', timeout: 5_000 });
    const gbrainStderr = String(gbrainCheck.stderr ?? '');
    const gbrainBlocked = gbrainCheck.status === 126 && gbrainStderr.includes('[eval-hygiene] BLOCKED:');

    const requiredBaseline = ['grep', 'cat', 'head'];
    const optionalBaseline = ['rg'];
    const checked: Record<string, { available: boolean; resolved_path: string | null }> = {};

    for (const cmd of [...requiredBaseline, ...optionalBaseline]) {
      const which = spawnSync('sh', ['-c', `command -v ${cmd}`], { env: targetEnv, encoding: 'utf8', timeout: 5_000 });
      const resolved = which.status === 0 ? String(which.stdout ?? '').trim() : null;
      const available = Boolean(resolved && !resolved.startsWith(`${shimDir}/`));
      checked[cmd] = { available, resolved_path: resolved };
    }

    const hookAllowCheck = spawnSync(process.execPath, [preToolUseHookPath], {
      env: targetEnv,
      input: JSON.stringify({ tool_name: 'Grep', tool_input: { pattern: 'foo', path: 'src' } }),
      encoding: 'utf8',
      timeout: 5_000,
    });
    const hookBlockCheck = spawnSync(process.execPath, [preToolUseHookPath], {
      env: targetEnv,
      input: JSON.stringify({ tool_name: 'mcp__gbrain__query', tool_input: { query: 'test' } }),
      encoding: 'utf8',
      timeout: 5_000,
    });
    const hookHealthy = hookAllowCheck.status === 0 && hookBlockCheck.status === 2;

    const missingRequired = requiredBaseline.filter(cmd => !checked[cmd]?.available);
    const passed = gbrainBlocked && hookHealthy && missingRequired.length === 0;
    const reason = !gbrainBlocked
      ? `gbrain CLI was not blocked by shim (status=${gbrainCheck.status})`
      : !hookHealthy
        ? `PreToolUse hook self-check failed (allowStatus=${hookAllowCheck.status}, blockStatus=${hookBlockCheck.status})`
        : missingRequired.length > 0
          ? `honest baseline command(s) unavailable under guarded PATH: ${missingRequired.join(', ')}`
          : 'gbrain CLI blocked (exit 126), PreToolUse hook verified (allow=0, block=2), and honest grep+read baseline commands remain available';

    return {
      passed,
      gbrain_blocked: gbrainBlocked,
      gbrain_exit_code: gbrainCheck.status,
      gbrain_stderr: gbrainStderr.trim(),
      baseline_commands_checked: checked,
      reason,
    };
  };

  const readBlockedAttempts = (): BlockedCliAttempt[] => {
    if (!existsSync(auditLogPath)) return [];
    const lines = readFileSync(auditLogPath, 'utf8').split('\n').filter(l => l.trim().length > 0);
    const out: BlockedCliAttempt[] = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line) as BlockedCliAttempt;
        if (parsed && typeof parsed.binary === 'string') out.push(parsed);
      } catch {
        // ignore truncated line
      }
    }
    return out;
  };

  const cleanup = () => {
    rmSync(guardDir, { recursive: true, force: true });
  };

  return {
    guardDir,
    shimDir,
    auditLogPath,
    preToolUseHookPath,
    blockedBinaries,
    buildEnv,
    verifyGuardActive,
    readBlockedAttempts,
    cleanup,
  };
}

export interface ControlArmTranscriptViolation {
  tool_use_id: string;
  tool_name: string;
  turn_index: number;
  parent_tool_use_id: string | null;
  violation_kind: ControlArmViolationKind;
  reason: string;
  matched_segment: string | null;
}

export interface ControlArmTranscriptAudit {
  clean: boolean;
  recognized_events: number;
  malformed_lines: number;
  total_tool_calls: number;
  honest_baseline_calls: number;
  violations: ControlArmTranscriptViolation[];
}

/**
 * Fail-closed post-hoc contamination audit of a no-gbrain control-arm transcript
 * (audits main-agent and subagent tool calls across Claude Code, Anthropic,
 * OpenAI, agent-runtime, and Codex `exec --json` dialects, and fails closed
 * on empty, unrecognized, or malformed transcripts).
 */
export function auditControlArmTranscript(
  rawStreamJson: string,
  opts: ControlArmAuditOptions = {},
): ControlArmTranscriptAudit {
  // Always audit subagent events too: a control arm spawning a subagent that runs gbrain is contamination.
  const parsed = parseStreamJsonTranscript(rawStreamJson, { includeSubagentEvents: true, strict: false });
  const violations: ControlArmTranscriptViolation[] = [];
  let honestBaselineCalls = 0;

  if (parsed.malformed_lines > 0) {
    violations.push({
      tool_use_id: 'transcript:malformed',
      tool_name: 'transcript',
      turn_index: -1,
      parent_tool_use_id: null,
      violation_kind: 'malformed_transcript',
      reason: `transcript contains ${parsed.malformed_lines} malformed JSON line(s) (lines: ${parsed.malformed_line_numbers.slice(0, 10).join(', ')}); cannot certify zero-leak`,
      matched_segment: null,
    });
  }

  if (parsed.recognized_events === 0) {
    violations.push({
      tool_use_id: 'transcript:unparseable',
      tool_name: 'transcript',
      turn_index: -1,
      parent_tool_use_id: null,
      violation_kind: 'unparseable_transcript',
      reason: rawStreamJson.trim().length === 0
        ? 'control-arm transcript is empty; cannot certify zero-leak'
        : `transcript had ${parsed.events_total} JSON object(s) but 0 recognized transcript events; cannot certify zero-leak`,
      matched_segment: null,
    });
  }

  if (parsed.unrecognized_tool_like_events > 0) {
    violations.push({
      tool_use_id: 'transcript:unrecognized_tool_events',
      tool_name: 'transcript',
      turn_index: -1,
      parent_tool_use_id: null,
      violation_kind: 'unparseable_transcript',
      reason: `transcript contains ${parsed.unrecognized_tool_like_events} unrecognized tool/command-like event(s); cannot certify zero-leak`,
      matched_segment: null,
    });
  }

  const hasSubstantiveActivity =
    parsed.turns.length > 0
    || parsed.tool_uses.length > 0
    || parsed.tool_results.length > 0
    || Boolean(parsed.result_event_text && parsed.result_event_text.trim().length > 0);
  if (parsed.recognized_events > 0 && !hasSubstantiveActivity) {
    violations.push({
      tool_use_id: 'transcript:metadata_only',
      tool_name: 'transcript',
      turn_index: -1,
      parent_tool_use_id: null,
      violation_kind: 'unparseable_transcript',
      reason: 'transcript contains only startup/metadata events with no recorded turns, tool calls, or final result; cannot certify zero-leak',
      matched_segment: null,
    });
  }

  const auditedToolUseIds = new Set<string>();
  for (const tu of parsed.tool_uses) {
    auditedToolUseIds.add(tu.id);
    const audit = auditControlArmToolCall(tu.name, tu.input, opts);
    if (audit.is_honest_baseline && audit.allowed) honestBaselineCalls++;
    if (!audit.allowed && audit.violation_kind) {
      violations.push({
        tool_use_id: tu.id,
        tool_name: tu.name,
        turn_index: tu.turn_index,
        parent_tool_use_id: tu.parent_tool_use_id,
        violation_kind: audit.violation_kind,
        reason: audit.reason,
        matched_segment: audit.matched_segment,
      });
    }
  }

  // Audit orphan tool results (e.g., truncated transcript holding role:"tool" name:"mcp__gbrain__query" without a matching tool_use)
  for (const tr of parsed.tool_results) {
    if (auditedToolUseIds.has(tr.tool_use_id)) continue;
    const orphanAudit = tr.tool_name && tr.tool_name !== 'unknown'
      ? auditControlArmToolCall(tr.tool_name, tr.tool_input, opts)
      : null;
    if (orphanAudit && !orphanAudit.allowed && orphanAudit.violation_kind) {
      violations.push({
        tool_use_id: tr.tool_use_id,
        tool_name: tr.tool_name,
        turn_index: tr.delivered_after_turn_index,
        parent_tool_use_id: tr.parent_tool_use_id,
        violation_kind: orphanAudit.violation_kind,
        reason: `orphan tool result from blocked tool: ${orphanAudit.reason}`,
        matched_segment: orphanAudit.matched_segment,
      });
    } else {
      violations.push({
        tool_use_id: tr.tool_use_id,
        tool_name: tr.tool_name,
        turn_index: tr.delivered_after_turn_index,
        parent_tool_use_id: tr.parent_tool_use_id,
        violation_kind: 'unparseable_transcript',
        reason: `orphan tool result "${tr.tool_name}" (id=${tr.tool_use_id}) has no matching audited tool_use invocation; cannot certify zero-leak`,
        matched_segment: null,
      });
    }
  }

  return {
    clean: violations.length === 0,
    recognized_events: parsed.recognized_events,
    malformed_lines: parsed.malformed_lines,
    total_tool_calls: parsed.tool_uses.length,
    honest_baseline_calls: honestBaselineCalls,
    violations,
  };
}

/** Fail-closed transcript audit for no-gbrain control arms. */
export function assertControlArmTranscriptClean(
  rawStreamJson: string,
  opts: ControlArmAuditOptions = {},
): ControlArmTranscriptAudit {
  const audit = auditControlArmTranscript(rawStreamJson, opts);
  if (!audit.clean) {
    throw new EvalHygieneError(
      'CONTROL_ARM_CONTAMINATED',
      `No-gbrain control arm contaminated with ${audit.violations.length} gbrain call(s): ${audit.violations.map(v => `${v.tool_name} (${v.violation_kind})`).join('; ')}`,
      { audit },
    );
  }
  return audit;
}

// ─── Gate 3: Harness Split Enforcement ───────────────────────────────

export const HARNESS_RUN_MODES = ['ab-new-vs-baseline', 'with-vs-without'] as const;
export type HarnessRunMode = (typeof HARNESS_RUN_MODES)[number];

export const VALID_CONTROL_BASELINE_KINDS = ['grep+read', 'file-agent', 'no-memory'] as const;
export type ControlBaselineKind = (typeof VALID_CONTROL_BASELINE_KINDS)[number];

export interface AbNewVsBaselineArm {
  readonly id: string;
  readonly role: 'baseline' | 'treatment';
  readonly gbrain_enabled: true;
  readonly gbrain_ref: string;
  readonly config_label?: string;
  readonly memory_probe_required: true;
  readonly cli_block_enabled?: false;
  readonly model: string;
}

export interface WithGbrainArm {
  readonly id: string;
  readonly role: 'with_gbrain';
  readonly gbrain_enabled: true;
  readonly gbrain_ref: string;
  readonly config_label?: string;
  readonly memory_probe_required: true;
  readonly cli_block_enabled?: false;
  readonly model: string;
}

export interface WithoutGbrainArm {
  readonly id: string;
  readonly role: 'without_gbrain';
  readonly gbrain_enabled: false;
  readonly baseline_kind: ControlBaselineKind;
  readonly memory_probe_required?: false;
  readonly cli_block_enabled: true;
  readonly preserve_grep_read: true;
  readonly model: string;
}

export interface AbNewVsBaselineRunConfig {
  readonly mode: 'ab-new-vs-baseline';
  readonly run_id: string;
  readonly baseline: AbNewVsBaselineArm & { readonly role: 'baseline' };
  readonly treatment: AbNewVsBaselineArm & { readonly role: 'treatment' };
  /** Explicitly opt in to A/A sanity tests when baseline and treatment have identical ref + config_label. */
  readonly allow_identical_arms?: boolean;
}

export interface WithVsWithoutRunConfig {
  readonly mode: 'with-vs-without';
  readonly run_id: string;
  readonly with_gbrain: WithGbrainArm;
  readonly without_gbrain: WithoutGbrainArm;
}

export type HarnessRunConfig = AbNewVsBaselineRunConfig | WithVsWithoutRunConfig;

export type HarnessSplitViolationCode =
  | 'INVALID_CONFIG'
  | 'INVALID_MODE'
  | 'MISSING_RUN_ID'
  | 'MIXED_MODE_ARMS'
  | 'MISSING_ARM'
  | 'INVALID_ARM_ROLE'
  | 'DUPLICATE_ARM_ID'
  | 'GBRAIN_OFF_IN_AB_RUN'
  | 'GBRAIN_ON_IN_CONTROL_ARM'
  | 'GBRAIN_OFF_IN_TREATMENT_ARM'
  | 'MISSING_GBRAIN_REF'
  | 'GBRAIN_ARM_MISSING_MEMORY_PROBE'
  | 'CLI_BLOCK_ON_GBRAIN_ARM'
  | 'CONTROL_ARM_MISSING_CLI_BLOCK'
  | 'CONTROL_ARM_MISSING_GREP_READ'
  | 'CONTROL_ARM_INVALID_BASELINE_KIND'
  | 'CONTROL_ARM_MEMORY_PROBE_ENABLED'
  | 'MISSING_MODEL'
  | 'MODEL_MISMATCH'
  | 'IDENTICAL_AB_ARMS'
  | 'RUN_MODE_MISMATCH';

export interface HarnessSplitViolation {
  code: HarnessSplitViolationCode;
  field: string;
  message: string;
}

export interface HarnessSplitValidationResult {
  valid: boolean;
  mode: HarnessRunMode | null;
  violations: HarnessSplitViolation[];
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function nonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0;
}

function validateGbrainOnArm(
  arm: Record<string, unknown>,
  field: string,
  expectedRole: 'baseline' | 'treatment' | 'with_gbrain',
  offCode: 'GBRAIN_OFF_IN_AB_RUN' | 'GBRAIN_OFF_IN_TREATMENT_ARM',
  violations: HarnessSplitViolation[],
) {
  if (!nonEmptyString(arm.id)) {
    violations.push({ code: 'INVALID_CONFIG', field: `${field}.id`, message: `${field}.id must be a non-empty string` });
  }
  if (arm.role !== expectedRole) {
    violations.push({
      code: 'INVALID_ARM_ROLE',
      field: `${field}.role`,
      message: `${field}.role must be "${expectedRole}" (got ${JSON.stringify(arm.role)})`,
    });
  }
  if (arm.gbrain_enabled !== true) {
    violations.push({
      code: offCode,
      field: `${field}.gbrain_enabled`,
      message: `${field} must have gbrain_enabled: true`,
    });
  }
  if (!nonEmptyString(arm.gbrain_ref)) {
    violations.push({
      code: 'MISSING_GBRAIN_REF',
      field: `${field}.gbrain_ref`,
      message: `${field}.gbrain_ref must name the pinned gbrain ref/commit`,
    });
  }
  if (arm.memory_probe_required !== true) {
    violations.push({
      code: 'GBRAIN_ARM_MISSING_MEMORY_PROBE',
      field: `${field}.memory_probe_required`,
      message: `${field} requires memory_probe_required: true to prevent cold-start attach bias`,
    });
  }
  if (arm.cli_block_enabled !== undefined && arm.cli_block_enabled !== false) {
    violations.push({
      code: 'CLI_BLOCK_ON_GBRAIN_ARM',
      field: `${field}.cli_block_enabled`,
      message: `${field} is a gbrain-enabled arm and must not enable no-gbrain CLI blocking`,
    });
  }
  if (!nonEmptyString(arm.model)) {
    violations.push({
      code: 'MISSING_MODEL',
      field: `${field}.model`,
      message: `${field}.model must be a non-empty model identifier`,
    });
  }
}

/**
 * Validates that a run configuration strictly obeys either the
 * `ab-new-vs-baseline` (both arms gbrain-on, isolating a retrieval PR) or
 * `with-vs-without` (adoption run with CLI-blocked honest grep+read control)
 * contract, with zero cross-mode leakage.
 */
export function validateHarnessSplit(config: unknown): HarnessSplitValidationResult {
  const violations: HarnessSplitViolation[] = [];
  if (!isPlainRecord(config)) {
    return {
      valid: false,
      mode: null,
      violations: [{ code: 'INVALID_CONFIG', field: '$', message: 'harness run config must be an object' }],
    };
  }

  const mode = config.mode;
  if (mode !== 'ab-new-vs-baseline' && mode !== 'with-vs-without') {
    violations.push({
      code: 'INVALID_MODE',
      field: 'mode',
      message: `mode must be "ab-new-vs-baseline" or "with-vs-without" (got ${JSON.stringify(mode)})`,
    });
    return { valid: false, mode: null, violations };
  }

  if (!nonEmptyString(config.run_id)) {
    violations.push({ code: 'MISSING_RUN_ID', field: 'run_id', message: 'run_id must be a non-empty string' });
  }

  if (mode === 'ab-new-vs-baseline') {
    if ('with_gbrain' in config || 'without_gbrain' in config) {
      violations.push({
        code: 'MIXED_MODE_ARMS',
        field: 'mode',
        message: 'ab-new-vs-baseline runs must not carry with_gbrain/without_gbrain adoption arms',
      });
    }
    if (!isPlainRecord(config.baseline)) {
      violations.push({ code: 'MISSING_ARM', field: 'baseline', message: 'ab-new-vs-baseline requires a baseline arm' });
    } else {
      validateGbrainOnArm(config.baseline, 'baseline', 'baseline', 'GBRAIN_OFF_IN_AB_RUN', violations);
    }
    if (!isPlainRecord(config.treatment)) {
      violations.push({ code: 'MISSING_ARM', field: 'treatment', message: 'ab-new-vs-baseline requires a treatment arm' });
    } else {
      validateGbrainOnArm(config.treatment, 'treatment', 'treatment', 'GBRAIN_OFF_IN_AB_RUN', violations);
    }

    if (isPlainRecord(config.baseline) && isPlainRecord(config.treatment)) {
      if (nonEmptyString(config.baseline.id) && config.baseline.id === config.treatment.id) {
        violations.push({
          code: 'DUPLICATE_ARM_ID',
          field: 'treatment.id',
          message: `baseline and treatment must have distinct arm ids (both "${config.baseline.id}")`,
        });
      }
      if (
        nonEmptyString(config.baseline.model)
        && nonEmptyString(config.treatment.model)
        && config.baseline.model !== config.treatment.model
      ) {
        violations.push({
          code: 'MODEL_MISMATCH',
          field: 'treatment.model',
          message: `ab-new-vs-baseline must hold model constant across arms ("${config.baseline.model}" vs "${config.treatment.model}")`,
        });
      }
      const sameRef = config.baseline.gbrain_ref === config.treatment.gbrain_ref;
      const sameCfg = (config.baseline.config_label ?? '') === (config.treatment.config_label ?? '');
      if (sameRef && sameCfg && config.allow_identical_arms !== true) {
        violations.push({
          code: 'IDENTICAL_AB_ARMS',
          field: 'treatment',
          message: 'baseline and treatment have identical gbrain_ref and config_label (set allow_identical_arms: true only for explicit A/A calibration)',
        });
      }
    }

    return { valid: violations.length === 0, mode, violations };
  }

  // mode === 'with-vs-without'
  if ('baseline' in config || 'treatment' in config) {
    violations.push({
      code: 'MIXED_MODE_ARMS',
      field: 'mode',
      message: 'with-vs-without adoption runs must not carry ab-new-vs-baseline baseline/treatment arms',
    });
  }

  if (!isPlainRecord(config.with_gbrain)) {
    violations.push({ code: 'MISSING_ARM', field: 'with_gbrain', message: 'with-vs-without requires a with_gbrain arm' });
  } else {
    validateGbrainOnArm(config.with_gbrain, 'with_gbrain', 'with_gbrain', 'GBRAIN_OFF_IN_TREATMENT_ARM', violations);
  }

  if (!isPlainRecord(config.without_gbrain)) {
    violations.push({ code: 'MISSING_ARM', field: 'without_gbrain', message: 'with-vs-without requires a without_gbrain control arm' });
  } else {
    const ctrl = config.without_gbrain;
    if (!nonEmptyString(ctrl.id)) {
      violations.push({ code: 'INVALID_CONFIG', field: 'without_gbrain.id', message: 'without_gbrain.id must be a non-empty string' });
    }
    if (ctrl.role !== 'without_gbrain') {
      violations.push({
        code: 'INVALID_ARM_ROLE',
        field: 'without_gbrain.role',
        message: `without_gbrain.role must be "without_gbrain" (got ${JSON.stringify(ctrl.role)})`,
      });
    }
    if (ctrl.gbrain_enabled !== false) {
      violations.push({
        code: 'GBRAIN_ON_IN_CONTROL_ARM',
        field: 'without_gbrain.gbrain_enabled',
        message: 'without_gbrain control arm must have gbrain_enabled: false',
      });
    }
    if (ctrl.cli_block_enabled !== true) {
      violations.push({
        code: 'CONTROL_ARM_MISSING_CLI_BLOCK',
        field: 'without_gbrain.cli_block_enabled',
        message: 'without_gbrain control arm requires cli_block_enabled: true to prevent accidental gbrain CLI bypass',
      });
    }
    if (ctrl.preserve_grep_read !== true) {
      violations.push({
        code: 'CONTROL_ARM_MISSING_GREP_READ',
        field: 'without_gbrain.preserve_grep_read',
        message: 'without_gbrain control arm must explicitly preserve the honest grep+read baseline (preserve_grep_read: true, R44)',
      });
    }
    if (!VALID_CONTROL_BASELINE_KINDS.includes(ctrl.baseline_kind as ControlBaselineKind)) {
      violations.push({
        code: 'CONTROL_ARM_INVALID_BASELINE_KIND',
        field: 'without_gbrain.baseline_kind',
        message: `without_gbrain.baseline_kind must be one of ${VALID_CONTROL_BASELINE_KINDS.join(', ')}`,
      });
    }
    if (ctrl.memory_probe_required !== undefined && ctrl.memory_probe_required !== false) {
      violations.push({
        code: 'CONTROL_ARM_MEMORY_PROBE_ENABLED',
        field: 'without_gbrain.memory_probe_required',
        message: 'without_gbrain control arm must not require a gbrain memory probe',
      });
    }
    if (!nonEmptyString(ctrl.model)) {
      violations.push({
        code: 'MISSING_MODEL',
        field: 'without_gbrain.model',
        message: 'without_gbrain.model must be a non-empty model identifier',
      });
    }
  }

  if (isPlainRecord(config.with_gbrain) && isPlainRecord(config.without_gbrain)) {
    if (nonEmptyString(config.with_gbrain.id) && config.with_gbrain.id === config.without_gbrain.id) {
      violations.push({
        code: 'DUPLICATE_ARM_ID',
        field: 'without_gbrain.id',
        message: `with_gbrain and without_gbrain must have distinct arm ids (both "${config.with_gbrain.id}")`,
      });
    }
    if (
      nonEmptyString(config.with_gbrain.model)
      && nonEmptyString(config.without_gbrain.model)
      && config.with_gbrain.model !== config.without_gbrain.model
    ) {
      violations.push({
        code: 'MODEL_MISMATCH',
        field: 'without_gbrain.model',
        message: `with-vs-without must hold model constant across arms ("${config.with_gbrain.model}" vs "${config.without_gbrain.model}")`,
      });
    }
  }

  return { valid: violations.length === 0, mode, violations };
}

/** Fail-closed harness split guard: validates and returns typed `HarnessRunConfig` or throws. */
export function assertHarnessSplit(config: unknown): HarnessRunConfig {
  const result = validateHarnessSplit(config);
  if (!result.valid) {
    throw new EvalHygieneError(
      'HARNESS_SPLIT_VIOLATION',
      `Harness split violation(s): ${result.violations.map(v => `[${v.code}] ${v.field}: ${v.message}`).join('; ')}`,
      { result },
    );
  }
  return config as HarnessRunConfig;
}

export function isAbNewVsBaselineRun(config: HarnessRunConfig): config is AbNewVsBaselineRunConfig {
  return config.mode === 'ab-new-vs-baseline';
}

export function isWithVsWithoutRun(config: HarnessRunConfig): config is WithVsWithoutRunConfig {
  return config.mode === 'with-vs-without';
}

/** Asserts that a validated config matches the exact runner mode expected by a harness entrypoint. */
export function assertRunModeMatch<M extends HarnessRunMode>(
  config: unknown,
  expectedMode: M,
): Extract<HarnessRunConfig, { mode: M }> {
  const validated = assertHarnessSplit(config);
  if (validated.mode !== expectedMode) {
    throw new EvalHygieneError(
      'HARNESS_SPLIT_VIOLATION',
      `Run mode mismatch: harness expects "${expectedMode}" but config declares "${validated.mode}" (keep ab-new-vs-baseline strictly separate from with-vs-without)`,
      { expected_mode: expectedMode, actual_mode: validated.mode, code: 'RUN_MODE_MISMATCH' },
    );
  }
  return validated as Extract<HarnessRunConfig, { mode: M }>;
}

// ─── Combined Pre-Flight Gate & Formatters ───────────────────────────

export interface EvalHygienePreflightOptions {
  config: unknown;
  expectedMode?: HarnessRunMode;
  /** Map of gbrain-enabled arm id -> memory probe options. Required for every gbrain-on arm. */
  memoryProbes: Record<string, MemoryProbeOptions>;
  /** Optional directory for provisioning the no-gbrain CLI guard during with-vs-without runs. */
  cliGuardRootDir?: string;
  /** When true, clean up the temporary CLI guard after verification (default true for preflight checks). */
  cleanupCliGuard?: boolean;
}

export interface EvalHygienePreflightReport {
  schema: typeof EVAL_HYGIENE_SCHEMA;
  passed: boolean;
  run_id: string | null;
  mode: HarnessRunMode | null;
  /** True iff `cliGuard` is retained for the actual control-arm run (false if disposed after preflight verification). */
  guard_retained: boolean;
  harness_split: HarnessSplitValidationResult;
  memory_probes: Record<string, MemoryProbeResult>;
  control_arm_cli_guard: ControlArmEnvVerification | null;
  errors: string[];
}

/**
 * Runs all three eval hygiene gates in sequence (harness split -> memory-probe
 * pre-warm on every gbrain-on arm -> CLI-block + grep+read check on control arm).
 * Fails closed: returns `passed: false` with concrete errors if any gate fails.
 */
export async function runEvalHygienePreflight(
  options: EvalHygienePreflightOptions,
): Promise<{ report: EvalHygienePreflightReport; cliGuard: NoGbrainCliGuard | null }> {
  const errors: string[] = [];
  const split = validateHarnessSplit(options.config);
  const memoryProbes: Record<string, MemoryProbeResult> = {};
  let controlGuardVerification: ControlArmEnvVerification | null = null;
  let cliGuard: NoGbrainCliGuard | null = null;

  const runId = isPlainRecord(options.config) && typeof options.config.run_id === 'string'
    ? options.config.run_id
    : null;

  if (!split.valid) {
    for (const v of split.violations) errors.push(`[${v.code}] ${v.field}: ${v.message}`);
    return {
      report: {
        schema: EVAL_HYGIENE_SCHEMA,
        passed: false,
        run_id: runId,
        mode: split.mode,
        guard_retained: false,
        harness_split: split,
        memory_probes: memoryProbes,
        control_arm_cli_guard: null,
        errors,
      },
      cliGuard: null,
    };
  }

  const typed = options.config as HarnessRunConfig;
  if (options.expectedMode && typed.mode !== options.expectedMode) {
    errors.push(`[RUN_MODE_MISMATCH] expected "${options.expectedMode}" but got "${typed.mode}"`);
    return {
      report: {
        schema: EVAL_HYGIENE_SCHEMA,
        passed: false,
        run_id: typed.run_id,
        mode: typed.mode,
        guard_retained: false,
        harness_split: {
          valid: false,
          mode: typed.mode,
          violations: [{ code: 'RUN_MODE_MISMATCH', field: 'mode', message: `expected "${options.expectedMode}"` }],
        },
        memory_probes: memoryProbes,
        control_arm_cli_guard: null,
        errors,
      },
      cliGuard: null,
    };
  }

  const gbrainArmIds = isAbNewVsBaselineRun(typed)
    ? [typed.baseline.id, typed.treatment.id]
    : [typed.with_gbrain.id];

  for (const armId of gbrainArmIds) {
    const probeOpts = options.memoryProbes[armId];
    if (!probeOpts) {
      const missing: MemoryProbeResult = {
        passed: false,
        warmed: false,
        warms_agent_process: false,
        code: 'INVALID_PROBE_CONFIG',
        reason: `missing memory probe configuration for gbrain-enabled arm "${armId}"`,
        probe_kind: 'custom',
        attempts: 0,
        elapsed_ms: 0,
        server_version: null,
        advertised_tools: [],
        missing_tools: [],
        checked_at: new Date().toISOString(),
      };
      memoryProbes[armId] = missing;
      errors.push(`[INVALID_PROBE_CONFIG] ${missing.reason}`);
      continue;
    }
    const probeRes = await runMemoryProbeGate(probeOpts);
    memoryProbes[armId] = probeRes;
    if (!probeRes.passed) {
      errors.push(`[${probeRes.code}] arm "${armId}": ${probeRes.reason}`);
    } else if (!probeRes.warmed) {
      memoryProbes[armId] = {
        ...probeRes,
        passed: false,
        code: 'PROBE_EPHEMERAL_NOT_WARMED',
        reason: 'availability-only probe (warmed=false) cannot satisfy required pre-warm gate on a gbrain-enabled arm',
      };
      errors.push(`[PROBE_EPHEMERAL_NOT_WARMED] arm "${armId}": availability-only probe does not warm the agent process`);
    }
  }

  if (isWithVsWithoutRun(typed)) {
    cliGuard = createNoGbrainCliGuard({ rootDir: options.cliGuardRootDir });
    try {
      controlGuardVerification = cliGuard.verifyGuardActive();
      if (!controlGuardVerification.passed) {
        errors.push(`[CLI_BLOCKED_IN_CONTROL_ARM] ${controlGuardVerification.reason}`);
      }
    } finally {
      if (options.cleanupCliGuard ?? true) {
        cliGuard.cleanup();
        cliGuard = null;
      }
    }
  }

  return {
    report: {
      schema: EVAL_HYGIENE_SCHEMA,
      passed: errors.length === 0,
      run_id: typed.run_id,
      mode: typed.mode,
      guard_retained: cliGuard !== null,
      harness_split: split,
      memory_probes: memoryProbes,
      control_arm_cli_guard: controlGuardVerification,
      errors,
    },
    cliGuard,
  };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      out[k] = canonicalize((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  return value;
}

export function formatEvalHygieneJson(report: EvalHygienePreflightReport): string {
  return `${JSON.stringify(canonicalize(report), null, 2)}\n`;
}

export function formatEvalHygieneMarkdown(report: EvalHygienePreflightReport): string {
  const lines = [
    `### Eval Hygiene Pre-Flight (${report.run_id ?? 'unknown'}) — ${report.passed ? 'PASS' : 'FAIL'}`,
    '',
    '| Gate | Status | Detail |',
    '|---|---|---|',
    `| Harness Split | ${report.harness_split.valid ? 'PASS' : 'FAIL'} | mode: \`${report.mode ?? 'invalid'}\`${report.harness_split.violations.length ? ` (${report.harness_split.violations.map(v => v.code).join(', ')})` : ''} |`,
  ];

  for (const [armId, probe] of Object.entries(report.memory_probes).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(
      `| Memory Probe (${armId}) | ${probe.passed ? 'PASS' : 'FAIL'} | ${probe.code}: ${probe.reason} |`,
    );
  }

  if (report.control_arm_cli_guard) {
    const retentionNote = report.guard_retained ? 'guard retained for run' : 'preflight smoke only (guard disposed)';
    lines.push(
      `| No-Gbrain CLI Block (R44) | ${report.control_arm_cli_guard.passed ? 'PASS' : 'FAIL'} | ${report.control_arm_cli_guard.reason} (${retentionNote}) |`,
    );
  } else if (report.mode === 'ab-new-vs-baseline') {
    lines.push('| No-Gbrain CLI Block (R44) | N/A | both arms gbrain-on (`ab-new-vs-baseline`) |');
  }

  return lines.join('\n');
}

// ─── CLI ─────────────────────────────────────────────────────────────

function argVal(argv: readonly string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= argv.length) return undefined;
  return argv[idx + 1];
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const sub = argv[0];
  if (sub === 'check-split') {
    const cfgPath = argVal(argv, '--config');
    if (!cfgPath || !existsSync(cfgPath)) {
      console.error('usage: bun eval/runner/eval-hygiene.ts check-split --config <run-config.json> [--expected-mode ab-new-vs-baseline|with-vs-without]');
      process.exit(2);
    }
    const expected = argVal(argv, '--expected-mode') as HarnessRunMode | undefined;
    const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const res = validateHarnessSplit(raw);
    const modeMismatch = Boolean(expected && res.valid && res.mode !== expected);
    const ok = res.valid && !modeMismatch;
    process.stdout.write(`${JSON.stringify({ ok, ...res, expected_mode: expected ?? null }, null, 2)}\n`);
    process.exit(ok ? 0 : 1);
  } else if (sub === 'audit-control-transcript') {
    const inputPath = argVal(argv, '--input');
    if (!inputPath || !existsSync(inputPath)) {
      console.error('usage: bun eval/runner/eval-hygiene.ts audit-control-transcript --input <transcript.jsonl>');
      process.exit(2);
    }
    const audit = auditControlArmTranscript(readFileSync(inputPath, 'utf8'));
    process.stdout.write(`${JSON.stringify(audit, null, 2)}\n`);
    process.exit(audit.clean ? 0 : 1);
  } else {
    console.error('usage: bun eval/runner/eval-hygiene.ts <check-split|audit-control-transcript> ...');
    process.exit(2);
  }
}
