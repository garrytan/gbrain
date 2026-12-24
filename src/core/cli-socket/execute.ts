/**
 * Serve-side execution of one warm CLI request. Shared ops run through the
 * operation's own handler with the trusted local CLI context (remote: false),
 * built the way src/cli/main.ts makeContext builds it but with the CLI's cwd
 * and GBRAIN_SOURCE instead of the serve's. The result goes back as data and
 * the CLI renders it with the cold path's renderer, so the printed bytes come
 * from the same code. `recall` runs its op-backed forms the same way.
 */
import type { Notice } from '../agent-output.ts';
import { buildGatewayConfig } from '../ai/build-gateway-config.ts';
import { freshGatewayConfig, requireConfig, withPinnedGateway } from '../ai/gateway.ts';
import type { AIGatewayConfig } from '../ai/types.ts';
import { AIConfigError } from '../ai/errors.ts';
import { takeChatFallbackHopNotices } from '../ai/fallback-hop-queue.ts';
import { recallInteropNotices } from '../interop-notices.ts';
import { privateItemsNotices } from '../private-mark-notice.ts';
import { DEFAULT_CLI_OPTIONS } from '../cli-options.ts';
import { isThinClient, loadConfig, loadConfigWithEngine, type GBrainConfig } from '../config.ts';
import { requestConfigRows, withRequestConfigSnapshot } from '../config-snapshot.ts';
import { FILE_CONFIG_BY_ENGINE } from '../published-config.ts';
import { readHnswIterativeScan, resolveHnswIterativeScan } from '../search/hnsw-iterative-scan.ts';
import { readVectorHalfvecIndex, resolveVectorHalfvecIndex } from '../search/vector-halfvec-index.ts';
import { readVectorLegacyGuard, resolveVectorLegacyGuard } from '../search/vector-legacy-guard.ts';
import type { BrainEngine } from '../engine.ts';
import { operationsByName } from '../operations.ts';
import { OperationError, opOwnsSource, type Operation, type OperationContext } from '../ops/contract.ts';
import { currentCliWriteWait } from '../persistence/write-wait.ts';
import { localFederatedSourceIds, resolveSourceWithTier, SourceTargetError } from '../source-resolver.ts';
import { OperationTimeoutError, withTimeout } from '../timeout.ts';
import { bigintToStringReplacer } from '../utils.ts';
import { OutputCapture, withOutputCapture } from './output-capture.ts';
import { withRequestSignal } from '../request-signal.ts';
import { withResponseDeferral } from '../background-work.ts';
import { recordLiveCliOpEpisodeFireAndForget } from '../episodes/live-hooks.ts';
import { resolveLiveHookBrainId } from '../episodes/personal-default.ts';
import { claudeLoginMismatch, providerEnv, routingMismatch, type CliSocketIdentity } from './identity.ts';
import { DEFAULT_READ_WALLCLOCK_MS, MAX_ROUND_TRIP_MS, MODEL_SETTINGS_REFUSAL, refusalFor, SEARCH_SETTINGS_REFUSAL, SETTINGS_UNREADABLE, serializeOperationError, warmRoundTripTimeout, type CliSocketRequest, type ResultFrame } from './protocol.ts';

/** File config merged with the DB plane, read fresh for every request (inside its config snapshot), as a cold CLI reads it at connect. */
export async function mergedRequestConfig(engine: BrainEngine): Promise<GBrainConfig> {
  const fileConfig = loadConfig() || { engine: 'postgres' as const };
  try {
    return (await loadConfigWithEngine(engine, fileConfig)) ?? fileConfig;
  } catch (err) {
    console.warn(
      `[config] DB-plane merge failed; using file/env config only. ` +
      `Values set via \`gbrain config set\` will not apply to this command: ` +
      `${(err as Error).message}`,
    );
    return fileConfig;
  }
}

/** Why the serve must not answer a request with the settings it holds, or null when they are still the brain's; `merged` is the request's config. */
export type SettingsCheck = (engine: BrainEngine, merged: GBrainConfig, cli: CliSocketIdentity) => Promise<string | null>;

/**
 * Null while this serve runs on what a cold CLI would load now. It takes its AI gateway once, when it connects, and a few
 * search settings at its first search, so after `gbrain config set models.expansion ...` (a database row, which no
 * identity part carries) it would still send query text to the model it started with. A failed settings read is a
 * refusal: the merge treats a row it could not read as unset. The search settings are taken here, last and before they are
 * compared, so two first requests with different settings cannot both pass. Reads answer from the request's config snapshot.
 */
export const settingsRefusal: SettingsCheck = async (engine, merged, cli) => {
  const rows = await requestConfigRows(engine);
  if (!rows) return SETTINGS_UNREADABLE;
  const env = process.env;
  const comparable = (config: AIGatewayConfig) => JSON.stringify({ ...config, env: providerEnv().map(name => config.env[name] ?? null) });
  try {
    if (comparable(await freshGatewayConfig(engine, buildGatewayConfig(merged))) !== comparable(requireConfig())) return MODEL_SETTINGS_REFUSAL;
    const account = routingMismatch(cli, env, requireConfig().env) ?? claudeLoginMismatch(cli, env, [requireConfig(), merged, rows]);
    if (account) return refusalFor(account);
  } catch (error) {
    if (error instanceof AIConfigError) return MODEL_SETTINGS_REFUSAL; // the cold path reports the unusable model
    throw error;
  }
  if (resolveHnswIterativeScan(engine, merged) !== readHnswIterativeScan(merged).mode
    || resolveVectorLegacyGuard(engine, merged) !== readVectorLegacyGuard(merged).enabled
    || resolveVectorHalfvecIndex(engine, merged) !== readVectorHalfvecIndex(merged).enabled) return SEARCH_SETTINGS_REFUSAL;
  return null;
};

/** The CLI's OperationContext for one request: makeContext's fields, with the caller's routing. */
export async function cliRequestContext(engine: BrainEngine, params: Record<string, unknown>, op: Pick<Operation, 'params'>,
  request: Pick<CliSocketRequest, 'routing' | 'cli'>, config: GBrainConfig | Promise<GBrainConfig>,
  sinks: { emitResponseMeta: (key: string, value: unknown) => void; emitNotice: (notice: Notice) => void }): Promise<OperationContext> {
  const merged = Promise.resolve(config);
  merged.catch(() => {});
  let sourceId: string | undefined;
  let localFederated: string[] | undefined;
  let sourceImplicit = true;
  let sourceFromCheckout = false;
  const explicit = opOwnsSource(op) ? null : (params.source as string | undefined) ?? null;
  const env = request.routing.source_env ?? undefined;
  try {
    const resolved = await resolveSourceWithTier(engine, explicit, request.routing.cwd, { env });
    sourceId = resolved.source_id;
    sourceImplicit = resolved.tier !== 'flag' && resolved.tier !== 'env' && resolved.tier !== 'dotfile';
    sourceFromCheckout = resolved.tier === 'local_path';
    localFederated = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier);
  } catch (err) {
    if (explicit || err instanceof SourceTargetError) throw err;
    sourceId = undefined;
  }
  return {
    engine,
    config: await merged,
    logger: { info: (...args: unknown[]) => console.log(...args), warn: (...args: unknown[]) => console.warn(...args), error: (...args: unknown[]) => console.error(...args) },
    dryRun: (params.dry_run as boolean) || false,
    remote: false, admissionOrigin: 'interactive',
    cliOpts: { ...DEFAULT_CLI_OPTIONS, quiet: request.cli.quiet, timeoutMs: request.cli.timeout_ms },
    writeWaitMs: currentCliWriteWait().waitMs,
    sourceId: sourceId ?? 'default',
    brainId: 'host',
    ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
    ...(sourceImplicit ? { localSourceImplicit: true } : {}),
    ...(sourceImplicit && sourceFromCheckout ? { localSourceFromCheckout: true } : {}),
    emitResponseMeta: sinks.emitResponseMeta,
    emitNotice: sinks.emitNotice,
  } as OperationContext;
}

/** Only a plain OperationError round-trips exactly; subclasses and driver errors send the CLI to its cold path. */
function errorFrame(error: unknown, capture: OutputCapture): ResultFrame {
  if (error instanceof OperationError && error.constructor === OperationError && !('consent' in error)) {
    return { v: 1, kind: 'error', error: serializeOperationError(error), output: capture.chunks };
  }
  return { v: 1, kind: 'fallback', reason: 'unportable_error' };
}

/** The promises a request started; the serve counts the request as active until every one settles, even after a timeout answered it. */
type Work = Promise<unknown>[];

function track<T>(work: Work, promise: Promise<T>): Promise<T> {
  work.push(promise);
  return promise;
}

/** The round trip reached its cap: cancel the request's remaining work (request-signal.ts) and answer a retryable timeout. */
function roundTripTimeout(request: CliSocketRequest, ms: number, cancel: AbortController, capture: OutputCapture): ResultFrame {
  cancel.abort(new Error('round_trip_cap'));
  return { v: 1, kind: 'error', error: serializeOperationError(warmRoundTripTimeout(request.command, ms, 'serve')), output: capture.chunks };
}

const wallclock = (request: CliSocketRequest) => Math.min(MAX_ROUND_TRIP_MS, request.cli.timeout_ms ?? DEFAULT_READ_WALLCLOCK_MS);

async function runOp(engine: BrainEngine, request: Extract<CliSocketRequest, { kind: 'op' }>, capture: OutputCapture, work: Work, cancel: AbortController, check: SettingsCheck): Promise<ResultFrame> {
  const op = operationsByName[request.op];
  if (!op || op.scope !== 'read' || op.mutating) return { v: 1, kind: 'fallback', reason: 'not_a_read_op' };
  const params = request.params;
  const wallclockMs = wallclock(request);
  let meta: Record<string, unknown> | null = null;
  const notices: Notice[] = [];
  const sinks = {
    emitResponseMeta: (key: string, value: unknown) => { if (key === 'retrieval' && value !== null && typeof value === 'object') meta = value as Record<string, unknown>; },
    emitNotice: (notice: Notice) => { notices.push(notice); },
  };
  let stage = `gbrain ${request.command}: context`;
  let ctx: OperationContext | undefined;
  const opStartedAt = Date.now();
  try {
    // GBRA-156: the merged config and the source resolution read the request's snapshot together (one round trip).
    ctx = await withTimeout(track(work, cliRequestContext(engine, params, op, request, mergedRequestConfig(engine), sinks)), wallclockMs, stage);
    const refusal = await withTimeout(track(work, check(engine, ctx.config, request.identity)), wallclockMs, stage);
    if (refusal) return { v: 1, kind: 'fallback', reason: refusal };
    stage = `gbrain ${request.command}`;
    const raw = await withTimeout(track(work, op.handler(ctx, params)), wallclockMs, stage);
    // src/cli/main.ts runSharedOperation: captureRetrievalNotices after the handler, before the JSON round trip.
    const retrieval = op.name === 'search' || op.name === 'query'
      ? recallInteropNotices(op.name, raw, { retrieval: meta ?? {} }, params, { config: ctx.config, transport: 'cli' })
      : [];
    notices.push(...await privateItemsNotices(engine, op, raw, ctx, meta));
    const result = JSON.parse(JSON.stringify(raw, bigintToStringReplacer) ?? 'null');
    const inBandError = typeof result === 'object' && result !== null && (result as { status?: unknown }).status === 'error';
    const isCorrection = op.name === 'correct' || (op.name === 'remember' && Boolean(params.replaces));
    if (!isThinClient(ctx.config)) {
      try {
        recordLiveCliOpEpisodeFireAndForget({
          engine,
          remote: ctx.remote,
          brainId: resolveLiveHookBrainId(),
          dryRun: ctx.dryRun,
          opName: op.name,
        runtime: 'warm-cli',
        ok: !inBandError,
        durationMs: Date.now() - opStartedAt,
        errorCode: inBandError
          ? (typeof (result as { code?: unknown }).code === 'string'
            ? (result as { code: string }).code
            : typeof (result as { error_code?: unknown }).error_code === 'string'
              ? (result as { error_code: string }).error_code
              : undefined)
          : undefined,
          isCorrection,
          voiceRef: typeof params.voice_ref === 'string' ? params.voice_ref : undefined,
        });
      } catch { // silent-read-ok: live episode hook never turns a completed warm CLI op into an error frame
      }
    }
    return { v: 1, kind: 'result', result, meta, notices: [...notices, ...retrieval, ...takeChatFallbackHopNotices()], output: capture.chunks };
  } catch (error) {
    const isCorrection = op.name === 'correct' || (op.name === 'remember' && Boolean(params.replaces));
    if (error instanceof OperationTimeoutError) {
      if (ctx && !isThinClient(ctx.config)) {
        try {
          recordLiveCliOpEpisodeFireAndForget({
            engine,
            remote: ctx.remote,
            brainId: resolveLiveHookBrainId(),
            dryRun: ctx.dryRun,
            opName: op.name,
            runtime: 'warm-cli',
            ok: false,
            timedOut: true,
            durationMs: Date.now() - opStartedAt,
            errorCode: 'timed_out',
            isCorrection,
            voiceRef: typeof params.voice_ref === 'string' ? params.voice_ref : undefined,
          });
        } catch { // silent-read-ok: best-effort warm CLI timeout hook
        }
      }
      return roundTripTimeout(request, wallclockMs, cancel, capture);
    }
    if (op.name === 'get_page' && (error as { code?: unknown })?.code === 'page_body_segmented') return { v: 1, kind: 'fallback', reason: 'segmented_page' };
    const frame = errorFrame(error, capture);
    if (ctx && frame.kind !== 'fallback' && !isThinClient(ctx.config)) {
      try {
        recordLiveCliOpEpisodeFireAndForget({
          engine,
          remote: ctx.remote,
          brainId: resolveLiveHookBrainId(),
          dryRun: ctx.dryRun,
          opName: op.name,
          runtime: 'warm-cli',
          ok: false,
          durationMs: Date.now() - opStartedAt,
          errorCode: typeof (error as { code?: unknown })?.code === 'string' ? (error as { code: string }).code : undefined,
          isCorrection,
          voiceRef: typeof params.voice_ref === 'string' ? params.voice_ref : undefined,
        });
      } catch { // silent-read-ok: best-effort warm CLI error hook
      }
    }
    return frame;
  }
}

async function runRecall(engine: BrainEngine, request: Extract<CliSocketRequest, { kind: 'recall' }>, capture: OutputCapture, work: Work, cancel: AbortController, check: SettingsCheck): Promise<ResultFrame> {
  const { recallVerbForCaller } = await import('../../commands/recall.ts');
  const wallclockMs = wallclock(request);
  const opStartedAt = Date.now();
  const emitRecallFailure = (opts: { timedOut?: boolean; errorCode?: string }) => {
    try {
      recordLiveCliOpEpisodeFireAndForget({
        engine,
        remote: false,
        brainId: resolveLiveHookBrainId(),
        opName: 'recall',
        runtime: 'warm-cli',
        ok: false,
        timedOut: opts.timedOut,
        durationMs: Date.now() - opStartedAt,
        errorCode: opts.errorCode,
      });
    } catch { // silent-read-ok: best-effort warm CLI recall episode hook
    }
  };
  try {
    const refusal = await withTimeout(track(work, mergedRequestConfig(engine).then(merged => check(engine, merged, request.identity))), wallclockMs, `gbrain ${request.command}: settings`);
    if (refusal) return { v: 1, kind: 'fallback', reason: refusal };
    const raw = await withTimeout(track(work, recallVerbForCaller(engine, request.args, { cwd: request.routing.cwd, env: request.routing.source_env ?? undefined, config: FILE_CONFIG_BY_ENGINE.get(engine) })), wallclockMs, `gbrain ${request.command}`);
    if (raw === null) return { v: 1, kind: 'fallback', reason: 'not_a_recall_verb' };
    const result = JSON.parse(JSON.stringify(raw, bigintToStringReplacer) ?? 'null');
    const inBandError = typeof result === 'object' && result !== null && (result as { status?: unknown }).status === 'error';
    if (inBandError) {
      const code = (result as { code?: unknown; error_code?: unknown }).code ?? (result as { error_code?: unknown }).error_code;
      emitRecallFailure({ errorCode: typeof code === 'string' ? code : undefined });
    }
    // A cold recall prints the first chat-fallback hop at teardown (src/core/cli-force-exit.ts); the CLI does the same with these.
    return { v: 1, kind: 'result', result, meta: null, notices: takeChatFallbackHopNotices(), output: capture.chunks };
  } catch (error) {
    if (error instanceof OperationTimeoutError) {
      emitRecallFailure({ timedOut: true, errorCode: 'timed_out' });
      return roundTripTimeout(request, wallclockMs, cancel, capture);
    }
    const frame = errorFrame(error, capture);
    if (frame.kind !== 'fallback') {
      const code = (error as { code?: unknown })?.code;
      emitRecallFailure({ errorCode: typeof code === 'string' ? code : undefined });
    }
    return frame;
  }
}

/**
 * Runs one accepted request inside its own output capture and its own config
 * snapshot (config-snapshot.ts, the one MCP read ops use): the first config
 * read takes the table in one statement, every later read in the request
 * answers from it, and the snapshot closes when the request settles, so
 * nothing is cached across requests. Every op served here is non-mutating.
 */
export interface ExecutedRequest {
  frame: ResultFrame;
  /** Settles when every promise the request started has settled (never rejects); a timed-out handler keeps it pending. */
  settled: Promise<unknown>;
}

async function executePinned(engine: BrainEngine, request: CliSocketRequest, signal: AbortSignal | undefined, check: SettingsCheck): Promise<ExecutedRequest> {
  const capture = new OutputCapture();
  const work: Work = [];
  const cancel = new AbortController();
  if (signal) signal.aborted ? cancel.abort(signal.reason) : signal.addEventListener('abort', () => cancel.abort(signal.reason), { once: true });
  const { value: answered, release } = await withResponseDeferral(() => withRequestSignal(cancel.signal, () => withOutputCapture(capture, () => withRequestConfigSnapshot(engine, () => request.kind === 'op'
    ? runOp(engine, request, capture, work, cancel, check)
    : runRecall(engine, request, capture, work, cancel, check)))));
  const settled = Promise.allSettled(work);
  if (answered.kind === 'fallback') return { frame: answered, settled };
  if (capture.overflow) return { frame: { v: 1, kind: 'fallback', reason: 'output_too_large' }, settled };
  // GBRA-156: the request's writes (background-work.ts deferUntilResponse) start once the serve has written this answer.
  setImmediate(release);
  return { frame: { ...answered, source: capture.resolvedSource ?? null }, settled };
}

/**
 * `signal`: the serve aborts it when the client disconnects before the answer; the request's work is then cancelled (request-signal.ts).
 * `check`: a serve passes `settingsRefusal`; when it gives a reason, nothing runs and the CLI takes its cold path.
 * Both the check and the handler run on one pinned gateway: an MCP call that installs other models meanwhile changes the next request, not this one.
 */
export function executeCliSocketRequest(engine: BrainEngine, request: CliSocketRequest, signal?: AbortSignal, check: SettingsCheck = async () => null): Promise<ExecutedRequest> {
  return withPinnedGateway(async release => {
    try {
      const executed = await executePinned(engine, request, signal, check);
      void executed.settled.then(release);
      return executed;
    } catch (error) {
      release();
      throw error;
    }
  });
}
