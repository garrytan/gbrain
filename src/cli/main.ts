/**
 * The CLI dispatcher: global-flag parsing, op routing, CLI_ONLY commands and the
 * one-shot exit seam. src/cli.ts (the entry point) loads it with a dynamic
 * import after answering its engine-free fast paths, so `gbrain --version` and
 * top-level help never pay for this module's import graph. Tests import the
 * helpers below from here.
 */
import { emptyRetrievalStages, KEYWORD_ONLY_BY_CHOICE_EMPTY } from '../core/degraded-stamp.ts';
import { installSigchldHandler } from '../core/zombie-reap.ts';
installSigchldHandler();

import { readFileSync, existsSync, unlinkSync } from 'fs';
import { resolveCallerPath } from '../core/caller-path.ts';
import { readStdinBounded as readStdinPayload } from '../core/interaction.ts';
import { spawn } from '../core/spawn.ts';
import {
  readUpdateCache,
  isCacheFresh,
  pendingUpgradeVersion,
  snoozeHolds,
  currentReleaseChannel,
  resolveSelfUpgradeMode,
  justUpgradedPath,
} from '../core/self-upgrade.ts';
import { maybeEmitChannelNotice } from '../core/release-channel-notice.ts';
import { loadConfig, loadConfigFileOnly, loadConfigWithEngine, isThinClient, getDbUrlSource, envShadowDetected, MERGED_CONFIG_BY_ENGINE } from '../core/config.ts'; import { FILE_CONFIG_BY_ENGINE } from '../core/published-config.ts'; import { overlayMountConfig, tryLoadConfig } from './safe-config.ts'; import { diagnoseInvalidGbrainHome } from '../core/gbrain-home-guard.ts';
import {
  classifyPgAccessError as classifyDbAccessError,
  diagnoseDbConfig as diagnoseDbConfigForMarker,
  formatDbAccessMarker as formatDbMarker,
  shouldEmitDbAccessMarker,
} from '../core/pg-access-classify.ts';
import { resolveBrainId as resolveBrainIdForDbMarker } from '../core/brain-resolver.ts';
import { captureHookSessionCwd } from '../core/session-cwd.ts';
import type { GBrainConfig } from '../core/config.ts';
import type { AIGatewayConfig } from '../core/ai/types.ts';
import { timelineScopeLabel } from '../core/timeline-grading.ts';
import type { BrainEngine } from '../core/engine.ts';
import { OperationError, type OperationMeta, opError, opOwnsSource } from '../core/ops/contract.ts';
import { cliOps } from './op-manifest.ts';
import { enterCommandSpendRun, nameSpendRunEngine } from '../core/spend-hook/setting.ts';
import { openRequestConfigSnapshot, withoutRequestConfigSnapshot } from '../core/config-snapshot.ts';
import { resolveSourceIdEngineFree } from '../core/source-resolver.ts';
import { installCliRoutingFor, noteResolvedBrain } from './fix-routing-provider.ts';
import type { Operation, OperationContext } from '../core/operations.ts';
import { currentCliWriteWait } from '../core/persistence/write-wait.ts';
import { isScopeErrorCode } from '../core/error-catalogue.ts';
import { shouldForceExitAfterMain, finishCliTeardown, flushThenExit, currentExitCode, setCliExitVerdict, writeStdoutFinal } from '../core/cli-force-exit.ts';
import { printCuratedHelp } from './help/render.ts';
import { OWN_EQUALS_PARSERS, READER_ALIASES, findUnknownFlag, splitFlagEquals } from './flag-equals.ts';
import { refuseIgnoredDryRun } from './dry-run-policy.ts';
import { buildCliAliases, cliAliases, findUnknownOpFlag, validateCommandFlags } from './flag-validation.ts';
import { cliSurface } from './skill-surface.ts';
import { setSkillSurfaceProvider } from '../core/skill-health.ts';
import { printHelp } from './top-help.ts';
import { curatedFlagError } from './help/validate.ts';
import { cliCommandOf, exitCliError, exitOnRepairFailed, reportInBandFailure, unknownFlagError, usageError, writeCliError, writeCliNotice, writeFatalCliError } from './cli-error.ts';
import type { Notice } from '../core/agent-output.ts';
import { migrationsNotice, pendingUpgradeMigrationsNotice } from './migrations-notice.ts';
import { isSkillBundleWriter, skillBundlePreviewError } from '../core/shared-skills/bundle-preview.ts';
import { PAGE_MAX_BYTES } from '../core/page-size-policy.ts';
import { missingOpFlagValue, opBooleanValue, opFlagValue, opParamValue, opStructuredValue, parseTrailingPostDashJsonOrThrow } from './op-param-values.ts';
import { parseGlobalFlags, setCliOptions, getCliOptions, shownCommand, THIN_CLIENT_BRAIN_FLAG_MESSAGE } from '../core/cli-options.ts';
import { runCliPreflight } from '../core/cli-preflight.ts';
import { hasDryRunFlag, isBooleanLiteral, isKnownOpFlag } from '../core/op-flag-tokens.ts';
import { conceptNudge } from '../core/search/query-intent.ts';
import { redactRetrievalOutput } from '../core/search/output-redaction.ts';
import { pageCapLine } from '../core/search/remote-page-cap.ts';
import { formatSearchExact } from './search-exact-format.ts';
import { routeCommand } from './command-route.ts';
import type { CliOptions } from '../core/cli-options.ts';
import { RemoteMcpError, extractResponseMeta } from '../core/remote-mcp-error.ts';
import { assertSingleSourceScopeFlag, checkHostHonoredParams, hintAmbientNarrowing, provenanceSourceFlagError, type AmbientSourceBinding } from './source-scope.ts';
import { formatFindPages, formatStatsBy } from './format-page-lookup.ts';
import { maybePromptForUpgrade } from '../core/thin-client-upgrade-prompt.ts';
import { CLI_FLAG_REGISTRY } from '../core/cli-flag-registry.generated.ts';
import { SEARCH_SUBCOMMANDS, cliHelpRequested } from './subcommands.ts';
import { printRouterHelp } from './router-help.ts';
import { strictArgsRefusal, strictSpecFor } from './strict-args.ts';
import { migrationCliArgumentError } from '../core/embedding-migration-cli.ts';
import { VERSION } from '../version.ts';
import { armCliTelemetryExitHook, recordCliExitOnce } from './telemetry-hook.ts'; import { noteFirstRun } from '../core/telemetry/new-install.ts';
import { bigintToStringReplacer } from '../core/utils.ts';
import {
  CLI_ONLY,
  CLI_ONLY_SELF_HELP,
  STARTUP_HOOK_SKIP_COMMANDS,
  THIN_CLIENT_REFUSED_COMMANDS,
  findCliCommand,
  type CliDispatchContext,
} from './command-table.ts';
import { formatRememberResult } from './remember-format.ts';
import { formatEntityResult, markEntityMiss } from './entity-format.ts';
import { applyCliOpNotices, captureCapacityNotices, captureOpNotice, captureRetrievalNotices, keepHostNotices, retrievalIncompleteLine, withExplainTargetJson, withRoutedNotices } from './op-notices.ts';
import { admitAcrossCliCalls } from '../core/notice-ledger.ts';
import { searchTimingsDocument, searchTimingsLine, timeCliPhase } from './search-timings.ts';
import { AMBIENT_FREE_SCOPE_OPS, ambientFreeThinClientScope, knownNamesRemoteError, memberReadBesideServe, takeExplicitSource } from './known-names-cli.ts'; import { isOneShotReadOperation } from './one-shot-read.ts';

// db-availability loop: best-effort brain-id for the GBRAIN_DB_ACCESS marker,
// so a MOUNT's DB failure reads as `brain=<id>` instead of masquerading as a
// host failure. Never throws (a malformed GBRAIN_BRAIN_ID must not break
// error reporting — the marker just omits the suffix).
function dbMarkerBrainId(): string | undefined {
  try {
    return resolveBrainIdForDbMarker(getCliOptions().brain ?? null);
  } catch {
    return undefined;
  }
}

// bigint → string JSON replacer: defined in core/utils.ts (commands must not
// reach into the dispatcher for it); re-exported here so existing importers
// and tests keep their surface. (#2450)
export { bigintToStringReplacer };

// Membership sets are derived from the command table (src/cli/command-table.ts);
// re-exported so existing importers keep their surface (CLAUDE.md facade rule).
export { CLI_ONLY, THIN_CLIENT_REFUSED_COMMANDS };

// ENG-2 renderer parity: round-trip a local-engine op's return value so
// renderers see the same shape the routed path produces. Bigint-safe via
// bigintToStringReplacer. Exported for tests (same import-safety contract as
// cliAliases/formatResult). (#2450)
export function normalizeLocalResult(rawResult: unknown): unknown {
  return JSON.parse(JSON.stringify(rawResult, bigintToStringReplacer));
}

/**
 * Commands in CLI_ONLY_SELF_HELP whose handler honours `--help` as its first
 * action, before reading the engine. Dispatching them here keeps `--help`
 * answerable with no brain configured.
 *
 * Membership is behaviour, not taste: each entry is pinned by
 * test/cli-help-without-brain.test.ts, which runs the CLI with an empty
 * GBRAIN_HOME and requires exit 0 plus real help output.
 */
const SELF_HELP_WITHOUT_ENGINE: Record<string, true | (() => Promise<(engine: never, args: string[]) => unknown>)> = {
  export: async () => (await import('../commands/export.ts')).runExport as never,
  models: async () => (await import('../commands/models.ts')).runModels as never,
  recall: async () => (await import('../commands/recall.ts')).runRecall as never,
  watch: async () => (await import('../commands/watch.ts')).runWatch as never,
  skillopt: async () => (await import('../commands/skillopt.ts')).runSkillOptCommand as never,
  maintain: async () => (await import('../commands/maintain.ts')).runMaintain as never,
  repair: async () => (await import('../commands/repair.ts')).runRepairCommand as never,
  'extract-conversation-facts': async () =>
    (await import('../commands/extract-conversation-facts.ts')).runExtractConversationFacts as never,
  transcripts: async () => (await import('../commands/transcripts.ts')).runTranscripts as never,
  // runJobs accepts BrainEngine | null and its help guard returns before any
  // engine (or subcommand body) is touched.
  jobs: async () => (await import('../commands/jobs.ts')).runJobs as never,
  // runDream accepts BrainEngine | null; --help (and `retriage --help`) is
  // answered before any engine-bearing work per the dream.ts IRON RULE.
  dream: async () => (await import('../commands/dream.ts')).runDream as never,
  // runCompileContext accepts BrainEngine | null; the help guard runs first.
  'compile-context': async () =>
    (await import('../commands/compile-context.ts')).runCompileContext as never,
  // runLoops / runWaiting answer --help before touching the engine.
  loops: async () => (await import('../commands/loops.ts')).runLoops as never,
  household: async () => (await import('../commands/household.ts')).runHousehold as never,
  beliefs: async () => (await import('../commands/beliefs.ts')).runBeliefs as never,
  'edge-proposals': async () => (await import('../commands/edge-proposals.ts')).runEdgeProposals as never,
  'memory-proposals': async () => (await import('../commands/memory-proposals.ts')).runMemoryProposals as never,
  policy: async () => (await import('../commands/policy.ts')).runPolicy as never, // usage prints before the engine
  ledger: async () => (await import('../commands/ledger.ts')).runLedger as never, // usage prints before the engine
  questions: async () => (await import('../commands/questions.ts')).runQuestions as never, // --help before the engine
  access: async () => (await import('../commands/access.ts')).runAccess as never, // GBRA-218: usage prints before the engine
  // runSources's `--help`/`-h`/undefined-subcommand branch calls printHelp()
  // without ever touching `engine` — safe to dispatch with no brain
  // configured, matching the reader who runs `sources --help` because they
  // have no brain yet.
  sources: async () => (await import('../commands/sources.ts')).runSources as never,
  // runConnectors's --help / no-subcommand / `providers` / `logout` branches
  // never touch `engine` — safe engine-free for the reader with no brain yet.
  connectors: async () => (await import('../commands/connectors/index.ts')).runConnectors as never,
  // runAgent accepts BrainEngine | null; help (incl. `register --help`) is
  // answered before any engine or job-queue work (cathedral-6).
  agent: async () => (await import('../commands/agent.ts')).runAgent as never,
  // D3: post-connect records whose handler answers --help before the engine; run through the table.
  advisor: true, anomalies: true, feedback: true, backfill: true, 'book-mirror': true, 'edges-backfill': true, embed: true, features: true,
  founder: true, profile: true, 'graph-query': true, orphans: true, salience: true, think: true,
  brainstorm: true, lsd: true, migrate: true, pages: true, pricing: true, 'retrieval-upgrade': true, whoknows: true, core: true, trust: true, wakeshift: true,
  secrets: true,
  dedupe: true, identity: true, 'apple-contacts': true, 'imessage-attachment': true, works: true, library: true, onboarding: true, value: true, propose: true,
};

/** Returns true when the command's own help was printed. */
async function printSelfHelpWithoutEngine(command: string, args: string[]): Promise<boolean> {
  const load = SELF_HELP_WITHOUT_ENGINE[command];
  if (!load) return false;
  if (load === true) return dispatchConnectedCommand(command, null as never, args).then(() => true);
  const run = await load();
  // The engine is never read on the help path; passing a placeholder keeps the
  // handler signatures untouched. skillopt already declares `BrainEngine | null`
  // for exactly this reason.
  await run(null as never, args);
  return true;
}

/**
 * Emit the self-upgrade marker on the hot path. CACHE-READ-ONLY: a statSync +
 * read, sub-ms. On a stale/missing cache it kicks a DETACHED, single-flighted
 * `gbrain check-update --refresh-cache` and emits nothing this run. NEVER
 * blocks a command and NEVER throws (the marker must not break any command).
 * Mode resolution is file-plane only (no DB; thin clients have no local DB).
 */
function maybeEmitUpdateMarker(command: string, args: readonly string[]): void {
  try {
    if (process.env.GBRAIN_SKIP_STARTUP_HOOKS) return;
    // Never run during the test suite: tests spawn the CLI hundreds of times,
    // each with a fresh (stale-cache) GBRAIN_HOME, which would otherwise fire a
    // detached `gbrain check-update --refresh-cache` per invocation and saturate
    // the machine with real network calls. Bun sets NODE_ENV=test.
    if (process.env.NODE_ENV === 'test') return;
    if (STARTUP_HOOK_SKIP_COMMANDS.has(command)) {
      // We ARE the update path — skip self-check AND mark children so any
      // `gbrain post-upgrade` / `gbrain features` they spawn don't re-enter.
      process.env.GBRAIN_SKIP_STARTUP_HOOKS = '1';
      return;
    }
    if (getCliOptions().quiet || diagnoseInvalidGbrainHome()) return;

    // JUST_UPGRADED: one-time confirmation after an upgrade (any mode).
    try {
      const jpath = justUpgradedPath();
      if (existsSync(jpath)) {
        const from = String(readFileSync(jpath, 'utf8')).trim();
        if (from) process.stderr.write(`JUST_UPGRADED ${from} ${VERSION}\n`);
        unlinkSync(jpath);
      }
    } catch {
      /* ignore */
    }

    const cfg = loadConfigFileOnly();
    const mode = resolveSelfUpgradeMode(cfg);
    if (mode === 'off') return;
    const channel = currentReleaseChannel();
    if (!channel) return;
    maybeEmitChannelNotice({ command, args, cfg });

    const now = Date.now();
    const entry = readUpdateCache(channel);
    if (entry && isCacheFresh(entry, now)) {
      // Shared stale/foreign-cache guard (pendingUpgradeVersion): only nag when
      // the channel offers this RUNNING binary a release, and print the running
      // version — the cache records whatever binary WROTE it.
      const latest = pendingUpgradeVersion(VERSION, now, channel);
      if (latest) {
        // notify mode honors the channel's time-based snooze; auto mode ignores it.
        if (mode === 'notify' && snoozeHolds(latest, now, channel)) return;
        // One line, once per COVERAGE_NOTICE_WINDOW_MS across calls under
        // GBRAIN_HOME (a newer latest prints at once, #7147). An agent harness
        // (stderr not a TTY, or GBRAIN_FORCE_UPGRADE_MARKER=1 under a PTY) gets
        // the raw `UPGRADE_AVAILABLE <cur> <latest>` MACHINE marker the
        // self-upgrade skill parses; a human at a terminal gets the sentence.
        if (!admitAcrossCliCalls(`upgrade_available|${VERSION}|${latest}`, 1)) return;
        process.stderr.write(!process.stderr.isTTY || process.env.GBRAIN_FORCE_UPGRADE_MARKER === '1'
          ? `UPGRADE_AVAILABLE ${VERSION} ${latest}\n`
          : `gbrain ${VERSION} -> ${latest} available. Run: gbrain self-upgrade\n`);
      }
      return;
    }

    // Stale/missing cache → kick a detached, single-flighted refresh. The child
    // (`check-update --refresh-cache`) single-flights via the refresh lock and
    // writes the cache for the NEXT invocation. We never wait on it.
    // Spawn OURSELVES (hook.ts spawnDetachedPush pattern), not `gbrain` from
    // PATH — a different (older) binary on PATH would write ITS version into
    // the cache and make the marker lie about what is installed here.
    try {
      const exec = process.execPath ?? '';
      const refreshArgs = ['check-update', '--refresh-cache'];
      // Detect compiled-vs-dev by the RUNTIME's basename, not our own — a
      // published binary keeps its official name (`gbrain-darwin-arm64`, a
      // `gb` shim), so matching `/gbrain$/` on execPath would misfire and
      // prepend the `/$bunfs/root/...` virtual entrypoint (process.argv[1] in
      // a compiled Bun binary), producing an unknown-command child that never
      // refreshes. Dev mode runs under `bun`/`node`; anything else IS the
      // compiled binary and re-execs itself directly.
      const isDevRuntime = /[/\\](bun|node)(\.exe)?$/.test(exec);
      const argv = isDevRuntime ? [process.argv[1], ...refreshArgs] : refreshArgs;
      const child = spawn(exec, argv, {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, GBRAIN_SKIP_STARTUP_HOOKS: '1' },
      });
      // ChildProcess is an EventEmitter — an unhandled 'error' would throw
      // uncaught. Swallow it; the refresh is best-effort.
      child.on('error', () => {});
      child.unref();
    } catch {
      /* spawn failed — fail-open, no refresh this run */
    }
  } catch {
    /* the update marker must never break a command */
  }
}

async function main() {
  // cwd-.env quarantine → ~/.gbrain/.env → #3688 guardrails loader (fail-closed), then canonical exit seam.
  await runCliPreflight(); armCliTelemetryExitHook();

  // Parse global flags (--quiet / --progress-json / --progress-interval)
  // BEFORE command dispatch, so `gbrain --progress-json doctor` works.
  // The stripped argv is what the command sees.
  const rawArgs = process.argv.slice(2);
  const { cliOpts, rest: args } = parseGlobalFlags(rawArgs);
  noteFirstRun(args[0], rawArgs); // before anything of gbrain's is written
  if (hasDryRunFlag(rawArgs)) cliOpts.rawDryRun = true;
  setCliOptions(cliOpts);
  let command = args[0];
  installCliRoutingFor(() => command, args);
  // #8426: a serve the hook launcher started reads the session directory from GBRAIN_HOOK_CWD, before any brain or source resolution.
  if (command === 'serve') captureHookSessionCwd();

  if (!command || command === '--help' || command === '-h') {
    printHelp();
    return;
  }

  if (command === '--version' || command === 'version') {
    console.log(`gbrain ${VERSION}`);
    return;
  }

  // GST-2476 G2: enforced member mode decides first; nothing below runs for a refused command (cli/enforced-member.ts).
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) {
    const routedForGate = routeCommand(command === 'ask' ? 'query' : command, args.slice(1));
    const gateMeta = CLI_ONLY.has(routedForGate.command) ? undefined : cliOps.get(routedForGate.command) ?? cliAliases.get(routedForGate.command);
    enforcedClass = await (await import('./enforced-member.ts')).enforcedGate({
      command: routedForGate.command, args: routedForGate.subArgs, opName: gateMeta?.name,
      helpRequested: cliHelpRequested(command, args.slice(1)), asFlag: cliOpts.as !== undefined, thinClient: isThinClient(tryLoadConfig()),
    });
  }

  if (command === '--tools-json') {
    const { printToolsJson } = await import('../commands/tools-json.ts');
    await printToolsJson();
    return;
  }

  // #6114: decided once, before startup side effects; help never runs the command (grammar: cli/subcommands.ts).
  const helpRequested = cliHelpRequested(command, args.slice(1));
  refuseIgnoredDryRun(args); // #13431: before the first side effect, and also when --help is in the line

  if (command === 'extract' && !args.some(arg => arg === '--help' || arg === '-h')
    && args.some(arg => ['--repair-attendance', '--apply-preview', '--backup-verified', '--confirm', '--checkpoint'].includes(arg.split('=')[0]))) {
    const { runAttendanceRepairCli } = await import('../commands/extract-attendance-repair.ts');
    await runAttendanceRepairCli(args.slice(1), cliOpts.brain);
    return;
  }

  // v0.42 self-upgrade: ride this invocation as an update heartbeat. Cache-read-
  // only, fail-open, never blocks. Skips the update path's own commands + sets
  // GBRAIN_SKIP_STARTUP_HOOKS for their children. Runs for every real command.
  let backupNagEmitted = false;
  if (command === 'custody') process.env.GBRAIN_SKIP_STARTUP_HOOKS = '1'; else if (!helpRequested && !(command === 'creds' && args[1] === 'run')) { // after creds run, stderr is the program's; custody prints only its own result and starts no other process
    maybeEmitUpdateMarker(command, args);
    const { maybeEmitBackupNag } = await import('../core/backup/status-file.ts');
    backupNagEmitted = maybeEmitBackupNag(command, { quiet: getCliOptions().quiet === true });
    // #5137: once per process, when an env key shadows a different config key; never from hook commands.
    if (command !== 'hook') (await import('../core/ai/key-warnings.ts')).warnShadowedProviderKeys();
  }

  // DX alias: `ask` is a natural-language alias for `query`
  if (command === 'ask') {
    command = 'query';
  }
  // #7191: `search --exact` -> search-exact, before any ranked-search flag is parsed (cli/command-route.ts).
  const routed = routeCommand(command, args.slice(1));
  command = routed.command;
  let subArgs = routed.subArgs;
  dispatchedCommand = command; dispatchedArgs = subArgs; enterCommandSpendRun(command, subArgs);
  if (cliOpts.as !== undefined && !helpRequested) (await import('./as-preview.ts')).refuseAsOutsideOperations(command, subArgs, !CLI_ONLY.has(command) && (cliOps.has(command) || cliAliases.has(command))); // GBRA-218
  if (cliOpts.room !== undefined && !helpRequested && (CLI_ONLY.has(command) || !(cliOps.has(command) || cliAliases.has(command)))) process.stderr.write((await import('./room.ts')).roomNotMarkedLine(shownCommand(command))); // GBRA-498: never refused
  {
    const { directPoolProfileForCommand, setDirectPoolProfile } = await import('../core/direct-pool-profile.ts');
    setDirectPoolProfile(directPoolProfileForCommand(command, subArgs));
  }

  // Local patch 2026-06-11 — mark one-shot CLI processes so the facts
  // backstop routes absorb work to the durable jobs worker instead of the
  // in-process queue that the exit teardown drains-then-aborts after ~1-2s
  // (the `pipeline_error: [chat(...)] The operation was aborted.` class in
  // ingest_log). Daemons keep the in-process queue: their event loop
  // outlives the work. See src/core/facts/cli-process-mode.ts.
  if (!['serve', 'jobs', 'autopilot', 'relay'].includes(command)) {
    const { markShortLivedCliProcess } = await import('../core/facts/cli-process-mode.ts');
    markShortLivedCliProcess();
  }
  if (command !== 'serve' && command !== 'hook' && isThinClient(tryLoadConfig())) (await import('../core/mcp-client.ts')).onRemoteNotices(keepHostNotices); // #13245

  // Per-command --help; the scan stops at `--` (`agent run -- --help` submits the prompt). Router
  // commands print usage here, so `<cmd> <sub> --help` never reaches the subcommand (#6114).
  if (helpRequested) {
    if (await printRouterHelp(command, subArgs)) return;
    if (await printCuratedHelp(command, subArgs)) return;
    // `eval brainbench` ships a published foreign-runner flag surface — its
    // own usage() must win over the generic eval stub (codex P3). Fall
    // through to handleCliOnly's no-DB brainbench route, which prints it.
    const selfHelpSub = command === 'eval' && subArgs[0] === 'brainbench';
    const op = cliOps.get(command) ?? cliAliases.get(command);
    if (op && !selfHelpSub) {
      printOpHelp(op, command);
      return;
    }
    if (enforcedClass) { printCliOnlyHelp(command); return; } // GST-2476 G2: static help only; a handler never runs under the mode
    if (!selfHelpSub && CLI_ONLY.has(command) && !CLI_ONLY_SELF_HELP.has(command)) {
      printCliOnlyHelp(command);
      return;
    }
  }
  // #7619: after the help printers that run no handler, so a handler never sees an = token the gate refuses.
  const flagArgs = await cliOnlyFlagArgs(command, subArgs);
  if ('refusal' in flagArgs) exitCliError(flagArgs.refusal, command);
  subArgs = flagArgs.args;
  if (helpRequested) {
    // Self-help members whose handler answers --help before it touches the
    // engine. Without this they fall through to the normal dispatch, which
    // connects first — so `gbrain models --help` on a machine with no brain
    // exits 1 with "No brain configured", and the handler's own help block is
    // unreachable. That is the state a reader is most likely to be in.
    if (await printSelfHelpWithoutEngine(command, subArgs)) return;
  }

  // #6114: destructive subcommands refuse a token they would ignore (exit 2) before dispatch.
  const strictRefusal = helpRequested ? null : strictArgsRefusal(command, subArgs);
  if (strictRefusal) exitCliError(strictRefusal, command);

  // A command that opens the local PGLite brain compiles its WASM off the main thread while its modules load (connect awaits the same promise).
  const prewarm = (cliOps.has(command) || cliAliases.has(command) || findCliCommand(command)?.phase === 'post-connect' || findCliCommand(command)?.dispatchedBy === 'deferred-persistence') && tryLoadConfig();
  if (prewarm && prewarm.engine === 'pglite' && prewarm.database_path) void import('../core/pglite-embedded-assets.ts').then(m => m.getEmbeddedPgliteOptions()).catch(() => {});

  // T5 — `gbrain search modes|stats|tune` is the read-only config dashboard,
  // NOT a free-text search for the literal word "modes". Free-text
  // `gbrain search "<query>"` falls through to the cheap-hybrid `search` op
  // below (T4). Preserves the v0.41.6.0 read-only connect+dispatch timeout.
  if (command === 'search' && ['modes', 'stats', 'tune', 'diagnose'].includes(subArgs[0] ?? '')) {
    const { withTimeout, OperationTimeoutError } = await import('../core/timeout.ts');
    const isDiagnose = subArgs[0] === 'diagnose';
    // Gap-closure wave [OV6]: thin clients route the read-only dashboard
    // forms via search_modes/search_stats/search_tune instead of fabricating
    // a scratch PGLite; --reset/--apply/diagnose fall through to the refusal.
    const cfgSearch = tryLoadConfig();
    if (isThinClient(cfgSearch)) {
      const { routeThinClientCommand } = await import('../commands/thin-client-routing.ts');
      if (await routeThinClientCommand(cfgSearch!, 'search', subArgs)) return;
      refuseThinClient('search', cfgSearch!.remote_mcp!.mcp_url);
    }
    const label = 'gbrain search';
    // diagnose runs real retrieval (keyword + vector + hybrid) so it gets a
    // longer deadline than the read-only dashboard.
    const timeoutMs = isDiagnose ? 60_000 : 10_000;
    let engine: BrainEngine;
    try {
      engine = await withTimeout(connectEngine(), timeoutMs, `${label}: connect`);
    } catch (e) {
      if (e instanceof OperationTimeoutError) { console.error(`${e.label} timed out.`); process.exit(124); }
      throw e;
    }
    try {
      if (isDiagnose) {
        const { runSearchDiagnose } = await import('../commands/search-diagnose.ts');
        await withTimeout(runSearchDiagnose(engine, subArgs), timeoutMs, label);
      } else {
        const { runSearch } = await import('../commands/search.ts');
        await withTimeout(runSearch(engine, subArgs), timeoutMs, label);
      }
    } finally {
      // #2084: `search diagnose` runs real hybrid retrieval (arms search-cache
      // writes) — route through the shared bounded teardown like every other
      // one-shot path. The connect-timeout process.exit(124) above is reviewed
      // and intentionally unchanged: no engine exists at that point.
      await finishCliTeardown({ engine });
    }
    return;
  }

  if (command === 'sources' && subArgs[0] === 'inspect') {
    const { runCompanyBrainInspection } = await import('../commands/company-brain-inspect.ts');
    await runCompanyBrainInspection(subArgs.slice(1));
    return;
  }
  if (command === 'sources' && subArgs[0] === 'connect') {
    const { runCompanyBrainConnect } = await import('../commands/company-brain-connect.ts');
    await runCompanyBrainConnect(subArgs.slice(1), () => connectEngine({ probeOnly: true }));
    return;
  }
  if (command === 'sources' && subArgs[0] === 'demo' && subArgs[1] === 'company-brain') {
    const { runCompanyBrainDemoCli } = await import('../commands/company-brain-demo.ts');
    await runCompanyBrainDemoCli(subArgs.slice(2));
    return;
  }

  // #2185: strict unknown-flag validation — pre-dispatch, pre-engine. A flag
  // no handler consults (the repro: `init --migrate-only --dry-run` applying
  // REAL migrations while the user asked for a rehearsal) fails loud here
  // instead of silently doing the destructive thing. Runs after the --help
  // short-circuit so `gbrain x --help` never errors; runs before any dispatch
  // or engine connect so the error is instant and side-effect-free.
  {
    const migrationError = migrationCliArgumentError(command, subArgs, rawArgs);
    const unknown = migrationError?.flag ?? validateCommandFlags(command, subArgs);
    if (unknown) {
      // Message contract shared with init.ts's in-handler check: lowercase
      // 'unknown flag' on stderr; --json gets one envelope whose legacy keys
      // (status, reason 'invalid_flag', message) are pinned by
      // test/init-migrate-only.test.ts. D1/D3: exit 2 + did-you-mean.
      const message = migrationError?.message ?? `unknown flag ${unknown} for 'gbrain ${command}'`;
      const flagOp = cliOps.get(command) ?? cliAliases.get(command);
      const curated = findCliCommand(command)?.help;
      const known = curated ? (await curated()).help.flags.map(f => f.name) : CLI_FLAG_REGISTRY[command] ?? Object.keys(flagOp?.params ?? {}).map(k => `--${k.replace(/_/g, '-')}`);
      exitCliError(provenanceSourceFlagError(flagOp, command, unknown, message, subArgs, isThinClient(tryLoadConfig())) ?? unknownFlagError(command, unknown, message, known), command, { legacy: { status: 'error', reason: 'invalid_flag', message } });
    }
    const curated = await curatedFlagError(command, subArgs);
    if (curated) exitCliError(curated, command);
  }
  if (!helpRequested && process.stderr.isTTY && process.stdout.isTTY && (cliOps.has(command) || cliAliases.has(command) || CLI_ONLY.has(command))) (await import('../core/onboard/week1-discovery.ts')).maybeEmitWeek1Discovery(command, rawArgs, { quiet: cliOpts.quiet, progressJson: cliOpts.progressJson, backupNagEmitted, as: cliOpts.as });

  // DB-free durability pull (v0.42.44 D2): the harden cron calls
  // `gbrain sources pull --path <dir>` every ~30 min. It must NOT open PGLite
  // (a live long-lived session holds the single-writer lock), so handle it
  // BEFORE connectEngine. The `sources pull <id>` form (no --path) still routes
  // through handleCliOnly → runSources with an engine.
  if (command === 'sources' && subArgs[0] === 'pull' && subArgs.includes('--path')) {
    const { runPull } = await import('../commands/sources-harden.ts');
    await runPull(null, subArgs.slice(1));
    return;
  }
  // The same for the workspace push the hooks start: it needs no brain, and a new cloud session has none (#13412).
  if (command === 'sources' && subArgs[0] === 'push' && subArgs.includes('--path') && !enforcedClass && !helpRequested) return (await import('../commands/sources.ts')).runPush(null, subArgs.slice(1));

  if (cliOpts.as === undefined && cliOpts.room === undefined && !enforcedClass && (['search', 'query', 'get', 'recall'].includes(command) || (command === 'episodes' && subArgs[0] === 'query' && !helpRequested)) && await (await import('./cli-socket-client.ts')).maybeServeFromCliSocket(command, subArgs)) return; // warm serve socket (opt-in)
  // CLI-only commands
  if (CLI_ONLY.has(command) && enforcedClass && !helpRequested && command !== 'errors' && command !== 'protocol') {
    await (await import('./enforced-member.ts')).runEnforcedCliOnly(command, subArgs, { handleCliOnly, connectEngine });
    return;
  }
  if (command === 'episodes' && subArgs[0] === 'query' && !helpRequested) {
    const { rewriteEpisodeQuerySourceFlag } = await import('./commands/episodes.ts');
    return runSharedOperation(command, rewriteEpisodeQuerySourceFlag(subArgs.slice(1)), cliOpts);
  }
  if (!['serve', 'jobs', 'autopilot', 'mcp', 'hook'].includes(command)) (await import('../core/persistence/commit-at-exit.ts')).markCommitsAtExit();
  if (CLI_ONLY.has(command)) {
    const endRead = (await import('./slow-read.ts')).beginCommandRead(command, subArgs); try { await handleCliOnly(command, subArgs); } finally { endRead(); }
    return;
  }

  await runSharedOperation(command, subArgs, cliOpts);
}

/** GST-2476 G2: the gate's class for this invocation; undefined when GBRAIN_ENFORCED_MEMBER is unset. */
let enforcedClass: import('./enforced-member-classes.ts').EnforcedClass | undefined;

/**
 * Shared-operation dispatch (every non-CLI_ONLY command and alias): parse the
 * op's args, route thin clients over MCP, delegate to a live PGLite owner, or
 * connect and run the handler with the read wallclock bound and teardown.
 * Split out of main() (refactor wave 1, W4 cli); order and exits unchanged.
 */
async function runSharedOperation(command: string, subArgs: string[], cliOpts: CliOptions): Promise<void> {
  (await import('../core/persistence/claim-phase.ts')).markOneShotCommand();
  // Shared operations (fall through to aliases, e.g. link-add -> add_link)
  const meta = command === 'episodes' ? { name: 'episode_query' } : cliOps.get(command) ?? cliAliases.get(command);
  if (command === 'enrich') exitCliError(usageError('gbrain enrich was removed because it could replace what you wrote on a page. Ask your agent to fill in thin pages from your notes; gbrain learned names them.', 'Run `gbrain learned`.', { code: 'unknown_command' }), command);
  if (!meta) exitCliError(usageError(`Unknown command: ${shownCommand(command)}`, 'Run `gbrain --help` for available commands.', { code: 'unknown_command' }), shownCommand(command));
  const { loadOperation } = await import('../core/operation-load.ts');
  const op = (await loadOperation(meta.name))!;
  if (isSkillBundleWriter(op.name) && cliOpts.rawDryRun) exitCliError(skillBundlePreviewError(op.name), command);
  // v0.31.1 (Issue #734, CDX-1): parse CLI args BEFORE engine connect so
  // the routing seam below can decide local-vs-remote without paying a
  // PGLite migration replay on thin-client installs. The arg parser, image transform and required-param
  // check are engine-free, so they run outside the engine try/catch. Wave B: put --file runs first (cli/commands/append.ts).
  if (op.name === 'put_page' && subArgs.some(a => /^--file(=|$)/.test(a)) && await (await import('./commands/append.ts')).runPutFile(op, subArgs, { parse: parseOpArgs, connect: () => connectEngine({ readOnly: false }), format: formatResult })) return;
  const params = op.name === 'edit_page' ? await (await import('./edit-file-args.ts')).parseEditOpArgs(op, subArgs, parseOpArgs, command) : parseOpArgs(op, subArgs);

  // #3513: stdin fill moved out of parseOpArgs so a non-TTY stdin with no
  // piped input can't block the parse forever — the bounded read leaves the
  // param unset on timeout and the required-param check below fails fast.
  await applyStdinParam(op, params);

  // v0.27.1 (`gbrain query --image <path>`): swap the `image` param from
  // a filesystem path into base64 bytes + mime. The op accepts base64; the
  // CLI accepts a path. Helper is exported so tests can exercise the
  // transform without spawning a subprocess.
  if (op.name === 'query' && typeof params.image === 'string' && params.image.length > 0) {
    try {
      const { path, base64, mime } = resolveQueryImage(
        params.image as string,
        (params.image_mime as string) || undefined,
      );
      params.image = base64;
      params.image_mime = mime;
      void path;
    } catch (err) {
      exitCliError(usageError(err instanceof Error ? err.message : String(err), 'Pass --image a readable PNG/JPEG/WebP/GIF path.'), command);
    }
  }

  // Validate required params before calling handler. v0.27.1: the
  // `query` op's positional `query` is required only when --image is
  // NOT supplied. The runtime altRequired check below overrides the
  // generic required-flag check for that op.
  const cfgPre = tryLoadConfig();
  if (isThinClient(cfgPre) && op.localOnly) refuseThinClient(command, cfgPre!.remote_mcp!.mcp_url);
  const queryHasAlt = op.name === 'query' && typeof params.image === 'string' && params.image.length > 0;
  for (const [key, def] of Object.entries(op.params)) {
    if (def.required && params[key] === undefined) {
      if ((queryHasAlt || (op.name === 'query' && isRustNext(cfgPre))) && key === 'query') continue;
      const cliName = op.cliHints?.name || op.name;
      const positional = op.cliHints?.positional || [];
      const usage = positional.map(p => `<${p}>`).join(' ');
      exitCliError(usageError(`Missing required parameter '${key}' for 'gbrain ${cliName}'.`, `Usage: gbrain ${cliName} ${usage}`.trimEnd() + ` (see \`gbrain ${cliName} --help\`).`), command);
    }
  }
  if (op.name === 'edit_page') (await import('./edit-file-args.ts')).validateEditCliParamsOrExit(params, command);
  if (isRustNext(cfgPre) && (await import('../core/brain-resolver.ts')).resolveBrainId(cliOpts.brain) === 'host') return (await import('./rust-next/command.ts')).runRustNextOperation(op.name, cfgPre!, params, cliOpts, enforcedClass !== undefined, formatResult).catch(e => exitCliError(e, command));
  if (isThinClient(cfgPre)) {
    // A thin client has no local mounts — an explicit --brain cannot be
    // honored and must not be silently dropped (same loud-beats-silent rule
    // as applyThinClientSourceScope's --source refusal). Ambient tiers
    // (GBRAIN_BRAIN_ID / .gbrain-mount) are ignored here, matching the
    // source axis's ambient-with-nowhere-to-send behavior.
    if (cliOpts.brain) exitCliError(usageError(THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).'), command);
    // #2098: the local path resolves --source / GBRAIN_SOURCE / .gbrain-source
    // inside makeContext (ctx.sourceId), which this route never reaches — so
    // scope must be mapped onto the op's source_id wire param before the call.
    let ambientScope: AmbientSourceBinding | null;
    try {
      ambientScope = applyThinClientSourceScope(op, params);
    } catch (e: unknown) {
      exitCliError(e, command);
    }
    await runThinClientRouted(op, params, cfgPre!, cliOpts, ambientScope);
    return;
  }

  // Locally --source reaches the op through makeContext (ctx.sourceId); a
  // per-call --source-id / --all-sources would silently win over it.
  try {
    assertSingleSourceScopeFlag(op, params);
  } catch (e: unknown) {
    exitCliError(e, command);
  }
  takeExplicitSource(op, params); // G8: --source travels as source_id, so ambient routing never narrows known_names

  // The live PGLite owner exposes canonical operations over a dedicated
  // local socket. Delegate before opening a competing engine connection.
  if (cliOpts.as === undefined && !enforcedClass) { // GBRA-218: a --as preview runs in this process (the owner socket carries no member identity); G2: so does an enforced member
    const { runDelegatedCliOperation } = await import('../commands/persistence-delegate.ts');
    if (await runDelegatedCliOperation(op.name, params, cfgPre, {
      brain: cliOpts.brain, timeoutMs: cliOpts.timeoutMs ?? undefined, ...(cliOpts.room !== undefined ? { room: cliOpts.room } : {}),
      emitResponseMeta: captureRetrievalMeta,
    }, formatResult)) return;
  }

  const busy = await memberReadBesideServe(op.name, cliOpts.as, cfgPre, cliOpts.brain); if (busy) exitCliError(busy, command); // G8: a member read is not the serve's owner answer
  const oneShotRead = isOneShotReadOperation(op, params); // No live serve owns the selected brain; connect through the normal lock path.
  const engine = await timeCliPhase('connect', () => connectEngine({ oneShotRead, readOnly: op.mutating === true && params.dry_run === true }));
  // #2084: the teardown contract (bounded drain of every background-work sink,
  // bounded disconnect, computed-deadline backstop) lives in finishCliTeardown
  // — see src/core/cli-force-exit.ts for the full design. The hard-deadline
  // timer arms at TEARDOWN start inside the helper, never before the handler:
  // the pre-#2084 placement here measured handler + teardown combined, so a
  // slow-but-healthy query burned the teardown budget (the flat-10s-banner
  // bug) and any >10s op was force-killed mid-run with exit 0. The explicit
  // process exit happens once, in the import.meta.main seam at the bottom of
  // this file — NOT here.

  // v0.42.41.0 (merged): wallclock bound for READ-scope op handlers. With the
  // teardown backstop correctly scoped to teardown, a genuinely WEDGED read
  // handler (hung pooler connection mid-query) would otherwise hang the CLI
  // forever — the #1633 zombie class the old pre-try timer accidentally
  // bounded at 10s. 180s sits far above any healthy slow-pooler run
  // (6-10s/connection); --timeout=Ns overrides. Writes/admin stay unbounded:
  // a long import/embed must never be killed by a default deadline. On
  // timeout the abandoned handler may hold ref'd sockets — harmless here,
  // because the import.meta.main seam exits explicitly on every one-shot path.
  const READ_OP_TIMEOUT_MS = 180_000;
  const configSnapshot = oneShotRead ? takeStartupConfigSnapshot(engine) ?? openRequestConfigSnapshot(engine) : null;
  const asPreview = await (await import('./as-preview.ts')).openAsPreview(engine, cliOpts.as, command, op.mutating === false); // GBRA-218 local --as <member>; GST-2490: owner lineage on reads only
  // GST-2476 G2: an enforced read runs as the member's stdio server would answer it; an enforced write is checked first.
  const enforced = enforcedClass ? await import('./enforced-member.ts') : null;
  if (enforced) await enforced.checkEnforcedOpArgs(engine, command, op, params);
  let liveEpisodeCtx: Awaited<ReturnType<typeof makeContext>> | undefined;
  const liveEpisodeStartedAt = Date.now();

  try {
    const { withTimeout, OperationTimeoutError } = await import('../core/timeout.ts');
    const { withRequestIdentityMemo } = await import('../core/persistence/identity.ts');
    const wallclockMs = getCliOptions().timeoutMs ?? READ_OP_TIMEOUT_MS;
    const onWallclockTimeout = async (e: InstanceType<typeof OperationTimeoutError>) => {
      const hint = getCliOptions().timeoutMs
        ? ''
        : ` (default ${e.ms}ms; pass --timeout=Ns to override)`;
      console.error(`${e.label} timed out${hint}.`);
      // 124 = timeout convention (matches the read-only dispatch path). Set
      // through the verdict channel — a raw process.exitCode write is invisible
      // to the exit seam and PGLite's WASM runtime can scribble over it.
      setCliExitVerdict(124);
      // silent-read-ok: best-effort timeout hook telemetry never blocks CLI timeout exit
      if (!enforced && liveEpisodeCtx?.remote === false) await import('../core/episodes/live-hooks.ts').then(m => m.recordColdCliEpisodeOutcome({ enforced: false, engine, ctx: liveEpisodeCtx, opName: op.name, params, startedAtMs: liveEpisodeStartedAt, ok: false, timedOut: true })).catch(() => undefined);
    };

    // Context build does DB I/O (resolveSourceId) and runs for EVERY op —
    // a wedged pooler connection here would otherwise hang reads, writes,
    // and admin alike with no bound at all (adversarial review finding).
    let ctx: Awaited<ReturnType<typeof makeContext>>;
    try {
      ctx = await withTimeout(
        timeCliPhase('context', () => (configSnapshot ? configSnapshot.run(() => makeContext(engine, params, op)) : makeContext(engine, params, op)).then(c => asPreview.context(c, params))),
        wallclockMs,
        `gbrain ${command}: context`,
      );
      liveEpisodeCtx = ctx;
    } catch (e: unknown) {
      if (e instanceof OperationTimeoutError) {
        await onWallclockTimeout(e);
        return; // the finally drains + disconnects; the import.meta.main seam exits
      }
      throw e;
    }

    let rawResult: unknown;
    const enforcedReadOf = enforced && enforcedClass === 'read'
      ? (p: Record<string, unknown>) => enforced.enforcedRead(engine, command, op.name, p, { sourceId: ctx.sourceId, localFederatedSourceIds: ctx.localFederatedSourceIds, config: ctx.config, ...(op.name === 'entity' ? { retrieval: (m: unknown) => captureRetrievalMeta('retrieval', m) } : {}) }) // entity alone reads the lookup marker back
      : null;
    if (enforced && enforcedClass === 'write') { await enforced.checkEnforcedWrite(engine, command, op.name, params, ctx.sourceId); ctx.enforcedWriteMember = enforced.enforcedMemberValue(); }
    if (enforcedReadOf) {
      try {
        rawResult = await withTimeout(enforcedReadOf(params), wallclockMs, `gbrain ${command}`);
      } catch (e: unknown) {
        if (e instanceof OperationTimeoutError) {
          await onWallclockTimeout(e);
          return;
        }
        throw e;
      }
    } else if (op.scope === 'read') {
      try {
        rawResult = await withTimeout(
          configSnapshot!.run(() => withRequestIdentityMemo(() => asPreview.run(() => op.handler(ctx, params)))).catch(async (e: unknown) => { // large pages: a segmented page streams to stdout
            if (op.name !== 'get_page' || cliOpts.as !== undefined) throw e;
            const { streamSegmentedGet, SEGMENTED_STREAMED } = await import('./page-render.ts');
            if (await streamSegmentedGet(engine, params, e, writeStdoutFinal)) return SEGMENTED_STREAMED;
            throw e;
          }),
          wallclockMs,
          `gbrain ${command}`,
        );
      } catch (e: unknown) {
        if (e instanceof OperationTimeoutError) {
          await onWallclockTimeout(e);
          return; // the finally drains + disconnects; the import.meta.main seam exits
        }
        throw e;
      }
    } else {
      const runOp = () => (configSnapshot ? configSnapshot.run(() => withRequestIdentityMemo(() => asPreview.run(() => op.handler(ctx, params)))) : withRequestIdentityMemo(() => asPreview.run(() => op.handler(ctx, params))));
      rawResult = op.mutating && !params.dry_run ? await (await import('../core/persistence/write-wait.ts')).runDirectOpWithWriteWait(op, params, runOp) : await runOp();
      if (op.mutating && !params.dry_run && !isReadOnlyEngine(engine)) await captureCapacityNotices(engine); // #6696 (A4)
      if (enforced && enforcedClass === 'write') await enforced.recordEnforcedReceipts(op.name, rawResult, params);
    }
    if (op.name === 'get_page' && rawResult === (await import('./page-render.ts')).SEGMENTED_STREAMED) { if (cliOpts.room !== undefined) process.stderr.write((await import('./room.ts')).roomNotMarkedLine(command)); return; }
    captureRetrievalNotices(op.name, rawResult, lastRetrievalMeta, params, ctx.config);
    // ENG-2 (renderer parity by data shape): JSON-round-trip the local-engine
    // path's return value so renderers see the same shape they'd see on the
    // routed path. Date → ISO string; bigint → string (postgres.js shape);
    // Buffer → object. Microsecond-cost; eliminates a whole drift bug class.
    const { result, stderr: noticeText } = cliOpts.room === undefined ? applyCliOpNotices(normalizeLocalResult(rawResult), params.json === true, { op: op.name, retrieval: lastRetrievalMeta }) : await (await import('./room.ts')).directWithRoom(engine, op.name, normalizeLocalResult(rawResult), cliOpts.room, params.json === true, { sourceId: ctx.sourceId, run: asPreview.run, retrieval: lastRetrievalMeta, enforced: !!enforcedClass }); // GBRA-498: --room marks it
    if (enforced && await enforced.namesHiddenPage(engine, command, result)) {
      process.stderr.write(enforced.WITHHELD_LINE(command));
      return;
    }
    const paged = op.name === 'get_page' && await (await import('./page-render.ts')).finishAsOfRead(async p => normalizeLocalResult(enforcedReadOf ? await enforcedReadOf(p) : await configSnapshot!.run(() => withRequestIdentityMemo(() => asPreview.run(() => op.handler(ctx, p))))) as Record<string, any>, result as Record<string, any>, params, writeStdoutFinal); // GBRA-217
    const output = paged ? '' : require('./guest-lines.ts').withGuestLines(op.name, result, params, formatResult(op.name, result, params));
    // Awaited delivery (#3423): queued stdout writes past 64KiB lose their
    // tail to a slow pipe reader when the exit grace lapses — see
    // writeStdoutFinal.
    if (output) await writeStdoutFinal(output);
    if (noticeText) process.stderr.write(noticeText);
    if (!enforced && liveEpisodeCtx?.remote === false && ((result as { status?: unknown })?.status === 'error' || (op.name === 'remember' && Boolean(params.replaces)) || typeof params.voice_ref === 'string')) await import('../core/episodes/live-hooks.ts').then(m => m.recordColdCliEpisodeOutcome({ enforced: false, engine, ctx: liveEpisodeCtx, opName: op.name, params, startedAtMs: liveEpisodeStartedAt, ok: true, result })).catch(() => undefined); // silent-read-ok: best-effort CLI hook
    reportInBandFailure(result, command);
    markEntityMiss(op.name, result, lastRetrievalMeta);
    maybePrintConceptNudge(op.name, params);
  } catch (e: unknown) {
    if (!enforced && liveEpisodeCtx?.remote === false) await import('../core/episodes/live-hooks.ts').then(m => m.recordColdCliEpisodeOutcome({ enforced: false, engine, ctx: liveEpisodeCtx, opName: op.name, params, startedAtMs: liveEpisodeStartedAt, ok: false, error: e })).catch(() => undefined); // silent-read-ok: best-effort CLI error hook
    // v0.42.20.0 (codex D4): on error, set exitCode + return so the `finally`
    // STILL runs (drains every background-work sink + disconnects). A bare
    // process.exit(1) here would skip the finally → skip the drain + disconnect
    // (leaves facts/cache/eval-capture writes racing teardown). The finally's
    // drain bounds teardown; the hard-deadline timer armed at teardown entry
    // bounds a hung one.
    // #5232: the reporter owns the write verdict; never overwrite it.
    const { reportPersistenceCliError } = await import('../commands/persistence-delegate.ts');
    if (enforced && enforcedClass === 'write' && e instanceof OperationError && e.writeRequest) await enforced.recordEnforcedReceipts(op.name, e.writeRequest, params);
    const receipt = !(e instanceof OperationError) || !!e.writeRequest;
    if (!receipt || !await reportPersistenceCliError(e, params.json === true || !!(e as OperationError)?.writeRequest)) {
      setCliExitVerdict(writeCliError(e, command, typeof params.json === 'boolean' ? { json: params.json } : undefined));
    }
  } finally {
    // 1s per-sink drain budget: read paths with no pending work pay the ~0ms
    // fast path; capture/import that DO enqueue pay up to 1s (+ facts shutdown
    // grace) while in-flight Haiku finishes (#1762 drain-before-disconnect).
    configSnapshot?.close();
    await finishCliTeardown({ engine, drainTimeoutMs: 1000 });
  }
}

function hasHelpFlag(args: string[]): boolean {
  return args.includes('--help') || args.includes('-h');
}

function printCliOnlyHelp(command: string) {
  console.log(`Usage: gbrain ${command}`);
  console.log('');
  console.log(`gbrain ${command} - run gbrain --help for the full command list.`);
}

/**
 * v0.31.1 (Issue #734, CDX-1): route a shared op through the remote MCP
 * server instead of running it locally. Called from main() when
 * `isThinClient(cfg) && !op.localOnly`.
 *
 * Timeout policy (ENG-4): user override via --timeout=Ns wins; otherwise
 * 180s for `think` (LLM calls), 30s for everything else.
 *
 * Error policy: callRemoteTool normalizes every failure to RemoteMcpError;
 * the exhaustive switch requires a renderer for every reason variant.
 *
 * Renderer policy: unpackToolResult parses MCP text and shares formatResult
 * with the local-engine path, enforcing parity through the result shape.
 */
async function runThinClientRouted(
  op: Operation,
  params: Record<string, unknown>,
  cfg: GBrainConfig,
  cliOpts: CliOptions,
  ambientScope: AmbientSourceBinding | null = null,
): Promise<void> {
  // ENG-4: per-op timeout default; user override wins.
  const defaultTimeoutMs = op.name === 'think' ? 180_000 : 30_000;
  const timeoutMs = cliOpts.timeoutMs ?? defaultTimeoutMs;

  // SIGINT support: aborts in-flight HTTP cleanly (exit 130 is the standard
  // SIGINT exit code; our error switch maps `network/aborted` to that).
  const sigintController = new AbortController();
  const onSigint = () => {
    sigintController.abort(new Error('SIGINT'));
  };
  process.on('SIGINT', onSigint);

  // v0.31.1 (Issue #734, cherry-pick B): print identity banner to stderr
  // BEFORE the routed call. Banner failure suppresses the banner only —
  // never the underlying command. Suppression honors --quiet, non-TTY,
  // and GBRAIN_NO_BANNER=1.
  await printIdentityBannerBestEffort(cfg, cliOpts, sigintController.signal);

  try {
    const { callRemoteTool, unpackToolResult } = await import('../core/mcp-client.ts');
    const wireParams = op.params.json ? params : (({ json: _json, ...rest }) => rest)(params);
    const raw = await timeCliPhase('remote', () => callRemoteTool(cfg, op.name, wireParams, {
      timeoutMs,
      signal: sigintController.signal,
      ...(op.mutating ? { writeWaitMs: currentCliWriteWait().waitMs } : {}), ...(cliOpts.room !== undefined ? { meta: { room: cliOpts.room } } : {}),
    }).catch(async (e: unknown) => { // large pages: a page too big for one response is paged to its end, verified, then printed
      if (op.name === 'known_names') throw await knownNamesRemoteError(cfg, e, timeoutMs);
      if (op.name !== 'get_page') throw e;
      const { printPagedPage, remoteErrorCode, wantsWholePage } = await import('./page-render.ts');
      if (remoteErrorCode(e) !== 'page_too_large_for_inline' || !wantsWholePage(params, e)) throw e;
      await printPagedPage(async p => unpackToolResult(await callRemoteTool(cfg, 'get_page', p, { timeoutMs, signal: sigintController.signal })), params, writeStdoutFinal);
      return null;
    }));
    if (raw === null) { if (cliOpts.room !== undefined) process.stderr.write((await import('./room.ts')).roomNotMarkedLine(op.cliHints?.name ?? op.name)); return; } // GBRA-498: a paged page carries no marks
    // T15/FOV-1: lift the server's retrieval meta off the envelope before
    // unpacking (old servers lack _meta — capture is simply skipped).
    const envelopeMeta = extractResponseMeta(raw);
    if (envelopeMeta?.retrieval) captureRetrievalMeta('retrieval', envelopeMeta.retrieval);
    checkHostHonoredParams(op, wireParams, raw);
    const { result, stderr: stampText } = cliOpts.room === undefined ? withRoutedNotices(op.name, unpackToolResult(raw), envelopeMeta, params.json === true) : await (await import('./room.ts')).routedWithRoom(op.name, unpackToolResult(raw), envelopeMeta, params.json === true, cliOpts.room); // GBRA-498: the host's marks, or every item unknown
    if (op.name === 'get_page' && await (await import('./page-render.ts')).finishAsOfRead(async p => unpackToolResult(await callRemoteTool(cfg, 'get_page', p, { timeoutMs, signal: sigintController.signal })) as Record<string, any>, // GBRA-217: an older host's
      result as Record<string, any>, params, writeStdoutFinal, { client: VERSION, host: identityCache.get(cfg.remote_mcp!.mcp_url)?.identity.version ?? null })) { if (stampText) process.stderr.write(stampText); return; } // reply fails closed
    hintAmbientNarrowing(op, params, result, ambientScope);
    const skew = (await import('../core/search/evidence-delivery.ts')).deliveryVersionSkewWarning(op.name, params, envelopeMeta?.retrieval as Record<string, unknown> | undefined, result);
    if (skew) process.stderr.write(skew + '\n');
    const output = require('./guest-lines.ts').withGuestLines(op.name, result, params, formatResult(op.name, result, params));
    // Awaited delivery (#3423) — same contract as the local-engine path.
    if (output) await writeStdoutFinal(output);
    if (stampText) process.stderr.write(stampText);
    reportInBandFailure(result, op.cliHints?.name ?? op.name);
    markEntityMiss(op.name, result, lastRetrievalMeta);
    maybePrintConceptNudge(op.name, params);
  } catch (e: unknown) {
    if (e instanceof RemoteMcpError) {
      const { reportPersistenceCliError } = await import('../commands/persistence-delegate.ts');
      if (await reportPersistenceCliError(e, params.json === true)) {
        process.off('SIGINT', onSigint);
        process.exit(sigintController.signal.aborted ? 130 : currentExitCode());
      }
      // D1: a server tool error renders its own code/fix; --json gets the one v1
      // envelope on stdout while transport failures keep their human text on stderr.
      const scopeDenied = isScopeErrorCode(e.detail?.code, e.detail?.canonical_code, e.detail?.reason);
      if ((e.reason === 'tool_error' && !scopeDenied) || e.detail?.code === 'serve_status_only') { process.off('SIGINT', onSigint); exitCliError(e, op.cliHints?.name ?? op.name); }
      const failExit = params.json === true ? writeCliError(e, op.cliHints?.name ?? op.name, { json: true, stderr: false }) : 1;
      const url = cfg.remote_mcp!.mcp_url;
      switch (e.reason) {
        case 'config':
          console.error(e.message);
          break;
        case 'discovery':
          console.error(`OAuth discovery failed at ${cfg.remote_mcp!.issuer_url}.`);
          console.error('Run `gbrain remote doctor` for details.');
          break;
        case 'auth':
          console.error('OAuth auth failed.');
          console.error('On the host, re-register your client:');
          console.error('  gbrain auth register-client <name> --grant-types client_credentials --scopes read,write,admin');
          break;
        case 'auth_after_refresh':
          console.error(e.detail?.code === 'access_member_disabled' ? e.message : 'OAuth auth failed after token refresh. Credentials may have been revoked.');
          if (e.detail?.code !== 'access_member_disabled') console.error('Run `gbrain remote doctor` to confirm.');
          break;
        case 'rate_limited':
          console.error(`OAuth /token is rate-limited by the server (HTTP 429)${e.detail?.retry_after_s !== undefined ? `; retry in ${e.detail.retry_after_s}s` : ''}.`);
          console.error('This is the host\'s token-mint budget, not a connectivity problem; the host operator can raise GBRAIN_OAUTH_TOKEN_RATE_LIMIT_MAX.');
          break;
        case 'token':
          console.error(`${e.message} (issuer ${cfg.remote_mcp!.issuer_url}).`);
          console.error('Run `gbrain remote doctor` for details.');
          break;
        case 'network':
          if (e.detail?.kind === 'timeout') {
            const hint = cliOpts.timeoutMs ? '' : ` (default ${defaultTimeoutMs}ms; pass --timeout=Ns to override)`;
            console.error(`Request to ${url} timed out${hint}.`);
          } else if (e.detail?.kind === 'aborted') {
            console.error('Request aborted.');
            process.off('SIGINT', onSigint);
            process.exit(130);
          } else {
            console.error(`Cannot reach ${url}. Run \`gbrain remote doctor\` for details.`);
          }
          break;
        case 'tool_error':
          console.error('Missing OAuth scope on this client.');
          console.error('On the host, re-register the client with broader scopes:');
          console.error('  gbrain auth register-client <name> --grant-types client_credentials --scopes read,write,admin');
          break;
        case 'parse':
          console.error('Server response was malformed. Run `gbrain remote doctor`.');
          break;
        default: {
          // Exhaustive switch sentinel (TS `never` — fails to build if a
          // new RemoteMcpErrorReason variant is added without a case).
          const _exhaustive: never = e.reason;
          void _exhaustive;
          console.error(`Unhandled remote error: ${e.message}`);
        }
      }
      process.off('SIGINT', onSigint);
      process.exit(failExit);
    }
    // Defense in depth: callRemoteTool's contract is that everything is
    // RemoteMcpError. If a plain Error escapes, render it generically — but
    // this should never happen post-CDX-4.
    process.off('SIGINT', onSigint);
    exitCliError(e, op.cliHints?.name ?? op.name);
  } finally {
    process.off('SIGINT', onSigint);
  }
}

// ============================================================================
// v0.31.1 (Issue #734, cherry-pick B): thin-client identity banner.
//
// Prints "[thin-client → <host> · brain: 102k pages, 265k chunks · vX.Y.Z]"
// to stderr before each routed command, so users (and agents) know they're
// talking to a real remote brain — not the empty local PGLite that motivated
// this whole release.
//
// Cache: 60s TTL, in-memory Map keyed by mcp_url. Cross-process file cache
// is deferred (marginal benefit; one mint per CLI process is fine).
// Suppression: --quiet, non-TTY, GBRAIN_NO_BANNER=1.
// Failure mode: any error in fetching identity → suppress banner; underlying
// command runs normally. Banner is observability, not load-bearing.
// ============================================================================

export interface BrainIdentity {
  version: string;
  engine: 'postgres' | 'pglite';
  page_count: number;
  chunk_count: number;
  last_sync_iso: string | null;
}

interface CachedIdentity {
  identity: BrainIdentity;
  cached_at_ms: number;
}

const IDENTITY_TTL_MS = 60_000;
const identityCache = new Map<string, CachedIdentity>();

export function bannerSuppressed(cliOpts: CliOptions): boolean {
  if (cliOpts.quiet) return true;
  if (process.env.GBRAIN_NO_BANNER === '1') return true;
  // Non-TTY default is suppressed (clean pipes); explicit env-flag overrides.
  if (!process.stderr.isTTY && process.env.GBRAIN_BANNER !== '1') return true;
  return false;
}

function formatPageCount(n: number): string {
  if (n >= 1000) {
    const k = (n / 1000).toFixed(n >= 100_000 ? 0 : 1);
    return `${k}k`;
  }
  return String(n);
}

function formatBanner(mcpUrl: string, id: BrainIdentity): string {
  const host = mcpUrl.replace(/^https?:\/\//, '').split('/')[0];
  const counts = `brain: ${formatPageCount(id.page_count)} pages, ${formatPageCount(id.chunk_count)} chunks`;
  return `[thin-client → ${host} · ${counts} · v${id.version}]`;
}

async function fetchIdentity(
  cfg: GBrainConfig,
  signal: AbortSignal,
): Promise<BrainIdentity> {
  // 2s timeout for the banner fetch — must not delay the underlying command.
  const { callRemoteTool, unpackToolResult } = await import('../core/mcp-client.ts');
  const raw = await callRemoteTool(cfg, 'get_brain_identity', {}, {
    timeoutMs: 2000,
    signal,
  });
  const id = unpackToolResult<BrainIdentity>(raw);
  return id;
}

async function printIdentityBannerBestEffort(
  cfg: GBrainConfig,
  cliOpts: CliOptions,
  signal: AbortSignal,
): Promise<void> {
  if (bannerSuppressed(cliOpts)) return;
  const mcpUrl = cfg.remote_mcp?.mcp_url;
  if (!mcpUrl) return;

  // Cache lookup keyed by mcp_url so switching hosts via `gbrain init`
  // invalidates cleanly even within a long-lived process.
  const cached = identityCache.get(mcpUrl);
  if (cached && Date.now() - cached.cached_at_ms < IDENTITY_TTL_MS) {
    process.stderr.write(formatBanner(mcpUrl, cached.identity) + '\n');
    // v0.31.11: detect remote-version drift, prompt user to upgrade.
    // bannerIsSuppressed=false here — the early return above guaranteed it.
    await maybePromptForUpgrade(cfg, cached.identity, cliOpts, false);
    return;
  }

  // Cache miss — fetch. Failure is non-fatal: banner is observability,
  // never load-bearing for the underlying command.
  try {
    const id = await fetchIdentity(cfg, signal);
    identityCache.set(mcpUrl, { identity: id, cached_at_ms: Date.now() });
    process.stderr.write(formatBanner(mcpUrl, id) + '\n');
    // v0.31.11: detect remote-version drift, prompt user to upgrade.
    await maybePromptForUpgrade(cfg, id, cliOpts, false);
  } catch {
    // Swallow. Banner suppressed; main command continues. The CDX-4
    // hardened callRemoteTool will surface the same error class on the
    // actual command call if the host is genuinely unreachable.
  }
}

/**
 * v0.27.1: shared transform for `gbrain query --image <path>` (and any future
 * CLI surface that takes an image path). Reads the file, base64-encodes,
 * derives MIME from the extension, enforces the 20MB cap. Exported so tests
 * can verify the transform without spawning a subprocess.
 *
 * Throws Error on any failure (file missing, oversized, etc.). Caller is
 * responsible for routing to process.exit(1) with a user-facing message.
 */
export function resolveQueryImage(
  imagePath: string,
  explicitMime?: string,
): { path: string; base64: string; mime: string } {
  const resolvedPath = resolveCallerPath(imagePath, process.env, process.cwd());
  const bytes = readFileSync(resolvedPath);
  if (bytes.length > 20 * 1024 * 1024) {
    throw new Error(`Error: image too large (${bytes.length} bytes, max 20MB).`);
  }
  const base64 = bytes.toString('base64');
  let mime = explicitMime;
  if (!mime) {
    const lower = imagePath.toLowerCase();
    const mimeFromExt: Record<string, string> = {
      '.png': 'image/png',
      '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.heic': 'image/heic', '.heif': 'image/heif',
      '.avif': 'image/avif',
    };
    const ext = Object.keys(mimeFromExt).find(e => lower.endsWith(e));
    mime = ext ? mimeFromExt[ext] : 'image/jpeg';
  }
  return { path: resolvedPath, base64, mime };
}

export function parseOpArgs(op: OperationMeta, args: string[]): Record<string, unknown> {
  // `gbrain search --explain`: the CLI-local formatter flag also asks the op for score attribution.
  const params = new Map<string, unknown>((op.name === 'search' || op.name === 'query') && (getCliOptions().explain || args.includes('--explain')) ? [['explain', true]] : []);
  const positional = op.cliHints?.positional || [];
  let posIdx = 0;

  let endOfOptions = false, postDashPositionals = 0; // D6: a bare `--` ends options (as in findUnknownOpFlag); later tokens are positionals
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--' && !endOfOptions) { endOfOptions = true; continue; }
    if (arg.startsWith('--') && !endOfOptions) {
      // #2185: `--key=value` inline form. Pre-fix this parsed as junk key
      // 'key=value' and consumed the NEXT token as its value, corrupting
      // positional parsing. Recognized here so the strict-flag validator and
      // the parser agree on the idiom.
      const eq = arg.indexOf('=');
      if (eq > 2) {
        const key = arg.slice(2, eq).replace(/-/g, '_');
        // CLI-local booleans `--json=<v>` / `--dry-run=<v>` parse here, not on the junk-key
        // path (which would eat the NEXT token). #9918: an inline boolean takes only true or
        // false; any other value is refused (it read as true, so `--purge=0` hard-deleted).
        if (key === 'json' || key === 'dry_run') {
          params.set(key, opBooleanValue(op, key, arg.slice(eq + 1)));
          continue;
        }
        const def = op.params[key];
        if (def || key === 'source') {
          const raw = arg.slice(eq + 1);
          params.set(key, def?.type === 'boolean' ? opBooleanValue(op, key, raw) : opFlagValue(op, key, def, raw, params.get(key)));
          continue;
        }
      }
      if (arg.startsWith('--no-')) {
        const positiveKey = arg.slice(5).replace(/-/g, '_');
        const positiveDef = op.params[positiveKey];
        if (positiveDef?.type === 'boolean') {
          params.set(positiveKey, false);
          continue;
        }
      }
      const key = arg.slice(2).replace(/-/g, '_');
      const paramDef = op.params[key];
      if (paramDef?.type === 'boolean') {
        // #4602: a boolean flag followed by the word false used to set the
        // flag TRUE (silent intent inversion, exit 0) and leave the literal
        // 'false' to bind to the next unfilled positional slot (data
        // corruption on multi-positional ops). A LITERAL true/false following
        // a boolean flag is that flag's value — consume it, matching the
        // inline `=false` spelling that already worked. Any OTHER following
        // token keeps the old semantics (flag = true, token stays positional).
        params.set(key, isBooleanLiteral(args[i + 1]) ? args[++i] === 'true' : true);
      } else if (key === 'json' || key === 'dry_run') {
        // CLI-local booleans, intentionally NOT on the operation contract
        // exposed over MCP/tools: json is the formatter flag; dry_run feeds
        // makeContext's ctx.dryRun. Neither consumes an ARBITRARY value token —
        // pre-fix, `gbrain delete x --dry-run` (trailing) set NOTHING, so
        // ctx.dryRun stayed false and the REAL delete ran despite the
        // rehearsal request (the resurrected #2185 class the red team caught).
        // #4602: a literal true/false is the one exception — it is this
        // flag's value (never a plausible positional), same as above.
        params.set(key, isBooleanLiteral(args[i + 1]) ? args[++i] === 'true' : true);
      } else if (i + 1 < args.length) {
        // #5700: a known flag of this command in the value slot is a missing
        // argument, not a value (see op-flag-tokens.ts).
        if (isKnownOpFlag(op, args[i + 1])) {
          const flag = `--${key.replace(/_/g, '-')}`;
          const stdinHint = op.cliHints?.stdin === key ? `; omit ${flag} (or put it last) to read stdin` : '';
          throw usageError(`${flag} requires a value, but '${args[i + 1]}' is a flag${stdinHint}.`, `Pass ${flag} a value before the next flag (see \`gbrain ${op.cliHints?.name ?? op.name} --help\`).`);
        }
        // #2822: a flag silently overwriting an already-set positional is
        // almost always an argument-plumbing mistake (e.g. `gbrain put
        // notes.md --content "..."` — the file path landed in `content`
        // positionally, then --content clobbered it). Warn to stderr; when
        // the discarded value names an existing file, point at capture --file.
        const prevValue = params.get(key);
        params.set(key, opFlagValue(op, key, paramDef, args[++i], prevValue));
        if (prevValue !== undefined && prevValue !== params.get(key) && !paramDef?.cliKeyValue) {
          let fileHint = '';
          try {
            if (typeof prevValue === 'string' && prevValue && existsSync(prevValue)) {
              fileHint = ` If '${prevValue}' is a file you meant to ingest, use: gbrain capture --file ${prevValue} --slug <slug>`; // nosemgrep: javascript.express.security.injection.raw-html-format.raw-html-format -- stderr text, never HTML
            }
          } catch { /* best-effort hint */ }
          process.stderr.write(`Warning: --${key.replace(/_/g, '-')} overwrites the positional value '${String(prevValue)}'.${fileHint}\n`);
        }
      } else if ((paramDef || key === 'source') && op.cliHints?.stdin !== key) {
        throw missingOpFlagValue(op, key, arg);
      }
    } else if (posIdx < positional.length && params.get(positional[posIdx]) === undefined) {
      const key = positional[posIdx++];
      params.set(key, opParamValue(op, key, op.params[key], arg, true));
      if (endOfOptions) postDashPositionals++;
    } else i = parseTrailingPostDashJsonOrThrow(op, args, i, params, positional, postDashPositionals);
  }

  for (const [key, def] of Object.entries(op.params)) {
    if (params.get(key) !== undefined) params.set(key, opStructuredValue(key, def, params.get(key)));
  }
  return Object.fromEntries(params);
}

/**
 * #3513: read stdin into an op's stdin-capable param without ever blocking
 * forever. The old inline `readFileSync(0)` in parseOpArgs assumed non-TTY
 * implies piped content; a non-TTY stdin with NO input (CI step, cron job,
 * agent harness holding an unwritten pipe open) blocked the read until kill.
 *
 * Strategy by fd kind (fstat):
 *  - TTY: skip, as before (interactive input is not an op-param source).
 *  - regular file / /dev/null / anything not a pipe or socket: readFileSync
 *    returns without blocking (`gbrain put x < file`, `< /dev/null` → '').
 *  - FIFO/socket: stream-read with a deadline on the FIRST byte only. A real
 *    pipe (`echo foo | gbrain put x`, heredocs) delivers its first byte
 *    within milliseconds; once data flows only a 60s inactivity timeout
 *    applies, reset on every chunk (slow producers stay supported).
 *    An empty-but-closed pipe (`: | gbrain put x`) EOFs immediately → ''.
 *    A pipe that never delivers a byte times out → param stays unset, so
 *    the existing required-param usage error fires (fail fast, exit 1).
 *
 * GBRAIN_STDIN_TIMEOUT_MS overrides the first-byte deadline (default 30s,
 * stderr notice at 5s). The reader is interaction.ts readStdinBounded (A5).
 * Exported for tests; called by the op dispatch right after parseOpArgs.
 */
export async function applyStdinParam(
  op: Operation,
  params: Record<string, unknown>,
): Promise<void> {
  // Branch shape (stdin hint + missing param + `!process.stdin.isTTY` gate +
  // page-ceiling cap) is pinned by the R4 regression test for PR #1325's Windows fix
  // (test/cycle/regression-pr-wave-r1-r2-r4.test.ts) — keep the spelling.
  if (op.cliHints?.stdin && !params[op.cliHints.stdin] && !process.stdin.isTTY) {
    const content = await readStdinBounded();
    if (content === null) return; // no input arrived — let the required-param check fail fast
    // #2822: empty/whitespace-only stdin is NO input, not a real value. A CI
    // step's `< /dev/null`, an agent harness's empty pipe, or a botched
    // redirect used to land '' in the param and flow into a destructive
    // empty write; leaving the param unset makes the required-param usage
    // error fire instead (same fail-fast as the #3513 timeout path).
    if (content.trim() === '') return;
    const MAX_STDIN = PAGE_MAX_BYTES; // the 24 MiB page ceiling
    if (Buffer.byteLength(content, 'utf-8') > MAX_STDIN) {
      exitCliError(opError('payload_too_large', `stdin content exceeds ${MAX_STDIN} bytes (the 24 MiB page ceiling).`, 'Nothing was written. A page larger than the ceiling cannot be stored in this version; see docs/guides/memory-boundaries.md#large-pages.'), op.cliHints?.name ?? op.name);
    }
    params[op.cliHints.stdin] = content;
  }
}

/**
 * Legacy-signature shim over interaction.ts readStdinBounded (A5): the full
 * stdin content, '' for a readable-but-empty stdin, or null for anything else
 * (first-byte or inactivity timeout, stream error, closed fd). No byte cap
 * here: applyStdinParam keeps its own page-ceiling check and message.
 */
export async function readStdinBounded(): Promise<string | null> {
  const r = await readStdinPayload({ maxBytes: Infinity });
  return r.kind === 'data' ? r.text : r.kind === 'empty' ? '' : null;
}

/**
 * #2098: thin-client source scoping. Locally, --source / GBRAIN_SOURCE /
 * .gbrain-source resolve to ctx.sourceId in makeContext; the thin-client
 * route short-circuits before that, so `gbrain query --source X` against a
 * remote brain silently searched unscoped. This runs the engine-free tiers
 * (flag → env → dotfile; the DB-backed tiers can't run without an engine —
 * the server's grant scoping covers the rest) and maps the result onto the
 * op's `source_id` wire param.
 *
 * Ops that declare their OWN `source` param (facts add, etc.) are left
 * untouched — their --source is an op param, not scope. An explicit --source
 * on an op with no source_id wire param throws (loud beats silent drop);
 * ambient env/dotfile scope with nowhere to send it is ignored, matching the
 * pre-fix behavior for non-scopeable ops. Exported for tests.
 */
// Ops whose `source_id` wire param is NOT read-scope semantics: get_skill's
// source_id flips the lookup from host catalog to brain-resident-pack
// (getResidentSkillDetail). Ambient env/dotfile scope must never leak into
// these; an explicit --source-id still passes through untouched above.
const NON_SCOPE_SOURCE_ID_OPS = new Set(['get_skill', 'list_skills']);

/**
 * Returns the ambient binding (GBRAIN_SOURCE / .gbrain-source) mapped onto `source_id`
 * (`prefer_source_id` on ops that declare it: it orders a lookup, never narrows it); null when the
 * scope came from a flag or nothing was mapped.
 */
export function applyThinClientSourceScope(
  op: Operation,
  params: Record<string, unknown>,
  cwd?: string,
): AmbientSourceBinding | null {
  if (opOwnsSource(op)) return null;
  assertSingleSourceScopeFlag(op, params);
  if (params.source === '' || params.source_id === '') throw missingOpFlagValue(op, params.source === '' ? 'source' : 'source_id', params.source === '' ? '--source' : '--source-id');
  const explicit = typeof params.source === 'string' ? params.source : null;
  delete params.source; // never a wire param on these ops — don't leak it
  // Explicit per-call scope already on the wire wins over ambient tiers.
  if (params.source_id !== undefined || params.all_sources === true) return null;
  if (AMBIENT_FREE_SCOPE_OPS.has(op.name)) return ambientFreeThinClientScope(params, explicit, cwd); // G8: never the ambient binding
  const resolved = resolveSourceIdEngineFree(explicit, cwd);
  if (!resolved) return null;
  if (!('source_id' in op.params) || NON_SCOPE_SOURCE_ID_OPS.has(op.name)) {
    if (explicit) {
      const hint = NON_SCOPE_SOURCE_ID_OPS.has(op.name)
        ? `(its source_id parameter is not a scope filter; pass --source-id explicitly if you mean it)`
        : `(the remote op has no source_id parameter; the server scopes it to your grant)`;
      throw new Error(
        `gbrain ${op.cliHints?.name || op.name} does not accept --source on a thin-client install ${hint}.`,
      );
    }
    return null; // ambient env/dotfile scope with nowhere to send it
  }
  params[!explicit && 'prefer_source_id' in op.params ? 'prefer_source_id' : 'source_id'] = resolved;
  if (explicit) return null;
  const env = process.env.GBRAIN_SOURCE;
  return { sourceId: resolved, via: env && env.length > 0 ? 'GBRAIN_SOURCE' : '.gbrain-source' };
}

// Exported for tests (same import-safety contract as applyThinClientSourceScope).

/** #7619: the argv a CLI_ONLY handler receives, `--flag=value` split or refused (cli/flag-equals.ts); commands with their own `=`-aware parser keep it. */
export async function cliOnlyFlagArgs(command: string, subArgs: string[]): Promise<{ args: string[] } | { refusal: OperationError }> {
  const handParsedSearch = command === 'search' && (SEARCH_SUBCOMMANDS as readonly string[]).includes(subArgs[0] ?? ''), keyed = READER_ALIASES[command] ?? command;
  if (!CLI_ONLY.has(command) && !handParsedSearch || equalsExempt(command, subArgs) || strictSpecFor(command, subArgs) || OWN_EQUALS_PARSERS.has(keyed) || OWN_EQUALS_PARSERS.has(`${keyed} ${subArgs[0]}`)) return { args: subArgs };
  return splitFlagEquals(command, subArgs);
}

/** call and config set take arbitrary values, and eval brainbench refuses unknown tokens with its own exit code; every other validation-exempt path (jobs submit, config get and unset) reads exact tokens, apart from the consent values EQUALS_READERS keeps for jobs submit. */
function equalsExempt(command: string, subArgs: string[]): boolean {
  return command === 'call' || command === 'config' && subArgs[0] === 'set' || command === 'eval' && subArgs[0] === 'brainbench';
}

export { findUnknownFlag, buildCliAliases, cliAliases, findUnknownOpFlag, validateCommandFlags };

setSkillSurfaceProvider(cliSurface);


const SELECTED_CONFIG_BY_ENGINE = FILE_CONFIG_BY_ENGINE;

/**
 * Adversarial-review fixup (PR #4186): which BrainEngine instances came from
 * connectMountEngine. Keyed on the engine object itself — same engine-keyed
 * weak-reference pattern as MERGED_CONFIG_BY_ENGINE above (a WeakMap; this is
 * a WeakSet since there's no payload to store, just membership), and for the
 * same reason that comment gives: a process can hold more than one engine,
 * so any guard that decides per-engine behavior must bind to the specific
 * engine instance, not to process-wide module state. (The prior version of
 * this fixup checked a module-level `activeBrainId` variable instead; that
 * drifts from the `engine` argument makeContext actually receives if a
 * process ever holds a host engine and a mount engine at once — the CLI
 * doesn't today, but nothing enforces that.) Weak so a disconnected mount
 * engine does not pin memory.
 */
const MOUNT_ENGINES = new WeakSet<BrainEngine>();

/**
 * @internal Exported for test/eval-capture-db-plane.test.ts.
 *
 * Publishing the merge is the whole point of the map — if the `set` in
 * connectEngine is ever dropped, makeContext silently falls back to
 * re-merging and every command pays the per-key reads twice with no test
 * going red. The seam lets a test prime the map the way connectEngine does
 * and observe that no further reads happen.
 */
export const __testing = {
  publishMergedConfig(engine: BrainEngine, config: GBrainConfig): void {
    MERGED_CONFIG_BY_ENGINE.set(engine, config);
  },
  // Test-only seam for the mount-engine guard in makeContext's DB-plane
  // fallback (see the #1475 comment there). Mirrors the MOUNT_ENGINES.add
  // connectMountEngine makes on a real mount connect, without needing a live
  // BrainRegistry.
  markEngineAsMountForTests(engine: BrainEngine): void {
    MOUNT_ENGINES.add(engine);
  },
  // Test-only entry for test/cli-dispatch-lifecycle.serial.test.ts: the real
  // dispatcher, driven in-process with recorded engine lifecycle calls.
  main,
};

export async function makeContext(engine: BrainEngine, params: Record<string, unknown>, op?: Pick<Operation, 'params'> & { name?: string; mutating?: boolean; cliHints?: { name?: string } }): Promise<OperationContext> {
  // v0.31.8 (D11): resolve sourceId via the canonical 6-tier chain. Honors
  // --source / GBRAIN_SOURCE / .gbrain-source / path-match / brain default /
  // 'default'. Wrapped in try/catch so a doctor / single-source brain that
  // never set up sources still returns 'default' silently.
  let sourceId: string | undefined;
  // #2561: when the source resolved via a NON-explicit tier (path-match /
  // brain default / sole-non-default / seed default), unqualified search-shaped
  // reads span every `config.federated = true` source. Computed here (the
  // trusted local boundary) and consumed by federatedSearchScope
  // (src/core/ops/context.ts), which widens only an unqualified read with no
  // OAuth grant; remote transports compute the same field for no-grant tokens.
  let localFederated: string[] | undefined;
  let sourceImplicit = true, sourceFromCheckout = false;
  // params.source is set when a CLI flag was parsed for the op (rare; most
  // CLI ops don't take --source). Falls through to env/dotfile/path-match.
  // An op that owns `source` (opOwnsSource) receives it as its own param.
  const explicit = op && opOwnsSource(op) ? null : (params.source as string | undefined) ?? null;
  const { resolveSourceWithTier, localFederatedSourceIds, SourceTargetError, refusedSourceTarget, assertCanonicalCheckoutForWrite } = await import('../core/source-resolver.ts');
  try {
    // GBRA-156: the source resolution reads config through the table the connect-time merge already read.
    const { commandStartupConfig, withRequestConfigSnapshot } = await import('../core/config-snapshot.ts');
    await withRequestConfigSnapshot(engine, async () => {
      const resolved = await resolveSourceWithTier(engine, explicit);
      sourceId = resolved.source_id;
      sourceImplicit = resolved.tier !== 'flag' && resolved.tier !== 'env' && resolved.tier !== 'dotfile'; sourceFromCheckout = resolved.tier === 'local_path';
      localFederated = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier);
    }, commandStartupConfig(engine));
  } catch (err) {
    // #1712: an EXPLICIT --source that fails to resolve (invalid id, or a
    // source that doesn't exist) must error loudly — the blanket swallow
    // turned `--source __all__` and typos into a silent `default` scope,
    // which is how three bug reports became debugging sessions.
    // Ambient user-selected targets (GBRAIN_SOURCE / .gbrain-source /
    // sources.default) are just as authoritative as --source. Only structural
    // pre-init failures retain the legacy default fallback.
    if (explicit || err instanceof SourceTargetError || await refusedSourceTarget(engine, err)) throw err;
    // Ambient resolution failed (e.g. sources table doesn't exist on a fresh
    // pre-init brain). Leave sourceId unset; engine read methods fall through
    // to the cross-source view (D16 back-compat path).
    sourceId = undefined;
  }
  if (!enforcedClass && process.env.GBRAIN_ENFORCED_MEMBER === undefined && op?.mutating === true && sourceImplicit && !sourceFromCheckout && params.source_id === undefined) await assertCanonicalCheckoutForWrite(engine, op, params, sourceImplicit, sourceFromCheckout, false, await (await import('../core/persistence/unsourced-put-fork.ts')).localWriterAllowedSourceIds(engine));
  // #1475 — the operation context must carry the DB plane, not just file/env.
  // `gbrain config set` writes DB-plane keys and `gbrain config get` reads
  // them back, but every op-side gate reads `ctx.config` — so building this
  // from the sync, file-only `loadConfig()` made those writes inert
  // (`eval.capture` was the reported case: set, echoed back, still off).
  //
  // connectEngine already performs exactly this merge after connect for the
  // HOST brain; it publishes the result, so the normal CLI path costs ZERO
  // additional config reads. The fallback merge below only runs when both
  // (a) the engine was never published (callers that reach makeContext with
  // an engine connectEngine never saw — tests with a stub engine) AND
  // (b) the engine is not a mount engine (MOUNT_ENGINES, set by
  // connectMountEngine). A mounted brain's engine never re-merges here.
  // connectMountEngine's own docstring only promises that a mount's DB-plane
  // model config is never merged into the caller's AI gateway; it says
  // nothing about ctx.config, and this fallback — added for #1475 after that
  // docstring was written — would otherwise happily merge a mount's DB-plane
  // config into the caller's context too, which is the same kind of leak the
  // gateway guarantee exists to prevent (a caller trusting a mount's config
  // as if it were its own). Skipping the merge for mount engines closes that
  // gap and, as a side effect, avoids adding a full per-key DB round-trip to
  // every mounted-brain command (the #3980 cost this whole publish/consume
  // split exists to avoid). Mounted brains keep the same file/env-only
  // config makeContext built before #1475.
  //
  // Fail-open, but not silent. The expected failure — a brain mid-migration
  // whose config table does not exist yet — is already absorbed per key inside
  // loadConfigWithEngine, so anything that escapes to here is unexpected (a
  // contract violation such as a malformed listConfigKeys result). Falling
  // back to the file plane keeps the command usable, but swallowing it without
  // a word would turn "the DB plane silently did nothing" back into a mystery —
  // which is the whole shape of #1475. Warn and continue.
  const callerConfig = tryLoadConfig();
  const mountConfig = MOUNT_ENGINES.has(engine) ? SELECTED_CONFIG_BY_ENGINE.get(engine) : null;
  const fileConfig = mountConfig ? overlayMountConfig(mountConfig, callerConfig) : callerConfig ?? { engine: 'postgres' as const };
  let mergedConfig = MERGED_CONFIG_BY_ENGINE.get(engine) ?? fileConfig;
  if (!MERGED_CONFIG_BY_ENGINE.has(engine) && !MOUNT_ENGINES.has(engine)) {
    try {
      mergedConfig = (await loadConfigWithEngine(engine, fileConfig)) ?? fileConfig;
    } catch (err) {
      console.warn(
        `[config] DB-plane merge failed; using file/env config only. ` +
        `Values set via \`gbrain config set\` will not apply to this command: ` +
        `${(err as Error).message}`,
      );
      mergedConfig = fileConfig;
    }
  }

  return {
    engine,
    config: mergedConfig,
    logger: { info: console.log, warn: console.warn, error: console.error },
    dryRun: (params.dry_run as boolean) || false,
    // Local CLI invocation — the user owns the machine; do not apply remote-caller
    // confinement (e.g., cwd-locked file_upload).
    remote: false, admissionOrigin: 'interactive', // #6696 (A5): the user's own CLI writes
    cliOpts: getCliOptions(),
    writeWaitMs: currentCliWriteWait().waitMs, // #5232
    // v0.34 D4: sourceId is REQUIRED at the type level. Fall back to 'default'
    // when resolveSourceId returned undefined (fresh pre-init brain, no sources
    // table). Matches dispatch.ts's auto-fill so the contract holds across
    // every transport.
    sourceId: sourceId ?? 'default',
    // Brain axis: the id connectEngine resolved for this process. Module
    // state, NEVER params — caller-supplied params.brain must not select a
    // brain (that would be an untrusted-caller cross-brain hole over MCP).
    brainId: activeBrainId,
    ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
    ...(sourceImplicit && !enforcedClass && process.env.GBRAIN_ENFORCED_MEMBER === undefined ? { localSourceImplicit: true, ...(sourceFromCheckout ? { localSourceFromCheckout: true } : {}) } : {}),
    // T15/FOV-1: capture the retrieval meta for formatResult's empty-result
    // render (the local-engine twin of the MCP _meta.retrieval channel).
    emitResponseMeta: captureRetrievalMeta,
    emitNotice: captureOpNotice, // A6/F8: rendered after the result by applyCliOpNotices
  };
}

/**
 * T15/FOV-1: the retrieval meta for the CURRENT CLI invocation, captured
 * from either result path — the local engine path via ctx.emitResponseMeta,
 * the thin-client routed path via the envelope's `_meta.retrieval`. Read by
 * formatResult's empty-result branch so `gbrain search`/`query` stop
 * printing a bare "No results." when the pipeline actually degraded.
 * Module state is safe here: one op per CLI process.
 */
let lastRetrievalMeta: Record<string, unknown> | null = null;

export function captureRetrievalMeta(key: string, value: unknown): void {
  if (key === 'retrieval' && value !== null && typeof value === 'object') {
    lastRetrievalMeta = value as Record<string, unknown>;
  }
}

// Exported for tests.
export function resetRetrievalMetaForTests(): void {
  lastRetrievalMeta = null;
}

/** One-line parenthetical for the empty-result render. '' when no meta. */
function describeEmptyRetrieval(): string {
  const m = lastRetrievalMeta;
  if (!m) return '';
  const parts: string[] = [];
  if (typeof m.retrieved_count === 'number' && m.retrieved_count > 0) {
    parts.push(`retrieved ${m.retrieved_count} before trimming`);
  }
  // Ranking-only stages (a skipped reranker) never cause a miss — keep the
  // "retrieval healthy" verdict honest.
  const { stages, byChoice } = emptyRetrievalStages(m.degraded);
  parts.push(stages.length > 0
    ? `degraded: ${stages.join(', ')}`
    : byChoice ? KEYWORD_ONLY_BY_CHOICE_EMPTY
    : 'retrieval healthy; try the display name or --match hybrid before concluding the brain has nothing');
  return ` (${parts.join('; ')})`;
}

// Exported for tests (same import-safety contract as cliAliases/printOpHelp).
/**
 * #2416: hint-only steering — a concept-shaped `search` gets a one-line
 * stderr nudge toward `query`. Never fires for other ops, never reroutes
 * (search stays the cheap hot path), and honors --quiet — the same silence
 * discipline as the identity banner. Called from BOTH result paths (local
 * engine + thin-client routed); formatResult can't host this because it
 * never sees the query text.
 */
export function maybePrintConceptNudge(opName: string, params: Record<string, unknown>): void {
  if (opName !== 'search' || getCliOptions().quiet) return;
  const nudge = conceptNudge(String(params.query ?? ''));
  if (nudge) process.stderr.write(nudge + '\n');
}

/**
 * Characters of `compiled_truth` the human `history` table previews per
 * version row. `--json` returns the untruncated rows.
 */
const VERSION_TRUTH_PREVIEW_CHARS = 60;

export function formatResult(
  opName: string,
  result: unknown,
  params: Record<string, unknown> = {},
): string {
  // D2: `--json` on the op lane is the result document for every op. Only
  // search/query render it themselves (retrieval redaction + stderr notice);
  // list/stats/health/tags/timeline used to print their human table instead.
  if (params.json === true && opName !== 'search' && opName !== 'query') {
    return JSON.stringify(result, bigintToStringReplacer, 2) + '\n';
  }
  switch (opName) {
    case 'volunteer_context': {
      const r = result as any;
      // Stats mode (the feedback loop).
      if (r && r.approximate === true && Array.isArray(r.by_arm)) {
        const lines = [
          `volunteered-context precision — last ${r.days} day(s) (${r.note})`,
          `total: ${r.total_volunteered} volunteered, ${r.total_used} used`,
        ];
        for (const a of r.by_arm) {
          lines.push(`  ${a.match_arm}/${a.channel}: ${a.used}/${a.volunteered} used (precision ${a.precision})`);
        }
        if (!r.by_arm.length) lines.push('  (no volunteer events in the window)');
        return lines.join('\n') + '\n';
      }
      const pages = (r?.pages ?? []) as any[];
      if (!pages.length) return 'Nothing volunteered (no entity cleared the confidence gate).\n';
      const { formatVolunteeredPage } = require('../core/context/volunteer.ts');
      return pages.map((p) => formatVolunteeredPage(p)).join('\n') + '\n';
    }
    case 'get_page': return require('./page-render.ts').formatGetPage(result as Record<string, any>);
    case 'search_exact': return formatSearchExact(result as Parameters<typeof formatSearchExact>[0]);
    case 'list_pages': {
      const pages = result as any[];
      if (pages.length === 0) return 'No pages found.\n';
      const cell = (v: unknown): string => {
        const s = v === null || v === undefined ? '' : String(v);
        return s.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
      };
      return pages.map(p =>
        `${cell(p.slug)}\t${cell(p.type)}\t${cell(p.updated_at?.toString().slice(0, 10) || '?')}\t${cell(p.title)}`,
      ).join('\n') + '\n';
    }
    case 'search':
    case 'query': {
      const room = (result as { _meta?: { room?: unknown } } | null)?._meta?.room !== undefined && !Array.isArray(result) ? require('./room.ts').splitRoomDocument(result) : { rows: result, wrap: (doc: unknown) => doc }; // GBRA-498
      const { results, meta } = redactRetrievalOutput(room.rows as any[], lastRetrievalMeta);
      const answerId = typeof meta?.answer_id === 'string' ? meta.answer_id : undefined;
      if (answerId && results.length > 0) process.stderr.write(`answer: ${answerId} (rate with: gbrain rate ${answerId} 1-5)\n`);
      const capLine = pageCapLine(meta, '--limit'), savedFacts: string = require('../mcp/saved-facts-notice.ts').cliSavedFacts(getCliOptions().room === undefined ? meta : null, params.json === true); // --room marks no saved fact, so none prints
      for (const line of [capLine, require('../core/search/keyword-count-text.ts').cliKeywordCountLine(results, meta), require('../core/search/term-evidence.ts').cliTermEvidenceLine(meta)]) if (line) process.stderr.write(line + '\n'); // #9412 + GST-5393
      if (params.json === true) {
        const incompleteNotice = retrievalIncompleteLine(meta);
        if (incompleteNotice) process.stderr.write(incompleteNotice);
        // --explain --json: the same per-row score_details object MCP `explain: true` returns.
        if (getCliOptions().explain) for (const r of results) r.score_details ??= require('../core/search/explain-formatter.ts').buildScoreDetails(r);
        return JSON.stringify(require('../core/libraries/render.ts').withCliLibraryEvidenceJson(room.wrap(withExplainTargetJson(params, meta, searchTimingsDocument(answerId ? results.map(r => ({ ...r, answer_id: answerId })) : results, meta))), getCliOptions().room === undefined ? meta : null), null, 2) + '\n';
      }
      const cliOpts = getCliOptions(), libBlock: string = require('../core/libraries/render.ts').formatCliLibraryEvidenceBlock(cliOpts.room === undefined ? meta : null);
      process.stderr.write(searchTimingsLine(meta));
      const timingsLine = cliOpts.explain && meta?.timings ? require('../core/search/stage-timings.ts').formatTimingsSummary(meta.timings) + '\n' : '';
      if (results.length === 0) return (savedFacts || libBlock) ? `No page results.\n${savedFacts}${libBlock}${timingsLine}` : `No results.${describeEmptyRetrieval()}\n` + timingsLine;
      if (cliOpts.explain) {
        const { formatResultsExplain } = require('../core/search/explain-formatter.ts');
        return formatResultsExplain(results, meta ?? undefined) + savedFacts + libBlock;
      }
      return retrievalIncompleteLine(meta) + results.map(r => require('./search-row-format.ts').formatSearchRow(r, params.query)).join('\n') + '\n' + savedFacts + libBlock;
    }
    case 'get_tags': {
      const tags = result as string[];
      return tags.length > 0 ? tags.join(', ') + '\n' : 'No tags.\n';
    }
    case 'find_pages': return formatFindPages(result);
    case 'at_risk': return `${(result as { text?: string }).text ?? ''}\n`;
    case 'learned_keep':
    case 'learned_undo': return require('../core/learning/decide.ts').formatDecisions(result);
    case 'learned': return (result as { stats?: unknown }).stats ? require('../core/learning/stats.ts').formatLearnedStats((result as { stats: unknown }).stats) : require('../core/learning/read.ts').formatLearned(result);
    case 'get_stats': {
      const s = result as any;
      if (Array.isArray(s?.groups)) return formatStatsBy(s);
      const lines = [`Pages:     ${s.page_count}`];
      if (Array.isArray(s.counted_sources)) lines.unshift(`Sources:   ${s.counted_sources.join(', ') || 'none'}`);
      if (typeof s.archived_page_count === 'number') {
        lines.push(`Archived:  ${s.archived_page_count} pages in archived sources`);
      }
      lines.push(
        `Chunks:    ${s.chunk_count}`,
        `Embedded:  ${s.embedded_count}`,
        `Links:     ${s.link_count}`,
        `Tags:      ${s.tag_count}`,
        `Timeline:  ${s.timeline_entry_count}`,
      );
      if (s.pages_by_type) {
        lines.push('', 'By type:');
        for (const [k, v] of Object.entries(s.pages_by_type)) {
          lines.push(`  ${k}: ${v}`);
        }
      }
      return lines.join('\n') + '\n';
    }
    case 'get_health': {
      const h = result as any;
      // Health score weights: missing_embeddings is the heaviest (2 pts), other
      // graph quality issues are 1 pt each. link_coverage / timeline_coverage below
      // 50% on entity pages indicates the graph needs population.
      const score = Math.max(0, 10
        - (h.missing_embeddings > 0 ? 2 : 0)
        - (h.stale_pages > 0 ? 1 : 0)
        - (h.orphan_pages > 0 ? 1 : 0)
        - ((h.link_coverage ?? 1) < 0.5 ? 1 : 0)
        - ((h.timeline_coverage ?? 1) < 0.5 ? 1 : 0));
      const lines = [
        `Health score: ${score}/10`,
        ...(Array.isArray(h.counted_sources) ? [`Sources: ${h.counted_sources.join(', ') || 'none'}`] : []),
        `Embed coverage: ${(h.embed_coverage * 100).toFixed(1)}%`,
        `Missing embeddings: ${h.missing_embeddings}`,
        `Stale pages: ${h.stale_pages}`,
        `Orphan pages: ${h.orphan_pages}`,
      ];
      // gbrain#4147: null = below the small-N floor — say so instead of
      // rendering a misleading hard 0%/100%. #4772: or the pack did not load.
      const entityNa = h.entity_types_status === 'pack_unavailable'
        ? 'n/a (entity types unknown: the active schema pack did not load)'
        : `n/a (${h.entity_page_count} entity page(s) — too few to grade)`;
      if (h.link_coverage != null) {
        lines.push(`Link coverage (entities): ${(h.link_coverage * 100).toFixed(1)}%`);
      } else if (h.entity_page_count !== undefined) {
        lines.push(`Link coverage (entities): ${entityNa}`);
      }
      if (h.timeline_coverage != null) {
        lines.push(`Timeline coverage (entity pages): ${(h.timeline_coverage * 100).toFixed(1)}%`);
      } else if (h.entity_page_count !== undefined) {
        lines.push(`Timeline coverage (entity pages): ${entityNa}`);
      }
      if (h.timeline_coverage_score !== undefined) {
        lines.push(`Timeline density (${timelineScopeLabel(h.timeline_graded_scope)}): ${h.timeline_coverage_score}/15 (brain-score component)`);
      }
      if (Array.isArray(h.most_connected) && h.most_connected.length > 0) {
        lines.push('Most connected entities:');
        for (const e of h.most_connected) {
          lines.push(`  ${e.slug}: ${e.link_count} links`);
        }
      }
      return lines.join('\n') + '\n';
    }
    case 'get_timeline': {
      const entries = result as any[];
      if (entries.length === 0) return 'No timeline entries.\n';
      return entries.map(e =>
        `${e.date}  ${e.summary}${e.source ? ` [${e.source}]` : ''}`,
      ).join('\n') + '\n';
    }
    case 'get_versions': {
      const versions = result as any[];
      if (versions.length === 0) return 'No versions.\n';
      return versions.map(v => {
        // Only elide when something was actually dropped (no `Short body....`);
        // metadata-only rows (get_versions' default) preview the title instead.
        const truth = v.compiled_truth ?? v.title ?? '';
        const head = truth.slice(0, VERSION_TRUTH_PREVIEW_CHARS);
        const elided = truth.length > VERSION_TRUTH_PREVIEW_CHARS ? '...' : '';
        return `#${v.id}  ${v.snapshot_at?.toString().slice(0, 19) || '?'}  ${head}${elided}${typeof v.replaced_because === 'string' ? `\n    changed because: ${v.replaced_because}` : ''}`;
      }).join('\n') + '\n';
    }
    // MEMORY_VERBS v1 [F-E]: human-readable by default; trailing `--json`
    // escapes to the raw envelope (parseOpArgs ignores an unmatched trailing
    // flag, so the argv probe is safe).
    case 'remember': {
      if (process.argv.includes('--json')) break;
      return formatRememberResult(result as Record<string, any>, params);
    }
    case 'entity': {
      if (process.argv.includes('--json')) break;
      return formatEntityResult(result);
    }
    case 'synthesize': {
      if (process.argv.includes('--json')) break;
      const r = result as any;
      const lines = [r.answer || '(no answer)'];
      if (Array.isArray(r.sources) && r.sources.length) lines.push('', `sources: ${r.sources.join(', ')}`);
      if (Array.isArray(r.gaps) && r.gaps.length) lines.push(`gaps: ${r.gaps.join('; ')}`);
      const cost = r.cost || {};
      const tok = cost.input_tokens != null ? `${cost.input_tokens} in / ${cost.output_tokens} out` : 'tokens n/a';
      const usd = cost.usd_estimate != null ? ` (~$${Number(cost.usd_estimate).toFixed(4)})` : '';
      lines.push(`cost: ${cost.model} — ${tok}${usd}`);
      return lines.join('\n') + '\n';
    }
    default:
      // bigintToStringReplacer keeps this fallback renderer crash-proof even
      // if a future caller hands it a not-yet-normalized result. (#2450)
      return JSON.stringify(result, bigintToStringReplacer, 2) + '\n';
  }
  return JSON.stringify(result, null, 2) + '\n';
}

/**
 * Multi-topology v1: thin-client refusal set. These commands require a local
 * engine; if `~/.gbrain/config.json` has `remote_mcp` set, the dispatch guard
 * refuses them with a canonical error pointing at the remote host. The check
 * runs before per-command dispatch so the error message is consistent.
 *
 * `serve` is in this set because `gbrain serve` (stdio or http) requires a
 * local engine to expose. Thin clients don't have one to expose.
 *
 * `doctor` is intentionally NOT in this set — task 4 routes it to
 * `runRemoteDoctor` for thin-client installs.
 */
/**
 * v0.31.1 (Issue #734, CDX-5 + cherry-pick A): pinpoint refusal hints for
 * local-only commands when running on a thin-client install. Each hint names
 * the closest path (remote MCP call, host-side workflow) so users aren't
 * stuck guessing what to do next.
 *
 * Source-of-truth lives here so adding a new local-only command means
 * adding both the THIN_CLIENT_REFUSED_COMMANDS member AND the hint in one
 * place during code review.
 */
const THIN_CLIENT_REFUSE_HINTS: Record<string, string> = {
  call: '`call` dispatches against a local engine. Use the named CLI command or an authorized MCP tool through your agent, or run `gbrain call` on the host.',
  sync: 'sync runs on the brain host (the sync_brain MCP op is localOnly). With an admin grant on a git-backed filesystem source you can queue a host sync via `gbrain jobs submit sync` (submit_job); for connector sources or repo-less brains, ask the host operator to run `gbrain sync` on the brain host.',
  embed: 'embed runs on the host. Run `gbrain embed` or `gbrain cycle` on the host machine.',
  embeddings: 'embeddings enable changes the brain host config. Run `gbrain embeddings enable` (or the readiness fix) on the host machine.',
  extract: 'extract runs on the host. Run `gbrain extract` or `gbrain cycle` on the host machine.',
  'extract-conversation-facts': 'extract-conversation-facts runs on the host (requires local engine + chat gateway). Run on the host machine.',
  migrate: "migrate runs on the host's local engine. Run on the host machine.",
  'retrieval-upgrade': "retrieval-upgrade (embedding migration) rebuilds the host brain's schema + re-embeds. Run on the host machine.",
  'apply-migrations': 'schema migrations run on the host. SSH and run there.',
  'repair-jsonb': 'repair-jsonb operates on the local DB only.',
  integrity: 'integrity scans local files. Run on the host machine.',
  serve: '`serve --http` and serve\'s host flags need the brain host; bare `gbrain serve` on a thin client is a stdio bridge to it.',
  dream: 'dream runs the autopilot cycle on the host. Run `gbrain dream` on the host machine.',
  orphans: "orphans needs the host's brain. Run on the host or use the `find_orphans` MCP tool from your agent.",
  transcripts: 'transcripts is server-private (raw chat exports stay on the host). Read transcripts on the host machine.',
  storage: 'storage operates on the local repo on disk. Run on the host.',
  takes: 'takes list/search/scorecard/calibration + add/update/resolve/supersede route to the brain host automatically (takes_* MCP ops). This subcommand (extract/revisit) is host-bound: run it on the host machine.',
  sources: 'sources commands manage local DB + config rows. Per-subcommand thin-client routing lands in v0.31.x. For now: use `sources_list` / `sources_status` MCP tools, or run on the host.',
  connectors: 'connectors manage provider session credentials in ~/.gbrain/connectors and sync your chat history on the host. Credentials never cross the wire — run on the host machine.',
  sweep: 'sweep runs the serve-resident maintenance passes against the LOCAL engine. Run it on the host (the serve process also runs it automatically).',
  'compile-context': 'compile-context compiles from the local brain; run it on the host install.',
  decide: '`gbrain decide` runs on the brain host; run it there.',
  facts: '`gbrain facts relink` runs on the brain host (it writes the entity pages there): run `gbrain facts relink --source <id> --dry-run` on that machine.',
  // v0.32 audit additions
  pages: '`pages purge-deleted` is admin+localOnly (hard-deletes from the local DB). Run on the host.',
  files: '`files list` and `files url` MCP ops are localOnly (paths live on the host filesystem). Use `gbrain files` on the host machine.',
  eval: '`eval` export/prune/replay touch the local engine and have no MCP equivalents. Run `gbrain eval` on the host.',
  'code-def': '`code-def` needs symbol-aware lookup that has no MCP op yet. Run on the host or use `search` from your agent with a symbol-shaped query.',
  'code-refs': '`code-refs` has no MCP op yet. Run on the host.',
  'code-callers': '`code-callers` has no MCP op yet. Run on the host.',
  'code-callees': '`code-callees` has no MCP op yet. Run on the host.',
  // scratch-DB audit additions
  pricing: "pricing registers model prices in the host brain's config and is trusted-local only (a remote caller could void a cost cap). Ask the brain's operator to run `gbrain pricing set <model> ...` on the host.",
  config: "config reads/writes the host brain's config plane. Edit the host's .gbrain/config.json (file-plane keys) or run on the host with GBRAIN_HOME set. self_upgrade.* keys are machine-local and work here.",
  jobs: '`jobs list`, `jobs get <id>`, `jobs wait <id>`, `jobs stats`, `jobs submit <sync|import|lint|lint-fix>`, `jobs cancel <id>`, and `jobs retry <id>` are thin-client routable (admin scope). This subcommand or flag runs against the host queue — ask the host operator to run it on the brain host.',
  // Gap-closure wave [OV6]: routable subcommands are intercepted before this
  // hint fires — these fire only for the host-bound remainder.
  search: '`search modes` (read scope) and `search stats|tune` (admin scope) route to the brain host automatically (search_modes / search_stats / search_tune MCP ops). The modes reset form, modes with the source flag (the reset dry-run), and tune apply mutate or preview host config, and `diagnose` runs live retrieval — run those on the brain host.',
  cache: '`cache stats` routes to the brain host automatically (cache_stats MCP op). clear/prune mutate the host cache — run those on the host.',
  repair: 'repair runs on the brain host (it publishes coordinated page writes against the local engine). Run `gbrain repair` on the brain host.',
  projections: 'projections drain rebuilds text projections against the local engine. Run `gbrain projections drain` on the brain host.',
  quarantine: '`quarantine list` routes to the brain host automatically (quarantine_list MCP op). scan/clear are host-bound (bulk re-import; the clear trust decision) — run those on the host.',
  advisor: 'advisor ranks next actions from the host brain. Use the `advisor` MCP tool from your agent (when the host publishes it), or run `gbrain advisor` on the host.',
  export: 'export dumps the host brain to disk and has no MCP equivalent. Run `gbrain export` on the host, or read pages with the `get_page` MCP tool.',
  wakeshift: '`wakeshift watch job|write|cron` and `wakeshift accept-terms` route to the brain host automatically (watch_job / watch_write_request / watch_cron / accept_wakeshift_terms MCP tools). enable, disable, status and test read or change the brain host\'s Wakeshift key and settings: run those on the brain host.',
  works: 'Published-works registration and sync run on the brain host; remote agents read published works via search and get_page.',
  library: 'Reference library attach/index/grant/revoke/disconnect run on the brain host; remote agents read authorized libraries via query, search, recall, library_list, and library_cite.',
  'extraction-review': 'extraction-review is localOnly and runs on the brain host. Remote callers can use `gbrain extract-entities` / `gbrain extraction-pending` (CLI + MCP) or the MCP-only `extract_facts` tool; ask the host operator to run `gbrain extraction-review` on the brain host.',
  agent: 'agent subcommands (`register`, `run`, `logs`) run on the brain host. For remote delegation with a `delegating-agent` grant, call the `submit_agent` and `get_agent_job` MCP tools instead.',
  import: 'import reads files on the brain host. With an admin grant on a git-backed filesystem source you can queue a host import via `gbrain jobs submit import`; otherwise ask the host operator to run `gbrain import` on the brain host.',
  models: 'models inspects and configures provider models on the brain host. Ask the host operator to run `gbrain models` on the brain host.',
  'book-mirror': 'book-mirror writes a local mirror from the brain host. Ask the host operator to run `gbrain book-mirror` on the brain host.',
  brainstorm: 'brainstorm runs against the local engine on the brain host. Ask the host operator to run `gbrain brainstorm` on the brain host.',
  lsd: 'lsd runs against the local engine on the brain host. Ask the host operator to run `gbrain lsd` on the brain host.',
  calibration: 'calibration runs against the local engine on the brain host (use `gbrain takes calibration` for remote read-only take calibration). Ask the host operator to run `gbrain calibration` on the brain host.',
  'conversation-parser': 'conversation-parser scan writes into the brain host engine (`list-builtins` and `validate` work locally without a brain). Ask the host operator to run `gbrain conversation-parser scan` on the brain host.',
};

/**
 * v0.31.1: emit a pinpoint refusal hint for a thin-client-incompatible
 * command and exit 1. Falls back to a host-only message (never claiming a
 * remote MCP twin exists for a refused/localOnly command).
 */
function refuseThinClient(command: string, mcpUrl: string): never {
  const hint = THIN_CLIENT_REFUSE_HINTS[command];
  const message = hint
    ? `\`gbrain ${command}\` is not routable (thin-client of ${mcpUrl}); run it on the brain host.`
    : `\`gbrain ${command}\` requires a local engine (thin-client of ${mcpUrl}); run it on the brain host.`;
  exitCliError(opError('requires_local_engine', message,
    hint ?? `Ask the brain host operator to run \`gbrain ${command}\` on the brain host (this machine is a thin client of ${mcpUrl} with no local engine).`, {
      ...(hint ? { why: hint } : {}),
      fix: { argv: ['gbrain', command, ...thinRefusalSubcommand(command)], consent: [], actor: 'host_admin', requires_exclusive: false,
        why: 'The brain database lives on the brain host; run this command on the brain host (this machine only forwards MCP calls).' },
    }), command);
}

/** The refused invocation's subcommand word and, for `trust`, its typed ref (id-shaped only, per A1 argv safety), for the host-side fix. */
function thinRefusalSubcommand(command: string): string[] {
  const argv = process.argv.slice(2);
  const [next = '', ref = ''] = argv.slice(argv.indexOf(command) + 1); // #5575: `trust <verb> <ref>` keeps its typed ref (f12, tp7, p:source/slug)
  return argv.includes(command) && /^[a-z][a-z0-9-]*$/.test(next) ? [next, ...(command === 'trust' && /^(?:(?:f|t|h|e|a|tp)\d{1,18}|p:[a-z0-9_-]{1,64}\/[a-z0-9][a-z0-9/_.-]{0,200})$/.test(ref) ? [ref] : [])] : [];
}


const ENGINE_CONNECT_HOOKS: EngineConnectHooks = { SELECTED_CONFIG_BY_ENGINE, completeStartup: completeEngineStartup };
/** Dispatcher-owned pieces the command modules under src/cli/commands/ receive (see CliDispatchContext). */
const CLI_DISPATCH_CONTEXT: CliDispatchContext = {
  connectEngine, completeStartup: completeEngineStartup,
  hydrateDbPlaneConfig: async (engine) => { const cfg = SELECTED_CONFIG_BY_ENGINE.get(engine); if (cfg && !MOUNT_ENGINES.has(engine)) await (await import('./db-plane-config.ts')).mergeDbPlaneConfig(engine, cfg, MERGED_CONFIG_BY_ENGINE); },
  dbMarkerBrainId,
  SELECTED_CONFIG_BY_ENGINE,
  cliModuleUrl: new URL('../cli.ts', import.meta.url).href,
  makeContext,
};

/**
 * Table step before the connectEngine() terminator: run a pre-connect record
 * (engine-free, or opening its own engine). Returns false for post-connect
 * records and for records an explicit pipeline step dispatches.
 */
async function dispatchPreConnectCommand(command: string, args: string[]): Promise<boolean> {
  const record = findCliCommand(command);
  if (!record || record.phase === 'post-connect' || record.dispatchedBy) return false;
  if (command === 'remote' && getCliOptions().brain && isThinClient(tryLoadConfig()) && args[0] && !args.includes('--help') && !args.includes('-h')) exitCliError(usageError(THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).'), 'remote');
  await (await record.load()).run(args, CLI_DISPATCH_CONTEXT);
  return true;
}

/** Table step after the connectEngine() terminator: run a post-connect record with the connected engine. */
async function dispatchConnectedCommand(command: string, engine: BrainEngine, args: string[]): Promise<void> {
  const record = findCliCommand(command);
  if (record?.phase !== 'post-connect') return;
  await (await record.load()).run(engine, args, CLI_DISPATCH_CONTEXT);
}
/**
 * CLI-only dispatch: the explicit ordered pipeline (refactor wave 1, W4 cli).
 * The command table (src/cli/command-table.ts) supplies each command's
 * module; everything that depends on arguments, config or install shape
 * stays explicit and in master's order:
 *
 *   1. thin-client guard, deferred-persistence routing, `agent register` guards
 *   2. table step: pre-connect records (engine-free or own-engine)
 *   3. engine-free subcommand routes, then engine-free `--help` routes
 *   4. read-only connect+dispatch timeout path (`sources list`)
 *   5. connected-dispatch preparation (sync watchdog, serve delegation, thin-client routes)
 *   6. connectEngine() terminator with degraded-serve recovery
 *   7. table step: post-connect records, then teardown/drain (never for `serve`)
 *
 * Functions tagged `@cliPipelineStage` are inlined in this order by the
 * dispatch-shape golden (test/helpers/cli-dispatch-extract.ts) and the flag
 * registry generator (scripts/generate-flag-registry.ts); keep new stages
 * tagged and called from here.
 */
async function handleCliOnly(command: string, args: string[]) {
  if (await routeCliOnlyBeforeTable(command, args)) return;
  (await import('../core/moving-to-agent.ts')).noteMovingCommand(command, args);
  if (await dispatchPreConnectCommand(command, args)) return;
  if (await routeEngineFreeSubcommands(command, args)) return;
  if (await routeEngineFreeHelp(command, args)) return;
  if (await runReadOnlyTimeoutDispatch(command, args)) return;
  const prepared = await prepareConnectedDispatch(command, args);
  if (!prepared) return;
  const engine = await connectCliOnlyEngine(command, prepared.args);
  if (!engine) return;
  const configSnapshot = takeStartupConfigSnapshot(engine);
  try {
    await (configSnapshot ? configSnapshot.run(() => dispatchConnectedCommand(command, engine, prepared.args)) : dispatchConnectedCommand(command, engine, prepared.args));
  } finally {
    configSnapshot?.close();
    prepared.syncWatchdog?.dispose(); // #1633: tear down the hard-deadline watchdog on clean exit
    // #2084 — the CLI_ONLY fall-through teardown (drain every background-work
    // sink, THEN disconnect, under a computed-deadline backstop) lives in
    // finishCliTeardown. `gbrain capture`'s fire-and-forget facts:absorb job
    // gets its drain window before PGLite's db.close() can race it into the
    // re-pump busy-loop (#1762). #1471: this is also the fall-through
    // OWNER-disconnect — the owner is torn down LAST (after the drain), so
    // module-singleton borrowers never outlive it. `serve` skips teardown
    // entirely: the daemon owns its lifecycle.
    if (command !== 'serve') {
      await finishCliTeardown({ engine });
    }
  }
}

/**
 * Pipeline stage 1: thin-client guard, deferred-persistence routing and the
 * `agent register` pre-connect guards. Returns true when the command was handled.
 * @cliPipelineStage
 */
async function routeCliOnlyBeforeTable(command: string, args: string[]): Promise<boolean> {
  // Thin-client guard: refuse DB-bound commands cleanly with a pinpoint
  // hint instead of letting them fail later inside connectEngine or
  // mid-handler. v0.31.1 routes through `refuseThinClient` so every
  // refusal carries an actionable next-step hint (CDX-5 cherry-pick A).
  // Gap-closure wave [OV6]: takes/cache/quarantine first try the
  // per-subcommand MCP routing (engine-free); unhandled subcommands fall
  // through to the refusal.
  if (THIN_CLIENT_REFUSED_COMMANDS.has(command) || command === 'cache' || command === 'quarantine') {
    const cfg = tryLoadConfig();
    if (isThinClient(cfg)) {
      const { routeThinClientCommand } = await import('../commands/thin-client-routing.ts');
      if (await routeThinClientCommand(cfg!, command, args)) return true;
      refuseThinClient(command, cfg!.remote_mcp!.mcp_url);
    }
  }

  if ((command === 'sources' || command === 'sync') && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    const { runRustNextSources, runRustNextSync } = await import('./rust-next/sources.ts');
    await (command === 'sync' ? runRustNextSync : runRustNextSources)(loadConfig()!, args); return true;
  } catch (e) { exitCliError(e, command); }

  if (command === 'auth' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    await (await import('./rust-next/auth.ts')).runRustNextAuth(loadConfig()!, args); return true;
  } catch (e) { exitCliError(e, command); }

  if (command === 'connectors' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    if (await (await import('./rust-next/collectors.ts')).runRustNextSignIn(args)) return true;
  } catch (e) { exitCliError(e, command); }

  // Local deferred connections must not bypass the remote installation route.
  if (command === 'capture' || command === 'forget' || command === 'call' || command === 'sources' && ['writer', 'reconcile', 'add', 'remove', 'archive', 'restore', 'purge', 'set-path', 'reclone'].includes(args[0]) || command === 'takes' && ['add', 'update', 'supersede', 'resolve', 'remove', 'rebuild'].includes(args[0]) && !hasHelpFlag(args)) {
    const { runDeferredPersistenceCommand } = await import('../commands/persistence-delegate.ts');
    await runDeferredPersistenceCommand(command, args, connectEngine);
    return true;
  }

  // `transcripts recent` reads through a live PGLite serve that owns the brain.
  if (command === 'transcripts' && args[0] === 'recent' && !hasHelpFlag(args)
    && await (await import('../commands/transcripts.ts')).runDelegatedTranscriptsRecent(args.slice(1))) return true;
  if (command === 'transcripts' && args[0] === 'audit-unwritten') { await (await import('../commands/transcripts-audit-unwritten.ts')).runTranscriptsAuditUnwritten(args.slice(1), { connectEngine }); return true; }

  // cathedral-6: `agent register` guards run PRE-connectEngine. A thin client
  // would otherwise build a scratch PGLite and mint dead credentials into it;
  // a live PGLite serve holds the single-writer lock, so connectEngine would
  // hang ~30s before any handler code could print guidance. (`agent` itself
  // stays out of THIN_CLIENT_REFUSED_COMMANDS — run/logs work elsewhere.)
  if (command === 'agent' && args[0] === 'register' && !hasHelpFlag(args)) {
    const cfg = tryLoadConfig();
    const wantsJson = args.includes('--json');
    const refuse = (reason: string, message: string) => {
      if (wantsJson) {
        console.log(JSON.stringify({ ok: false, reason, message }));
      } else {
        console.error(`Error: ${message}`);
      }
      process.exit(1);
    };
    if (isThinClient(cfg)) {
      const { THIN_CLIENT_REGISTER_MESSAGE } = await import('../commands/agent-register.ts');
      await (await import('../commands/thin-client-routing.ts')).refuseThinClientAgentRegister(THIN_CLIENT_REGISTER_MESSAGE, wantsJson);
    }
    if (cfg && !cfg.database_url && cfg.database_path) {
      const { probeLivePgliteHolder } = await import('../core/bootstrap/uninstall.ts');
      const holder = probeLivePgliteHolder(cfg.database_path);
      if (holder?.serve) {
        refuse('pglite_live_serve',
          `a live \`gbrain serve\` (pid ${holder.pid}) holds this PGLite brain's single-writer lock — stop the serve, run \`gbrain agent register\` again, then restart it. (Postgres brains register fine while the serve runs.)`);
      }
    }
  }
  return false;
}

/**
 * Pipeline stage 3a: engine-free subcommand routes (config / mcp pre-steps,
 * `eval <sub>` no-DB bypasses, thin-client `status` / `eval whoknows`).
 * @cliPipelineStage
 */
async function routeEngineFreeSubcommands(command: string, args: string[]): Promise<boolean> {
  // db-availability loop (5c): the DB-connection config keys must be settable
  // with the DB DOWN — "fix your URL with config set database_url" is circular
  // if config needs the broken engine first. Other config keys fall through
  // to the engine path below unchanged.
  if (command === 'config') {
    const { tryRunConfigEngineFree } = await import('../commands/config.ts');
    if (await tryRunConfigEngineFree(args)) return true;
  }
  // GBRA-438: `maintain --schedule`, `--unschedule` and a scheduled run beside a live serve open no engine (PGLite would wait on its lock).
  if (command === 'maintain' && await (await import('../commands/maintain-schedule.ts')).tryRunMaintainEngineFree(args)) return true;
  // Engine graduation owns its connections (routing rules: commands/migrate-graduation.ts routesToGraduation).
  if (command === 'migrate' && await (await import('../commands/migrate-graduation.ts')).tryRunMigrateGraduation(args)) return true;
  if (command === 'mcp') {
    const { runMcp, mcpNeedsEngine } = await import('../commands/mcp.ts');
    if (!mcpNeedsEngine(args)) { await runMcp(args); return true; }
    const cfg = tryLoadConfig();
    if (isThinClient(cfg)) {
      await (await import('../commands/thin-client-routing.ts')).refuseThinClientMcp(thinRefusalSubcommand('mcp'), true);
    }
    if (cfg?.database_path && !cfg.database_url) {
      const { probeLivePgliteHolder } = await import('../core/bootstrap/uninstall.ts');
      if (probeLivePgliteHolder(cfg.database_path)?.serve) {
        console.log(JSON.stringify({ status: 'error', reason: 'pglite_live_serve', message: 'Use --admin-token-file with this running server’s admin credential; the command will provision through its existing engine.' }));
        setCliExitVerdict(1);
        return true;
      }
    }
  }
  if (command === 'sweep' && (args.includes('--help') || args.includes('-h'))) {
    // SWEEP_HELP is engine-independent and must print on a fresh install
    // (the sync/capture/enrich pre-engine-bind precedent). runSweep's --help
    // path returns before touching the engine argument.
    const { runSweep } = await import('../commands/sweep.ts');
    await runSweep(null as never, args);
    return true;
  }
  // Unreachable: the table step already ran `auth`. Master carried this
  // second `auth` branch too; it is kept so the W0 dispatch-shape golden
  // (branchesAfterTerminatingBranch) stays byte-identical. Removing it is a
  // deliberate golden regeneration, not part of refactor wave 1.
  if (command === 'auth') {
    const { runAuth } = await import('../commands/auth.ts');
    await runAuth(args);
    return true;
  }

  // `eval cross-modal` is a pure API-call command — no DB, no brain. Bypass
  // connectEngine entirely so first-run users (no `gbrain init` yet) can
  // run the quality gate. Mirrors the dream/doctor no-DB pattern but
  // doesn't even attempt the connect (T3=A in plans/radiant-napping-lerdorf.md).
  // The handler self-configures the AI gateway from loadConfig() + process.env.
  if (command === 'eval' && args[0] === 'cross-modal') {
    const [{ runEvalCrossModal }, { readCrossModalPricingOverridesFrom, readCrossModalSlotConfigFrom }] = await Promise.all([import('../commands/eval-cross-modal.ts'), import('../core/cycle/nightly-probe-routes.ts')]);
    setCliExitVerdict(await runEvalCrossModal(args.slice(1), { slotConfig: () => readCrossModalSlotConfigFrom(() => connectEngineForServe(ENGINE_CONNECT_HOOKS, { probeOnly: true })), pricingOverridesLoader: () => readCrossModalPricingOverridesFrom(() => connectEngineForServe(ENGINE_CONNECT_HOOKS, { probeOnly: true })) }));
    return true;
  }

  // `eval run-all` is a pure orchestrator — its engine arg is unused
  // (`_engine`) and the brainbench suite it runs in-process is hermetic (brings
  // its own PGLite via createBenchmarkBrain). Bypass connectEngine so run-all
  // works with no brain configured — e.g. in CI. It returns its exit code
  // (1 when a suite failed).
  if (command === 'eval' && args[0] === 'run-all') {
    const { runEvalRunAll } = await import('../commands/eval-run-all.ts');
    setCliExitVerdict(await runEvalRunAll(null, args.slice(1)));
    return true;
  }

  // v0.32 EXP-5 (codex review #10): `eval takes-quality replay <receipt>`
  // is the ONLY sub-subcommand that doesn't need a brain — it reads a
  // receipt JSON file from disk and re-renders it. Bypass connectEngine
  // here so users can replay a receipt on a machine without DATABASE_URL.
  // run/trend/regress need the brain and fall through to the regular
  // engine-required path below.
  if (command === 'eval' && args[0] === 'takes-quality' && args[1] === 'replay') {
    const { runReplayNoBrain } = await import('../commands/eval-takes-quality.ts');
    setCliExitVerdict(await runReplayNoBrain(args.slice(2)));
    return true;
  }

  // BrainBench brings its own in-memory PGLite (longmemeval pattern) and is
  // hermetic by default — no gateway, no user brain, no config required. The
  // command owns its exit codes (0 pass / 1 regression / 2 error) and exits
  // explicitly via its grace-tick exit path (PGLite exitCode-hijack guard).
  if (command === 'eval' && args[0] === 'brainbench') {
    const { runEvalBrainBench } = await import('../commands/eval-brainbench.ts');
    if ((args.includes('--llm') || args.some((a) => a === '--decide' || a.startsWith('--decide='))) && !args.includes('--help') && !args.includes('-h')) {
      // --llm and --decide arms talk to a provider; mirror the longmemeval
      // gateway bootstrap so extraction and decide calls are keyed and priced.
      const config = loadConfig() ?? ({} as GBrainConfig);
      const { configureGateway } = await import('../core/ai/gateway.ts');
      configureGateway(buildGatewayConfig(config));
    }
    await runEvalBrainBench(args.slice(1));
    return true; // unreachable — runEvalBrainBench always exits — but keeps control flow explicit
  }

  // v0.28.8: longmemeval brings its own in-memory PGLite. Bypassing
  // connectEngine here keeps `gbrain eval longmemeval --help` and benchmark
  // runs working on machines that have no `~/.gbrain/config.json` configured.
  //
  // The in-memory brain's import + hybridSearch still embed through the
  // configured provider, so the shared eval gateway bootstrap runs first.
  if (command === 'eval' && args[0] === 'longmemeval') {
    const { runEvalLongMemEval } = await import('../commands/eval-longmemeval.ts');
    if (!(args.length > 1 && (args[1] === '--help' || args[1] === '-h'))) {
      const { configureEvalGateway } = await import('../eval/shared/gateway-bootstrap.ts');
      configureEvalGateway();
    }
    await runEvalLongMemEval(args.slice(1));
    return true;
  }

  // v0.42.x (#2390): `gbrain eval chronicle` is deterministic — brings its own
  // in-memory PGLite, no DB/gateway. CI fixture gate runs anywhere.
  if (command === 'eval' && args[0] === 'chronicle') {
    const { runEvalChronicle } = await import('../commands/eval-chronicle.ts');
    setCliExitVerdict(await runEvalChronicle(args.slice(1)));
    return true;
  }

  // #4198: `gbrain eval synthesize-concepts` gets a dedicated branch (mirror
  // of the chronicle branch above) so the generic qrels eval can't recapture
  // it — pre-fix it fell through to "Error: --qrels <path|json> is required".
  // The scaffold needs no DB and exits nonzero with an honest
  // {ok:false, status:'not_implemented'} envelope until the real evaluator
  // lands.
  if (command === 'eval' && args[0] === 'synthesize-concepts') {
    const { runEvalSynthesizeConceptsCli } = await import('../commands/eval-synthesize-concepts.ts');
    setCliExitVerdict(await runEvalSynthesizeConceptsCli(args.slice(1)));
    return true;
  }

  // v0.41.13.0: `gbrain eval conversation-parser` is pure-function
  // (parses fixture JSONL, runs parseConversation, scores results).
  // No DB access; bypass connectEngine entirely so the CI fixture
  // gate runs on machines with no `~/.gbrain/config.json`.
  if (command === 'eval' && args[0] === 'conversation-parser') {
    const { runEvalConversationParser } = await import('../commands/eval-conversation-parser.ts');
    setCliExitVerdict(await runEvalConversationParser(args.slice(1)));
    return true;
  }

  // v0.41.13.0: `gbrain conversation-parser list-builtins | validate
  // | --help` are pure (no DB access). Bypass connectEngine so the
  // operator can run them on machines with no brain configured.
  // `scan <slug>` needs a brain and falls through.
  if (
    command === 'conversation-parser' &&
    (args.length === 0 ||
      args[0] === '--help' ||
      args[0] === '-h' ||
      args[0] === 'list-builtins' ||
      args[0] === 'validate')
  ) {
    const { runConversationParser } = await import('../commands/conversation-parser.ts');
    await runConversationParser(null, args);
    return true;
  }

  // v0.33.1.3: `gbrain eval whoknows` on thin-client installs bypasses
  // connectEngine entirely — the eval routes per-query through the remote
  // `find_experts` MCP op (the v0.31.1 routing seam). Local mode falls
  // through to the engine-connected path below.
  if (command === 'eval' && args[0] === 'whoknows') {
    const cfgPre = tryLoadConfig();
    if (isThinClient(cfgPre)) {
      const { runEvalWhoknows } = await import('../commands/eval-whoknows.ts');
      setCliExitVerdict(await runEvalWhoknows(null, args.slice(1)));
      return true;
    }
  }

  // v0.41.19.0: `gbrain status` on thin-client installs bypasses connectEngine
  // entirely — Sync + Cycle route through the `get_status_snapshot` MCP op,
  // and local-only sections render as "N/A on remote brain". Local mode falls
  // through to the engine-connected dispatch path below. (`args` here is the
  // subArgs slice already — no need to re-slice past the command.)
  if (command === 'status') {
    if (args.includes('--funnel')) { setCliExitVerdict((await import('../commands/status-funnel.ts')).runStatusFunnel(args).exitCode); return true; }
    const cfgPre = tryLoadConfig();
    if (cfgPre && isThinClient(cfgPre)) {
      const { runStatus } = await import('../commands/status.ts');
      const result = await runStatus(null, args);
      setCliExitVerdict(result.exitCode);
      return true;
    }
  }
  return false;
}

/**
 * Pipeline stage 3b: engine-free `--help` for self-help commands whose
 * handler needs an engine for everything else.
 * @cliPipelineStage
 */
async function routeEngineFreeHelp(command: string, args: string[]): Promise<boolean> {
  // v0.37 fix wave (Lane D.4 + CDX2-12): short-circuit `gbrain sync --help`
  // BEFORE the engine bind. runSync has its own --help branch but can't
  // reach it without an engine — which means a user running `--help` from
  // a fresh tmpdir with no config gets a no-such-config error instead of
  // help text. Importing runSync without the engine + passing null works
  // because runSync's --help path doesn't touch the engine argument.
  if (command === 'sync' && (args.includes('--help') || args.includes('-h'))) {
    const { runSync } = await import('../commands/sync.ts');
    await runSync(null as any, args);
    return true;
  }

  // #3834: extract help is engine-independent and must work on a fresh
  // install before a brain has been configured.
  if (command === 'extract' && (args.includes('--help') || args.includes('-h'))) {
    const { runExtract } = await import('../commands/extract.ts');
    await runExtract(null as never, args);
    return true;
  }

  // v0.39.3.0 WARN-5: same pattern for `capture --help`. CLI_ONLY_SELF_HELP
  // now includes 'capture' so the generic short-circuit at :101 stays out
  // of the way, but the dispatch case at :1229 still needs an engine. The
  // pre-engine-bind branch here exposes the HELP constant without requiring
  // a configured brain (fresh-tmpdir parity with brainstorm/lsd/sync).
  if (command === 'capture' && (args.includes('--help') || args.includes('-h'))) {
    const { runCapture } = await import('../commands/capture.ts');
    await runCapture(null, args);
    return true;
  }

  // Same pattern for `takes --help`. 'takes' is now in CLI_ONLY_SELF_HELP so
  // the generic stub stays out of the way; this pre-engine-bind branch exposes
  // the subcommand usage block without a configured brain. runTakes' help path
  // returns before touching the engine.
  if (command === 'takes' && (args.includes('--help') || args.includes('-h'))) {
    const { runTakes } = await import('../commands/takes.ts');
    await runTakes(null as never, args);
    return true;
  }

  // #3686 (the #578 residue): `eval --help` reaches eval.ts's printHelp
  // engine-free. Placed AFTER the sub-owned no-DB routes above (brainbench /
  // longmemeval / run-all / cross-modal / chronicle / conversation-parser /
  // takes-quality replay / whoknows) so each sub's own usage keeps winning;
  // every remaining `eval … --help` form prints the full subcommand usage
  // instead of the old one-line stub (or a "No brain configured" error).
  // D-N1: a named subcommand (`eval replay --help`) gets its own usage. The
  // sub always sees `--help` as its first argument, the form every sub's
  // usage branch answers before it touches the engine.
  if (command === 'eval' && (args.includes('--help') || args.includes('-h'))) {
    const sub = args[0] !== undefined && !args[0].startsWith('-') ? args[0] : undefined;
    const { run } = await import('./commands/eval.ts');
    await run(null as never, sub ? [sub, '--help'] : ['--help']);
    return true;
  }

  // #3686: `storage --help` — runStorage's help guard returns before the
  // engine argument is touched.
  if (command === 'storage' && (args.includes('--help') || args.includes('-h'))) {
    const { runStorage } = await import('../commands/storage.ts');
    await runStorage(null as never, args);
    return true;
  }

  // #3686: `reindex --help` — the usage block (incl. the --multimodal flags
  // the dispatcher parses) lives in reindex.ts; printing it needs no engine.
  if (command === 'reindex' && (args.includes('--help') || args.includes('-h'))) {
    const { printReindexHelp } = await import('../commands/reindex.ts');
    printReindexHelp();
    return true;
  }
  return false;
}

/**
 * Pipeline stage 4: the read-only connect+dispatch timeout path.
 * @cliPipelineStage
 */
async function runReadOnlyTimeoutDispatch(command: string, args: string[]): Promise<boolean> {
  // v0.41.6.0 D3 (per outside-voice F1): connect-time + dispatch-time wallclock
  // timeouts for read-only commands whose hang would otherwise spin at 100% CPU
  // (the production "10-day zombie gbrain search ping" bug class). The wrap
  // covers connectEngine (so a hung schema probe / PgBouncer freeze actually
  // surfaces a timeout) AND the dispatch body (so a wedged runSearch /
  // runList honors the same deadline).
  // Per-command default: search 30s, sources list 10s. User --timeout=Ns wins.
  // Other commands (import, embed, doctor, etc.) keep their existing
  // unbounded connect — destructive / long-running commands shouldn't get
  // a default kill switch. The gate below is per-command (#3013): only the
  // commands dispatchReadOnlyCommand handles may enter this path — a
  // user-supplied --timeout on a write command must never reroute it here.
  const cliOptsResolved = getCliOptions();
  const userTimeoutMs = cliOptsResolved.timeoutMs;
  const readOnlyTimeoutMs = resolveReadOnlyDispatchTimeoutMs(command, args, userTimeoutMs);

  if (readOnlyTimeoutMs !== null) {
    const { withTimeout, OperationTimeoutError } = await import('../core/timeout.ts');
    const label = `gbrain ${command}`;
    let engine: BrainEngine;
    try {
      engine = await withTimeout(connectEngine({ oneShotRead: command === 'search' || args[0] === 'list' || args[0] === undefined }), readOnlyTimeoutMs, `${label}: connect`);
    } catch (e) {
      if (e instanceof OperationTimeoutError) {
        const hint = userTimeoutMs ? '' : ` (default ${e.ms}ms; pass --timeout=Ns to override)`;
        console.error(`${e.label} timed out${hint}.`);
        process.exit(124);
      }
      throw e;
    }
    const configSnapshot = takeStartupConfigSnapshot(engine);
    try {
      await withTimeout(configSnapshot ? configSnapshot.run(() => dispatchReadOnlyCommand(engine, command, args)) : dispatchReadOnlyCommand(engine, command, args), readOnlyTimeoutMs, label);
    } catch (e) {
      if (e instanceof OperationTimeoutError) {
        const hint = userTimeoutMs ? '' : ` (default ${e.ms}ms; pass --timeout=Ns to override)`;
        console.error(`${e.label} timed out${hint}.`);
        process.exit(124);
      }
      throw e;
    } finally {
      configSnapshot?.close();
      await finishCliTeardown({ engine });
    }
    return true;
  }
  return false;
}

interface ConnectedDispatchPlan {
  /** Arguments the post-connect record receives (autopilot resolves positionals here). */
  args: string[];
  /** #1633 sync hard-deadline watchdog, disposed after the post-connect record returns. */
  syncWatchdog: { dispose(): void } | null;
}

/**
 * Pipeline stage 5: work that must happen before connectEngine() for the
 * remaining commands (sync watchdog, serve/persistence delegation, thin-client
 * routes). Returns null when the command was handled.
 * @cliPipelineStage
 */
async function prepareConnectedDispatch(command: string, args: string[]): Promise<ConnectedDispatchPlan | null> {
  // #1633: out-of-band hard-deadline watchdog for `gbrain sync`. Installed
  // BEFORE connectEngine so a connect-phase hang (the reported zombie class) is
  // bounded too. A Bun Worker on its own OS thread SIGKILLs the process at the
  // deadline even when the main event loop is starved by a synchronous spin —
  // the only thing that stops the cron orphan-pileup. Disposed in the finally.
  let syncWatchdog: { dispose(): void } | null = null;
  // #6340: `sync status` / `sync unblock` read and schedule on the brain's own engine: no watchdog, no serve delegation (a delegate would refuse the subcommand).
  const syncOperator = command === 'sync' && (await import('../commands/sync/operator.ts')).syncOperatorVerb(args) !== null;
  if (command === 'sync' && !syncOperator) {
    (await import('../commands/sync/args.ts')).noteRetryFailedDeprecated(args);
    try {
      const { resolveSyncHardDeadline } = await import('../commands/sync.ts');
      const res = resolveSyncHardDeadline(args, {
        isTty: Boolean(process.stdout.isTTY),
        env: process.env,
      });
      if (res) {
        const { installProcessWatchdog } = await import('../core/process-watchdog.ts');
        const { syncWatchdogPlan } = await import('../core/sync-reconcile.ts');
        const plan = syncWatchdogPlan(args, res);
        syncWatchdog = installProcessWatchdog(plan.watchdog);
        (await import('../core/forward-progress.ts')).registerRunDeadline({ atMs: Date.now() + res.deadlineMs, strict: !res.progressWindowMs, ...(res.progressWindowMs ? { progressWindowMs: res.progressWindowMs } : {}) });
        process.stderr.write(plan.armedLine);
      }
    } catch (e) {
      // A bad --hard-deadline value throws here (same posture as --timeout).
      exitCliError(usageError(e instanceof Error ? e.message : String(e), 'Pass --hard-deadline a duration such as 30m or 2h.'), command);
    }
  }

  // Serve-delegated sync preflight (PGLite host brains only): a live `gbrain
  // serve` owns the single-writer lock, so connectEngine below would throw
  // LiveServeLockError — instead the sync runs INSIDE the serve over its IPC
  // socket (commands/sync-delegate.ts). Handled === delegated or politely
  // refused (exit verdict set inside); false falls through unchanged.
  if (command === 'sync' && args[0] === 'trigger' && await (await import('../commands/sync-delegate.ts')).maybeTriggerThroughServe(tryLoadConfig(), args.slice(1))) return null;
  if (command === 'sync' && !syncOperator && args[0] !== 'trigger') {
    const cfgSync = tryLoadConfig();
    if (await (await import('../commands/sync-persistence-delegate.ts')).maybeDelegateSyncToPersistence(cfgSync, args)) return null;
    const syncDir = (await import('../core/persistence/resident-owner.ts')).localBrainDir(cfgSync);
    if (syncDir && await (await import('../commands/sync-delegate.ts')).maybeDelegateSyncToServe(syncDir, args)) return null;
  }

  if (command === 'sources' && args[0] === 'refresh' && !hasHelpFlag(args) && await (await import('../commands/sources-refresh-delegate.ts')).maybeDelegateSourcesRefresh(tryLoadConfig(), args.slice(1))) return null;
  if (command === 'reindex-code') {
    if (await (await import('../commands/reindex-code-delegate.ts')).maybeDelegateReindexCode(tryLoadConfig(), args)) return null;
  }
  if (command === 'trust' && await (await import('../commands/trust.ts')).maybeDelegateTrust(tryLoadConfig(), args)) return null;
  if (command === 'identity' && await (await import('../commands/identity.ts')).maybeDelegateOwnerCard(tryLoadConfig(), args)) return null;
  if (command === 'extract' && args.includes('--stale') && !hasHelpFlag(args) && await (await import('../commands/extract-stale-delegate.ts')).maybeDelegateExtractStale(tryLoadConfig(), args)) return null;

  if (command === 'embed' && args.includes('--facts')) {
    if (await (await import('../commands/embed-facts-delegate.ts')).maybeDelegateFactEmbed(tryLoadConfig(), args)) return null;
  }

  // Serve-delegated sweep preflight (#677) — same shape as sync above: a live
  // `gbrain serve` owns the PGLite single-writer lock, so `sweep --once` used
  // to exit 1 with LiveServeLockError. The lock owner runs the sweep over its
  // IPC socket instead (commands/sweep-delegate.ts).
  if (command === 'sweep') {
    const cfgSweep = tryLoadConfig();
    const sweepDir = (await import('../core/persistence/resident-owner.ts')).localBrainDir(cfgSweep);
    if (sweepDir && await (await import('../commands/sweep-delegate.ts')).maybeDelegateSweepToServe(sweepDir, args)) return null;
  }

  // Thin-client `jobs` dispatch: `list` and `get` route over MCP (v0.32
  // routing branches in commands/jobs.ts) and never touch a local engine —
  // but falling through to connectEngine() below fabricates an empty
  // scratch PGLite in the thin-client GBRAIN_HOME and replays the entire
  // migration chain on every invocation before the remote call even runs.
  // Dispatch them engine-free here; every other jobs subcommand is
  // host-queue-bound, so refuse with a pinpoint hint instead of building
  // the scratch store.
  if (command === 'jobs') {
    const cfgJobs = tryLoadConfig();
    if (isThinClient(cfgJobs)) {
      if (getCliOptions().brain) exitCliError(usageError(THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).'), 'jobs');
      const jobsSub = args[0];
      if (jobsSub === 'list' || jobsSub === 'get' || jobsSub === 'wait') {
        const { runJobs } = await import('../commands/jobs.ts');
        await runJobs(null, args);
        return null;
      }
      if (jobsSub === 'stats' || jobsSub === 'submit' || jobsSub === 'cancel' || jobsSub === 'retry') {
        // Gap-closure wave [OV6] + GST-6066: queue health & single-job control route via MCP ops.
        const { routeThinClientCommand } = await import('../commands/thin-client-routing.ts');
        if (await routeThinClientCommand(cfgJobs!, 'jobs', args)) return null;
      }
      refuseThinClient('jobs', cfgJobs!.remote_mcp!.mcp_url);
    }
    if (args[0] === 'supervisor' && args[1] === 'status') {
      const { resolveExistingSupervisorPidFile } = await import('../core/minions/supervisor.ts');
      const { readSupervisorPid } = await import('../core/minions/supervisor-pid.ts');
      const pidFileIndex = args.indexOf('--pid-file');
      const pidFile = pidFileIndex >= 0 ? args[pidFileIndex + 1] ?? resolveExistingSupervisorPidFile() : resolveExistingSupervisorPidFile();
      if (readSupervisorPid(pidFile).running) {
        const { runJobs } = await import('../commands/jobs.ts');
        await runJobs(null, args);
        return null;
      }
    }
  }

  // Autopilot status + uninstall are filesystem-only verdicts and MUST stay
  // engine-free: a running PGLite daemon holds the exclusive DB lock, so an
  // engine-bound status would fail to connect exactly when the exit-code
  // contract matters (live daemon, DB outage). #1525: positional spellings
  // resolve to flags (or exit 2 on an unknown word) BEFORE connectEngine.
  if (command === 'autopilot') {
    const { resolveAutopilotPositionals, runAutopilotStatus, uninstallDaemon } = await import('../commands/autopilot.ts');
    args = resolveAutopilotPositionals(args);
    if (args.includes('--uninstall')) { uninstallDaemon(); return null; }
    if (args.includes('--status')) { runAutopilotStatus(args); return null; }
    if (args.includes('--pause') || args.includes('--resume')) { (await import('../commands/autopilot-pause.ts')).runAutopilotPauseCommand(args); return null; }
  }

  // Thin-client `think` dispatch: runThinkCli already routes through
  // callRemoteTool when isThinClient(cfg) (v0.31.1). Falling through to
  // connectEngine() below fails with `database_url is missing` on
  // Topology-2 installs and never reaches that branch. Official invariant:
  // detect isThinClient BEFORE connectEngine (docs/architecture/thin-client.md).
  // --save/--take stay server-gated; runThinkCli already warns.
  if (command === 'think') {
    const cfgThink = tryLoadConfig();
    if (cfgThink && isThinClient(cfgThink)) {
      const { runThinkCli } = await import('../commands/think.ts');
      await runThinkCli(null as never, args);
      return null;
    }
  }

  // These handlers already call their MCP twin on a thin client and never touch
  // the engine there; run them engine-free instead of opening one (#5102).
  if ((command === 'salience' || command === 'anomalies' || command === 'graph-query' || command === 'whoknows' || command === 'founder' || command === 'profile' || command === 'loops') &&
    isThinClient(tryLoadConfig())) {
    if (command === 'loops' && getCliOptions().brain) exitCliError(usageError(THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).'), command);
    await dispatchConnectedCommand(command, null as never, args);
    return null;
  }

  // Every recall form (including --query / --budget-tokens) routes over MCP on a thin client.
  if (command === 'recall' && isThinClient(tryLoadConfig())) {
    const { runRecall } = await import('../commands/recall.ts');
    if (getCliOptions().brain) exitCliError(usageError(THIN_CLIENT_BRAIN_FLAG_MESSAGE, 'Remove --brain, or run from a machine with local mounts (`gbrain mounts list`).'), command);
    await runRecall(null as never, args, { timeoutMs: getCliOptions().timeoutMs ?? undefined });
    return null;
  }
  return { args, syncWatchdog };
}

/**
 * Pipeline stage 6: the connectEngine() terminator, with jobs child-bootstrap
 * failure reporting and degraded-serve recovery. Returns null when `serve` ran
 * degraded (it owns its lifecycle).
 * @cliPipelineStage
 */
async function connectCliOnlyEngine(command: string, args: string[]): Promise<BrainEngine | null> {
  if (command === 'pages' && args[0] === 'move' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    await (await import('./rust-next/move.ts')).runRustNextMove(loadConfig()!, args.slice(1)); return null;
  } catch (e) { exitCliError(e, command); }
  if (command === 'recall' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    await (await import('./rust-next/recall.ts')).runRustNextRecallCommand(loadConfig()!, args); return null;
  } catch (e) { exitCliError(e, command); }
  if (command === 'transcripts' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    await (await import('./rust-next/archive.ts')).runRustNextTranscripts(loadConfig()!, args); return null;
  } catch (e) { exitCliError(e, command); }
  if (command === 'autopilot' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    await (await import('./rust-next/autopilot.ts')).runRustNextAutopilot(loadConfig()!, args); return null;
  } catch (e) { exitCliError(e, command); }
  if (command === 'correct' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') {
    const { runRustNextCorrect } = await import('./rust-next/command.ts');
    await (await import('../commands/correct.ts')).runCorrectCli(null, args, params => runRustNextCorrect(loadConfig()!, params, getCliOptions())); return null;
  }
  if (command === 'salience' && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    const { runRustNextSalience } = await import('./rust-next/command.ts');
    await (await import('../commands/salience.ts')).runSalience(null, args, params => runRustNextSalience(loadConfig()!, params, getCliOptions())); return null;
  } catch (e) { exitCliError(e, command); }
  if ((command === 'serve' || command === 'embed') && isRustNext(tryLoadConfig()) && resolveBrainIdForDbMarker(getCliOptions().brain ?? null) === 'host') try {
    if (command === 'serve') return await (await import('./rust-next/serve.ts')).runRustNextServe(loadConfig()!, args);
    await (await import('./rust-next/embed.ts')).runRustNextEmbed(loadConfig()!, args); return null;
  } catch (e) { exitCliError(e, command); }
  // All remaining CLI-only commands need a DB connection.
  // db-availability loop (4c): `serve` alone survives a dead POSTGRES here —
  // degraded mode keeps the MCP server present in the harness (the classified
  // database_error envelope + GBRAIN_DB_ACCESS marker arrive in-band on every
  // tool call) and a repaired DB recovers on the next call without a harness
  // restart. PGLite keeps die-on-startup (its repair lane is pglite-repair;
  // the single-writer lock makes a lazy reconnect proxy wrong there). The
  // no-config path still exits inside connectEngine (keyless cold-home is
  // TODOS 1050, out of scope). Kill switch: GBRAIN_SERVE_DEGRADED=0.
  let engine: BrainEngine;
  // F4: a serve (stdio or --http) with no brain / a missing or repair-failed brain / unreadable config
  // answers in status-only mode instead of exiting; it re-probes through the throw-only connect.
  // Engine graduation (§6.4): a serve (re)launched while a run owns the host brain exits 75 with graduation_in_progress.
  const serveStatus = command === 'serve' ? await import('../commands/serve-status.ts') : null;
  const serveIsHost = serveStatus ? await serveStatus.settleServeBrain(args, resolveBrainIdForDbMarker, getCliOptions().brain ?? null) : false;
  if (serveIsHost) (await import('../core/persistence/graduation-serve-guard.ts')).exitIfGraduationRunning(); const serveStatusEligible = !!serveStatus?.statusModeEligible(args, serveIsHost);
  const preConnectReason = serveStatusEligible ? serveStatus!.preConnectStatusReason() : null;
  if (preConnectReason) {
    await serveStatus!.runStatusModeServe(preConnectReason, null, args, how => connectEngineForServe(ENGINE_CONNECT_HOOKS, withCliReadOnlyConnectOpts<EngineConnectOptions>(how, command, args, getCliOptions().rawDryRun, tryLoadConfig()?.engine)));
    return null;
  }
  try {
    // A4: an observational command connects probe-only and completes startup only after consent.
    // A one-shot `recall` only reads the brain (its --since-last-run cursor is a file); --watch polls for minutes.
    let oneShotRead = false;
    if (command === 'recall') oneShotRead = !args.includes('--watch');
    engine = await connectEngine({ probeOnly: findCliCommand(command)?.startup === 'observational' || (command === 'jobs' && args[0] === 'supervisor' && args[1] === 'status'), oneShotRead, liveServeWaitMs: liveServeWaitMsForCliCommand(command, args, process.env) });
  } catch (serveConnectError) {
    if (command === 'wakeshift' && args[0] === 'emit') return await (await import('../commands/wakeshift.ts')).reportEmitConnectFailure(args.slice(1), serveConnectError, dbMarkerBrainId());
    if (command === 'jobs' && args[0] === 'child-readiness') {
      const { writeChildReadinessFailure } = await import('../core/minions/child-readiness.ts');
      process.exit(writeChildReadinessFailure(serveConnectError));
    }
    if (command === 'jobs' && args[0] === 'run-child') {
      const { CHILD_ENV } = await import('../core/minions/job-isolation.ts');
      const resultPath = process.env[CHILD_ENV.resultPath];
      if (resultPath) {
        const { writeChildBootstrapError } = await import('../core/minions/run-child.ts');
        process.exit(writeChildBootstrapError(resultPath, serveConnectError));
      }
    }
    // Gate on the engine of the RESOLVED brain, not the host config —
    // connectEngine routes mounts FIRST, so a PGLite mount's failure on a
    // postgres host must NOT get a lazy reconnect proxy (the single-writer
    // data-dir lock makes that wrong), and an unknown engine (no config)
    // keeps die-on-startup rather than defaulting to postgres.
    const resolvedEngineKind = await (async () => {
      try {
        const id = dbMarkerBrainId();
        if (id && id !== 'host') {
          const { loadMounts } = await import('../core/brain-registry.ts');
          return loadMounts().find((m) => m.id === id)?.engine ?? null;
        }
        return tryLoadConfig()?.engine ?? null;
      } catch {
        return null;
      }
    })();
    // C10: a supervisor asked for fail-fast — exit non-zero with the classified envelope on stderr.
    if (command === 'serve') {
      const failFast = await import('../core/serve-fail-fast.ts');
      if (failFast.serveFailFastRequested(args)) process.exit(failFast.writeServeFailFastEnvelope(serveConnectError));
    }
    const connectStatusReason = serveStatusEligible ? serveStatus!.statusReasonForError(serveConnectError) : null;
    if (connectStatusReason) {
      await serveStatus!.runStatusModeServe(connectStatusReason, serveConnectError, args, how => connectEngineForServe(ENGINE_CONNECT_HOOKS, withCliReadOnlyConnectOpts<EngineConnectOptions>(how, command, args, getCliOptions().rawDryRun, tryLoadConfig()?.engine)));
      return null;
    }
    if (command === 'serve' &&
      process.env.GBRAIN_SERVE_DEGRADED !== '0' &&
      process.env.GBRAIN_SERVE_DEGRADED !== 'false' &&
      resolvedEngineKind === 'postgres' &&
      !(await import('../core/foreign-database-guard.ts')).isForeignDatabaseError(serveConnectError)) {
      try {
        const d = classifyDbAccessError(serveConnectError, { url: tryLoadConfig()?.database_url ?? null, brainId: dbMarkerBrainId() });
        console.error(`${formatDbMarker(d)}\n${d.message}\n${d.remediation} Run: gbrain db-repair`);
      } catch { /* marker is best-effort; degraded serve still starts */ }
      const { createDegradedEngine } = await import('../core/degraded-engine.ts');
      const graduationGate = (await import('../core/persistence/graduation-serve-guard.ts')).engineIdentityGate();
      const degraded = createDegradedEngine({
        initialError: serveConnectError,
        // Guarded reconnect: connectEngine's no-config path calls
        // process.exit(1) directly — if config.json disappears while serve is
        // degraded, the reconnect must THROW into the classified envelope, not
        // kill the live MCP server mid-RPC. HOST brains only: a mount routes
        // through connectMountEngine before loadConfig() and needs no host
        // config, so the guard must not brick a mount serve's recovery.
        reconnect: async () => {
          if ((dbMarkerBrainId() ?? 'host') === 'host') graduationGate();
          if ((dbMarkerBrainId() ?? 'host') === 'host' && !loadConfig()) {
            throw new Error('No brain configured (config.json missing or unreadable). Run: gbrain init');
          }
          return connectEngine();
        },
      });
      (await import('../core/serve-log.ts')).installServeLogSink({ http: args.includes('--http') });
      await (await import('../commands/serve.ts')).runServe(degraded, args);
      return null; // serve doesn't disconnect
    }
    throw serveConnectError;
  }
  return engine;
}


/**
 * #3013: decide whether an invocation enters the read-only connect+dispatch
 * timeout path, and with what wallclock. Returns null for every command
 * dispatchReadOnlyCommand can't handle. The gate used to be "a timeout is
 * present" — so a user-supplied --timeout on a write command (`sync`,
 * `embed`, `import`, ...) hijacked dispatch into the read-only path, which
 * threw and exited 1 before any work ran. Pure; exported for the
 * regression test.
 */
export function resolveReadOnlyDispatchTimeoutMs(
  command: string,
  subArgs: string[],
  userTimeoutMs: number | null,
): number | null {
  if (command !== 'search' && command !== 'sources') return null;
  const defaultMs =
    command === 'search' ? 30_000 :
    (subArgs[0] === 'list' || subArgs[0] === undefined) ? 10_000 :
    null;
  return userTimeoutMs ?? defaultMs;
}

/**
 * v0.41.6.0 D3: dispatch helper for the read-only commands that take a
 * default wallclock timeout (`gbrain search`, `gbrain sources list`).
 * Keeps the timeout-wrap site in main() small and the per-command
 * dispatch logic colocated for easy extension. Pure dispatcher; no engine
 * lifecycle (caller owns connect/disconnect).
 */
async function dispatchReadOnlyCommand(engine: BrainEngine, command: string, args: string[]): Promise<void> {
  switch (command) {
    case 'search': {
      const { runSearch } = await import('../commands/search.ts');
      await runSearch(engine, args);
      return;
    }
    case 'sources': {
      const { runSources } = await import('../commands/sources.ts');
      await runSources(engine, args);
      return;
    }
    default:
      throw new Error(`dispatchReadOnlyCommand: unsupported command "${command}"`);
  }
}

// Build the AIGatewayConfig payload from a GBrainConfig. Both configureGateway
// sites in connectEngine() pass through this helper so adding a new field
// touches one place.
// v0.42 (#1780): moved to src/core/ai/build-gateway-config.ts so core modules
// (init-embed-check) can reuse it without importing the CLI entrypoint. Still
// re-exported here for back-compat with `test/ai/build-gateway-config.test.ts`
// and other callers that import it from `../../src/cli.ts`. Imported (not just
// re-exported) so cli.ts's own connectEngine() call sites bind it locally.
import { buildGatewayConfig } from '../core/ai/build-gateway-config.ts';
export { buildGatewayConfig };
import { isRustNext } from '../core/rust-next/kind.ts';
import { connectEngineForServe, liveServeWaitMsForCliCommand, noBrainError, retryOnLiveServeLock, takeStartupConfigSnapshot, type EngineConnectHooks, type EngineConnectOptions } from '../core/engine-connect.ts';
import { isReadOnlyEngine } from '../core/read-only-state.ts';
import { withCliReadOnlyConnectOpts } from '../core/cli-read-only.ts';

/**
 * Which brain this process's engine targets. Set by connectEngine after brain
 * resolution; read by makeContext so ctx.brainId carries the audit id. Never
 * derived from op params — an untrusted caller must not be able to name a
 * brain (same fail-closed shape as the #3524 remote source sentinel).
 */
let activeBrainId: string = 'host';

/** The command main() dispatched; connectEngine's thin-client refusal names it. */
let dispatchedCommand = '', dispatchedArgs: string[] = [];

/**
 * Connect to a mounted brain (brain axis, non-host). Routes through
 * BrainRegistry so:
 *   - an unknown/disabled mount id throws UnknownBrainError. Fail-closed:
 *     the pre-fix CLI silently fell back to the host brain, returning
 *     confident wrong answers (mirror of #3524's explicit --source decision);
 *   - postgres mounts get a per-instance pool, never the db.ts singleton;
 *   - NO migrations run against the mount — schema is the publisher's job
 *     (same decision as BrainRegistry.initMountBrain). Write access control
 *     is the mount's own DB credential grants: a read-only role rejects
 *     writes at the database; gbrain does not re-implement that client-side.
 * The AI gateway still configures from the HOST config (the caller's API
 * keys + model tiers) — embedding/expansion spend stays the caller's, and
 * a mount's DB-plane model config is never merged into the caller's gateway.
 */
async function connectMountEngine(brainId: string, opts?: EngineConnectOptions): Promise<BrainEngine> {
  const config = tryLoadConfig();
  if (config) {
    const { configureGateway } = await import('../core/ai/gateway.ts');
    configureGateway(buildGatewayConfig(config));
  }
  const { loadRegistry } = await import('../core/brain-registry.ts'); const registry = loadRegistry(); const cap = (process.argv.includes('--no-retry-connect') || process.env.GBRAIN_NO_RETRY_CONNECT === '1') ? 0 : opts?.liveServeWaitMs;
  const handle = await retryOnLiveServeLock((ms) => registry.getBrain(brainId, { ...(cap === undefined ? {} : { closingWaitCapMs: ms }), ...(opts?.readOnly ? { readOnly: true, ownedDisconnect: true } : {}), ...(opts?.allowPreviewApprovalWrite ? { allowPreviewApprovalWrite: true } : {}), ...(opts?.allowAuditLog ? { allowAuditLog: true } : {}) }), cap ?? 0);
  activeBrainId = brainId;
  // Fixup (PR #4186): mark this specific engine as a mount engine so
  // makeContext's DB-plane fallback (see MOUNT_ENGINES above) never re-merges
  // a mount's config into the caller's context, regardless of what other
  // engine — host or another mount — this process may also be holding.
  MOUNT_ENGINES.add(handle.engine); SELECTED_CONFIG_BY_ENGINE.set(handle.engine, overlayMountConfig(handle.config, config));
  return handle.engine;
}

/** #12353: a local brain this home opened before is never replaced by a new empty one when it is not at its path. */
async function openRecordedBrain(path: string | undefined, mount: string | undefined, connect: () => Promise<BrainEngine>): Promise<BrainEngine> {
  if (typeof path !== 'string') return connect();
  const { openedBrainIsGone, recordOpenedDatastore } = await import('../core/opened-datastores.ts');
  if (openedBrainIsGone(path)) (await import('../commands/doctor/missing-brain.ts')).assertOpenedBrainIsThere(path, dispatchedCommand || 'cli', mount);
  const engine = await connect();
  recordOpenedDatastore(path);
  return engine;
}

async function connectEngine(opts?: EngineConnectOptions): Promise<BrainEngine> {
  // Brain axis: resolve WHICH DATABASE this invocation targets before touching
  // the host engine. --brain (global flag) / GBRAIN_BRAIN_ID / .gbrain-mount /
  // mount-path-prefix resolve via the canonical 6-tier chain — the mirror of
  // the source axis in makeContext. connectEngine is the single choke point
  // every local CLI command routes through (shared ops, CLI-only commands,
  // and the search-dashboard path), so routing lands here once.
  const { resolveOpenedBrain } = await import('../core/brain-storage.ts');
  const cliOpts = getCliOptions(), brainId = resolveOpenedBrain(cliOpts.brain); noteResolvedBrain(brainId);
  if (brainId !== 'host') { const mount = (await import('../core/brain-registry.ts')).loadMounts().find((m) => m.id === brainId); const mOpts = withCliReadOnlyConnectOpts(opts, dispatchedCommand, dispatchedArgs, cliOpts.rawDryRun, mount?.engine); if (!mOpts?.oneShotRead && !mOpts?.readOnly) (await import('./capacity-shared-cache.ts')).enableCliSharedCapacityCache(); return exitOnRepairFailed(() => openRecordedBrain(mount?.engine === 'pglite' ? mount.database_path : undefined, brainId, () => connectMountEngine(brainId, mOpts))); }

  const config = loadConfig();
  if (!config) {
    // db-availability loop: this exit never reaches the bottom rejection
    // handler (direct process.exit), so the no_url marker is emitted HERE.
    // There is no error object on this path — diagnoseDbConfig is the
    // errorless config-plane entry point, never a faked Error.
    try {
      const d = diagnoseDbConfigForMarker({ source: getDbUrlSource(), envShadowed: envShadowDetected(), brainId });
      if (d && shouldEmitDbAccessMarker()) {
        console.error(formatDbMarker(d));
      }
      if (d?.reason === 'env_shadowed') console.error(d.remediation);
    } catch { /* marker is best-effort — the message below always prints */ }
    exitCliError(noBrainError(), cliCommandOf());
  }

  // A thin client has no local database. Every command that gets here would die
  // with "No database URL" (whose suggested init replaces remote_mcp) or answer
  // from an empty in-memory PGLite, so refuse with the routing hint (#5102).
  if (isThinClient(config) && !config.database_url) {
    refuseThinClient(dispatchedCommand, config.remote_mcp!.mcp_url);
  }
  const effectiveOpts = withCliReadOnlyConnectOpts(opts, dispatchedCommand, dispatchedArgs, cliOpts.rawDryRun, config.engine);
  if (!effectiveOpts?.oneShotRead && !effectiveOpts?.readOnly) (await import('./capacity-shared-cache.ts')).enableCliSharedCapacityCache(); return exitOnRepairFailed(() => openRecordedBrain(config.engine === 'pglite' ? config.database_path : undefined, undefined, () => connectEngineForServe(ENGINE_CONNECT_HOOKS, effectiveOpts)));
}

/** Startup after the probe-only connect: migrations, retired-marker cleanup, DB-plane config merge. Mounts: none. */
async function completeEngineStartup(engine: BrainEngine, opts: EngineConnectOptions = {}): Promise<void> {
  nameSpendRunEngine(engine); const config = SELECTED_CONFIG_BY_ENGINE.get(engine); if (!config || MOUNT_ENGINES.has(engine)) return;
  // #12629: refuse bare DATABASE_URL pointing at a foreign app schema BEFORE readOnly return and notice-swallowing try/catch.
  if (!opts.probeOnly || opts.readOnly || isReadOnlyEngine(engine)) await (await import('../core/foreign-database-guard.ts')).assertNotForeignDatabase(engine, { source: getDbUrlSource() });
  if (opts.probeOnly || opts.readOnly || isReadOnlyEngine(engine)) { await (await import('./db-plane-config.ts')).mergeDbPlaneConfig(engine, config, MERGED_CONFIG_BY_ENGINE, { allowInvalidModels: dispatchedCommand === 'config' || dispatchedCommand === 'models' || dispatchedCommand === 'doctor' }); return; }
  // v0.41.6.0 D4: race-tolerant CLI-side migration runner; retry+poll quiets
  // concurrent deadlock races and warns only when migrations stay stuck.
  let schemaUnclear = false;
  try {
    // migrate.ts loads every migration module; only a brain that is behind needs it.
    const { hasPendingMigrations, schemaVersionSeen } = await import('../core/migrate-pending.ts');
    const { LATEST_SCHEMA_VERSION } = await import('../core/schema-migrations/latest.generated.ts');
    const result = await hasPendingMigrations(engine)
      ? await withoutRequestConfigSnapshot(async () => (await import('../core/migrate.ts')).tryRunPendingMigrations(engine))
      : { status: 'not_needed' as const };
    schemaUnclear = result.status === 'persistent' || result.status === 'error' || !(schemaVersionSeen(engine)! <= LATEST_SCHEMA_VERSION); // unset when `version` isn't a number
    if (result.status === 'persistent') {
      writeCliNotice(migrationsNotice('Schema migrations are pending: another process attempted them but they did not complete within the retry window (usually transient). If it persists, check `gbrain doctor` for stale advisory locks and `gbrain jobs supervisor status` for crashed migration workers.'));
    } else if (result.status === 'error' && !(await import('../core/engine-capability-errors.ts')).isCapabilityMissing(result.error)) {
      // Non-deadlock error during initSchema. Surface the message and continue;
      // subsequent operations will resurface the real schema error in context.
      // A capability refusal (no migrations to run) is no notice: reads refuse typed.
      writeCliNotice(migrationsNotice(`Schema probe failed: ${result.error.message}`));
    }
    // 'ok', 'not_needed', 'race_resolved' → silent (the common-case outcomes).
  } catch (err) {
    // Last-resort defense in case the helper itself throws unexpectedly.
    schemaUnclear = true;
    if (!(await import('../core/engine-capability-errors.ts')).isCapabilityMissing(err)) writeCliNotice(migrationsNotice(`Schema probe failed (unexpected): ${(err as Error).message}`));
  }

  // #13352: with another application's tables in the way there is no brain here, and the command would write into them.
  if (schemaUnclear) await (await import('../core/taken-table-names.ts')).refuseForeignTables(engine);

  const pendingUpgrade = await pendingUpgradeMigrationsNotice(engine, dispatchedCommand, VERSION);
  if (pendingUpgrade) writeCliNotice(pendingUpgrade);

  // #5628: drop this host's markers of a retired managed epoch before any filesystem guard check. A one-shot read runs no guard check.
  if (!opts.oneShotRead) try { await (await import('../core/persistence/deactivation.ts')).cleanupRetiredManagedMarkers(engine); } catch { /* status reports pending markers */ }

  await (await import('./db-plane-config.ts')).mergeDbPlaneConfig(engine, config, MERGED_CONFIG_BY_ENGINE, { allowInvalidModels: dispatchedCommand === 'config' || dispatchedCommand === 'models' || dispatchedCommand === 'doctor' });

  // The owner's send rules in force now keep applying until the owner releases them (policy/saved-rules.ts).
  if (!opts.oneShotRead) try { await (await import('../core/policy/saved-rules.ts')).holdSavedRules(engine); } catch (err) {
    // A command that could change what a rule applies to stops here; serve checks again before each write, and policy and doctor are how the owner repairs it.
    const message = `The saved send rules could not be copied while enforcement is on: ${(err as Error).message}.`;
    if (!['serve', 'policy', 'doctor'].includes(dispatchedCommand)) throw opError('unavailable', message, 'Nothing ran. Try again; if it keeps failing, run gbrain doctor --json.');
    process.stderr.write(`[policy] ${message}\n`);
  }
  // Before this process's first paid call: limits the user set in GBrain are copied to the program `spend.hook` runs, once per brain and machine.
  try {
    const moved = await (await import('../core/spend-hook/move-caps.ts')).moveUserCaps(engine, MERGED_CONFIG_BY_ENGINE.get(engine) ?? config, opts.oneShotRead);
    if (moved) writeCliNotice({ code: 'spend_limits_moved', kind: 'safety', why: 'The spending limits set in GBrain, and the program that takes them over.', user_message: moved });
    const ends = (await import('../core/spend-hook/removal.ts')).flagEndsNotice(process.argv.slice(2));
    if (ends) writeCliNotice({ code: 'spend_limits_end', kind: 'safety', why: 'A dollar limit typed for this command, and when GBrain stops keeping it.', user_message: ends });
  } catch { /* the settings couldn't be read: GBrain's own limits still hold, and the next command tries again */ }

  // The one-time behavior-change disclosure on the CLI channel (stderr). `serve`
  // delivers it per MCP channel; `doctor` reads it without marking it shown.
  if (dispatchedCommand !== 'serve' && dispatchedCommand !== 'doctor') {
    try {
      const { emitCliStartupNotices } = await import('./retired-feature-warnings-delivery.ts');
      await emitCliStartupNotices(engine, MERGED_CONFIG_BY_ENGINE.get(engine) ?? config, writeCliNotice);
    } catch { /* a disclosure never breaks a command */ }
  }
}

/** CLI-only usage examples appended to `gbrain <command> --help`. */
const OP_HELP_EXAMPLES: Record<string, string[]> = {
  get_links: [
    'gbrain links people/alice-example                    # resolved source (every federated source when unpinned)',
    'gbrain links people/alice-example --source business  # one source',
    'gbrain links people/alice-example --all-sources      # every source',
    'gbrain links people/alice-example --limit 100        # 500 rows per call by default; --cursor <next_cursor> continues, --all reads every row',
  ],
  get_backlinks: [
    'gbrain backlinks companies/acme-example',
    'gbrain backlinks companies/acme-example --source-id business',
    'gbrain backlinks companies/acme-example --all-sources --json',
  ],
  search: ['gbrain search "acme-example pricing" --types company,deal --where stage=seed  # --where key=value, repeat for AND; key=a,b matches any', 'gbrain search "acme-example pricing" --json --timings  # {results, timings_ms, cost}'],
  query: ['gbrain query "what changed at acme-example" --types meeting --since 2026-01-01 --until 2026-03-31', 'gbrain query "open deals" --where stage=seed,series-a --json --timings'],
  list_pages: ['gbrain list --type deal --slug-prefix deals/ --where stage=seed --updated-after 2026-01-01 --sort updated_asc'],
  // #6255: the receipt command's routing flags and states.
  get_write_request: ['gbrain write-request --brain host [--json] -- <request_id>  # queued/running: pending, read again after retry_after_ms; committed/conflict/failed/cancelled: final'],
  edit_page: ['gbrain edit people/alice-example --expected-revision <rev> --edits-file ./edits.json --json  # or --edits / --section / --section-file / -',
    'gbrain edit projects/example --section \'{"heading":"Status","mode":"append","content":"- Tests are green"}\'  # adds text; no revision needed'],
  capabilities: ['gbrain capabilities --ops query,edit_page,open_loops --json'],
  traverse_graph: [
    'gbrain graph people/alice-example --depth 2',
    'gbrain graph people/alice-example --source business --direction both',
    'gbrain graph people/alice-example --all-sources   # same slug in two sources stays two nodes (source_id)',
  ],
};

export function printOpHelp(op: OperationMeta, invokedName?: string) {
  const positional = (op.cliHints?.positional || []).map(p => `<${p}>`).join(' ');
  // v114 (#1941): when invoked via an alias (e.g. `gbrain link-add --help`),
  // show the alias the user typed, not the primary op name.
  const name = invokedName || op.cliHints?.name || op.name;
  const stdinKey = op.cliHints?.stdin;
  const stdinFlag = stdinKey ? `--${stdinKey.replace(/_/g, '-')}` : '';
  console.log(`Usage: gbrain ${name} ${positional} [options]`);
  if (stdinKey) console.log(`       gbrain ${name} ${positional} [options] < file   (${stdinFlag} read from stdin)`);
  console.log('\n' + op.description + '\n');
  const entries = Object.entries(op.params);
  if (entries.length > 0) {
    console.log('Options:');
    for (const [key, def] of entries) {
      const isPos = op.cliHints?.positional?.includes(key);
      const req = key === stdinKey
        ? ` (required: ${stdinFlag} needs a value; omit ${stdinFlag}, or put it last, to read stdin)`
        : def.required ? ' (required)' : '';
      const prefix = isPos ? `  <${key}>` : `  --${key.replace(/_/g, '-')}`;
      console.log(`${prefix.padEnd(28)} ${def.description || ''}${req}`);
    }
    if (op.name === 'edit_page') console.log("  --edits-file               Read edits JSON array from file or '-' for stdin.\n  --section-file             Read section JSON object from file or '-' for stdin.");
  }
  const examples = OP_HELP_EXAMPLES[op.name];
  if (examples) console.log(`\nExamples:\n${examples.map((line) => `  ${line}`).join('\n')}`);
}

/**
 * #2084 — the ONE process-exit seam for one-shot commands. Every teardown site
 * routes through finishCliTeardown (which returns); the exit itself happens
 * here, after main() settles, so the CLI never waits on Bun's event loop to
 * drain (stuck PgBouncer sockets kept it alive — endPoolBounded races PAST a
 * stuck pool.end() by design). flushThenExit fences stdout/stderr and waits
 * for queued pipe output before exit (#1959).
 * Daemons (`serve`) are excluded by shouldForceExitAfterMain and keep the
 * pre-#2084 behavior: main() resolves and the server's own work keeps the
 * process alive. A fatal error still exits 1 for every command, daemons
 * included (matches the prior unconditional process.exit(1) on rejection).
 * src/cli.ts runs the process-level setup (Bun floor, signal handlers, stdout
 * delivery) before calling this.
 */
export function runCli(): void {
  main().then(
    () => {
      if (!shouldForceExitAfterMain()) return;
      recordCliExitOnce(currentExitCode());
      flushThenExit(currentExitCode());
    },
    exitOnFatalCliError,
  );
}

/**
 * D1: the fatal seam renders through renderCliError (one --json envelope on
 * stdout; human `Error [code]` / `Fix:` on stderr), keeping the pglite_busy
 * keys and the GBRAIN_DB_ACCESS marker. A renderer fault must never lose the
 * error, so the raw message is the fallback.
 */
export function exitOnFatalCliError(e: any): void {
  let exitCode = 1;
  try {
    exitCode = writeFatalCliError(e, { dbUrl: tryLoadConfig()?.database_url ?? null, brainId: dbMarkerBrainId() });
  } catch {
    console.error(e?.message || e);
  }
  recordCliExitOnce(exitCode, e);
  flushThenExit(exitCode);
}
