/**
 * compile-context.ts — `gbrain compile-context` (cathedral-5, plan D3'/D4').
 *
 * Compiles a deterministic, sensitivity-scanned, token-budgeted context
 * file from the brain via src/core/context/compile-view.ts. Byte-stable:
 * an unchanged brain compiles to identical bytes (the header digest is the
 * freshness signal); check mode recompiles in memory and byte-compares.
 *
 * Targets (bootstrap spellings):
 *   claude-code  writes .claude/gbrain-context.md and prints the one-line
 *                CLAUDE.md import instruction (closed-harness: one line of
 *                user setup, no harness cooperation needed).
 *   codex        splices into AGENTS.md between the managed begin/end
 *                markers. Duplicate/orphan/out-of-order markers THROW
 *                (modeled on bootstrap/codex-toml.ts findBlock — hand-edits
 *                we must not guess through). Also serves opencode
 *                (AGENTS.md loads natively there).
 *   openclaw     writes <workspace>/.gbrain/compiled-context.md.
 *
 * Failure posture: read/config errors exit non-zero with NO partial
 * writes (atomicWriteTextFile is the only writer, and it only runs after
 * a full successful compile). Scan drops never abort — they are reported
 * on stderr (slug + family + fingerprint; never the matched text) and in
 * the json envelope.
 *
 * Exit codes: 0 ok / in-check identical; 1 check found a difference;
 * 2 error (usage, config, read failure, damaged markers).
 */

import { existsSync, readFileSync } from 'fs';
import { join, relative, resolve } from 'path';
import type { BrainEngine } from '../core/engine.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { unreadableFileRefusal } from '../core/managed-block.ts';
import { readBrainRef } from '../core/brain-ref.ts';
import { COMPILED_CONTEXT_HEADER, compileView, type CompileViewMeta } from '../core/context/compile-view.ts';
import { formatSensitivityDrop, loadSensitivityConfig, type SensitivityScanConfig } from '../core/context/sensitivity-scan.ts';
import { resolveSourceId, ALL_SOURCES } from '../core/source-resolver.ts';
import { homedir } from 'os';
import { listCorePages, loadCoreBlock } from '../core/core-memory.ts';
import {
  COMPILED_BLOCK_BEGIN,
  COMPILED_BLOCK_END,
  ensureGitExcluded,
  extractManagedBlock,
  formatShellCommand,
  gitRoot,
  isGitTracked,
  readCompiledViewsState,
  updateCompiledCoreRecord,
  type CompiledViewRecord,
  type CompiledViewRenderedRef,
} from '../core/context/compiled-core.ts';
import {
  blockContentSha256,
  confirmDiskLeakLocally,
  dedupeWithdrawalRefs,
  readCompiledRefLiveState,
  readCompiledWithdrawalDigest,
  readWorldLedgerForConfirmation,
} from '../core/context/compiled-withdrawal-digest.ts';
import { ruleSlugOf } from '../core/rules/record.ts';

// ── Constants ───────────────────────────────────────────────────────────────

export const COMPILE_TARGETS = ['claude-code', 'codex', 'openclaw', 'codex-global', 'hermes'] as const;
export type CompileTarget = (typeof COMPILE_TARGETS)[number];

/** Managed-block markers for the codex (AGENTS.md) target. Exact-line match. */
export { COMPILED_BLOCK_BEGIN, COMPILED_BLOCK_END };

/** Default whole-file token budget when the budget flag is omitted. */
export const DEFAULT_COMPILE_BUDGET = 4000;

const EXIT_OK = 0;
const EXIT_DIFF = 1;
const EXIT_ERROR = 2;

// ── Flag parsing ────────────────────────────────────────────────────────────

interface CompileFlags {
  target: CompileTarget;
  budget: number;
  out?: string;
  stdout: boolean;
  source?: string;
  include?: string[];
  check: boolean;
  json: boolean;
  includeCore: boolean;
  removeCore: boolean;
  /** C2: append the owner's confirmed standing rules after core (never into a git-tracked file). */
  includeRules: boolean;
}

class UsageError extends Error {}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i >= 0) {
    const v = args[i + 1];
    if (v === undefined || v.startsWith('--')) {
      throw new UsageError(`${flag} requires a value`);
    }
    return v;
  }
  const prefix = `${flag}=`;
  const kv = args.find((a) => a.startsWith(prefix));
  return kv ? kv.slice(prefix.length) : undefined;
}

function parseCompileFlags(args: string[]): CompileFlags {
  const target = flagValue(args, '--target');
  if (!target) {
    throw new UsageError(`--target is required (${COMPILE_TARGETS.join(' | ')})`);
  }
  if (!(COMPILE_TARGETS as readonly string[]).includes(target)) {
    throw new UsageError(
      `unknown target "${target}" — expected one of: ${COMPILE_TARGETS.join(' | ')}`,
    );
  }
  const budgetRaw = flagValue(args, '--budget');
  let budget = DEFAULT_COMPILE_BUDGET;
  if (budgetRaw !== undefined) {
    budget = Number(budgetRaw);
    if (!Number.isFinite(budget) || !Number.isInteger(budget) || budget <= 0) {
      throw new UsageError(`--budget must be a positive integer (got "${budgetRaw}")`);
    }
  }
  const include = flagValue(args, '--include')
    ?.split(',')
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return {
    target: target as CompileTarget,
    budget,
    out: flagValue(args, '--out'),
    stdout: args.includes('--stdout'),
    source: flagValue(args, '--source'),
    ...(include && include.length > 0 ? { include } : {}),
    check: args.includes('--check'),
    json: args.includes('--json'),
    // codex-global exists to carry core, so it includes core unless told to remove it.
    includeCore: !args.includes('--remove-core') && (args.includes('--include-core') || target === 'codex-global'),
    removeCore: args.includes('--remove-core'),
    includeRules: args.includes('--include-rules'),
  };
}

/** Targets whose output is a managed block inside a file the user also edits. */
const SPLICE_TARGETS: ReadonlySet<CompileTarget> = new Set(['codex', 'codex-global']);

// ── Codex AGENTS.md splice ──────────────────────────────────────────────────

/** The one in-order marker pair in `lines`, null when there is none; damaged markers throw (findBlock discipline). */
function findCompiledBlock(lines: string[]): { begin: number; end: number } | null {
  const begins: number[] = [];
  const ends: number[] = [];
  lines.forEach((line, i) => {
    const clean = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (clean === COMPILED_BLOCK_BEGIN) begins.push(i);
    if (clean === COMPILED_BLOCK_END) ends.push(i);
  });
  if (begins.length === 0 && ends.length === 0) return null;
  if (begins.length !== 1 || ends.length !== 1 || begins[0] > ends[0]) {
    throw new Error(
      `the gbrain compiled-context markers in this file are damaged ` +
        `(${begins.length} begin / ${ends.length} end` +
        `${begins.length === 1 && ends.length === 1 ? ', out of order' : ''}) — ` +
        `the managed block was hand-edited. Fix the markers (or delete the whole block) and re-run.`,
    );
  }
  return { begin: begins[0], end: ends[0] };
}

/**
 * Splice the compiled text into the managed block. No markers → append a
 * fresh block at EOF. Exactly one in-order pair → replace the interior.
 * Anything else (duplicates, an orphan, out of order) → THROW: those are
 * hand-edits we must not guess through (findBlock discipline).
 */
export function spliceCompiledBlock(existing: string, compiled: string): string {
  const lines = existing.length > 0 ? existing.split('\n') : [];
  const block = findCompiledBlock(lines);
  // Neutralize marker-equal lines INSIDE the compiled body (adversarial
  // review): a page excerpt that is exactly a marker string would land as a
  // real marker line — the first splice succeeds, and every run after that
  // sees damaged markers (self-wedge until hand-edit). A leading space keeps
  // the text visible but fails the exact-line match. Deterministic, so the
  // check recompile compares like-for-like.
  const neutralized = compiled
    .split('\n')
    .map((l) => {
      const clean = l.endsWith('\r') ? l.slice(0, -1) : l;
      return clean === COMPILED_BLOCK_BEGIN || clean === COMPILED_BLOCK_END ? ` ${l}` : l;
    })
    .join('\n');
  const body = neutralized.endsWith('\n') ? neutralized.slice(0, -1) : neutralized;
  if (!block) {
    const head =
      existing.length === 0 ? '' : existing.endsWith('\n') ? existing : `${existing}\n`;
    return `${head}${COMPILED_BLOCK_BEGIN}\n${body}\n${COMPILED_BLOCK_END}\n`;
  }
  const out = [...lines.slice(0, block.begin + 1), ...body.split('\n'), ...lines.slice(block.end)];
  const joined = out.join('\n');
  return joined.endsWith('\n') ? joined : `${joined}\n`;
}

// ── Paths ───────────────────────────────────────────────────────────────────

// Semgrep path-join suppressions below: `cwd` is process.cwd() on a LOCAL,
// operator-invoked CLI command (CLI_ONLY, refused on thin clients) and every
// joined segment is a literal — there is no untrusted input in these paths.
export function defaultOutPath(target: CompileTarget, cwd: string): string {
  switch (target) {
    case 'claude-code':
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      return join(cwd, '.claude', 'gbrain-context.md');
    case 'codex':
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      return join(cwd, 'AGENTS.md');
    case 'openclaw':
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      return join(cwd, '.gbrain', 'compiled-context.md');
    case 'codex-global':
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      return join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'AGENTS.md');
    case 'hermes':
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
      return join(gitRoot(cwd) ?? cwd, '.hermes.md');
  }
}

/** Removes the managed block from a splice target, leaving the user's own text; damaged markers throw. */
export function removeCompiledBlock(existing: string): string {
  const lines = existing.split('\n');
  const block = findCompiledBlock(lines);
  return block ? [...lines.slice(0, block.begin), ...lines.slice(block.end + 1)].join('\n') : existing;
}

// ── Help ────────────────────────────────────────────────────────────────────

function printCompileContextHelp(): void {
  process.stdout.write(`Usage: gbrain compile-context --target <t> [flags]

Compile a deterministic, sensitivity-scanned, token-budgeted context file
from the brain. Unchanged brain => identical bytes; the header digest is
the freshness signal.

Flags:
  --target <t>       Required: claude-code | codex | openclaw.
  --budget <n>       Whole-file token budget (default ${DEFAULT_COMPILE_BUDGET}).
  --out <path>       Override the target's default output path.
  --stdout           Print the compiled text to stdout; write no files.
  --source <id>      Compile from this source (default: resolved source).
  --include <p,...>  Extra slug prefixes selected alongside the defaults.
  --check            Recompile in memory and byte-compare against the
                     existing output. Exit 0 same, 1 different, 2 error.
  --include-core     Render always-loaded core memory first, in full. Refused
                     when the output file is tracked by git.
  --remove-core      Recompile without core (codex-global: remove the block).
  --include-rules    Add your confirmed standing rules after core (gbrain rules).
                     Refused when the output file is tracked by git.
  --json             Machine-readable result envelope on stdout.
  --help             Show this help.

Targets:
  claude-code   .claude/gbrain-context.md + a one-line CLAUDE.md import.
  codex         AGENTS.md managed block (also loads natively in opencode).
  openclaw      .gbrain/compiled-context.md in the workspace.
  codex-global  $CODEX_HOME/AGENTS.md managed block: the default source's
                core memory, loaded in every Codex session.
  hermes        .hermes.md at the git root, kept out of git via
                .git/info/exclude.
`);
}

// ── Main ────────────────────────────────────────────────────────────────────

interface CompileEnvelope extends CompileViewMeta {
  target: CompileTarget;
  source_id: string;
  out: string | null;
  generated_at: string;
  check?: 'match' | 'diff';
  stale_reason?: 'withdrawal' | 'content';
}

export interface CompileSnapshotOptions {
  target: CompileTarget;
  sourceId: string;
  budget: number;
  includePrefixes?: string[];
  scanConfig: SensitivityScanConfig;
  includeCore: boolean;
  includeRules: boolean;
  outFlag?: string;
  cwd?: string;
}

export interface CompileSnapshotResult {
  text: string;
  meta: CompileViewMeta;
  brainRef: string | null;
  sourceIncarnation: string | null;
  core?: { text: string; revision: string; command: string };
  renderedRefs: CompiledViewRenderedRef[];
  withdrawalFp: string;
}

/**
 * Build cwd-independent typed refresh_argv preserving every output-shaping
 * compile flag plus the resolved source and absolute destination path so
 * running the refresh command from any directory updates the exact tracked file.
 */
export function buildCompileRefreshArgv(flags: CompileFlags, sourceId: string, absOutPath: string): string[] {
  const argv = ['gbrain', 'compile-context', '--target', flags.target];
  if (flags.includeCore && flags.target !== 'codex-global') argv.push('--include-core');
  if (flags.includeRules) argv.push('--include-rules');
  if (flags.target !== 'codex-global') argv.push('--source', sourceId);
  if (flags.budget !== DEFAULT_COMPILE_BUDGET) argv.push('--budget', String(flags.budget));
  if (flags.include?.length) argv.push('--include', flags.include.join(','));
  if (flags.target !== 'codex-global' || flags.out) argv.push('--out', absOutPath);
  return argv;
}

/** Reconstruct snapshot compilation options from a stored registry record's typed refresh_argv. */
export function compileOptionsFromRecord(
  rec: Pick<CompiledViewRecord, 'target' | 'source_id' | 'revision' | 'refresh_argv' | 'cwd'>,
  scanConfig: SensitivityScanConfig,
): CompileSnapshotOptions | null {
  const fallbackTarget = (COMPILE_TARGETS as readonly string[]).includes(rec.target)
    ? (rec.target as CompileTarget)
    : null;
  if (!fallbackTarget) return null;
  if (Array.isArray(rec.refresh_argv) && rec.refresh_argv.length > 0) {
    const start = rec.refresh_argv[0] === 'gbrain' && rec.refresh_argv[1] === 'compile-context' ? 2 : 0;
    try {
      const parsed = parseCompileFlags(rec.refresh_argv.slice(start));
      return {
        target: parsed.target,
        sourceId: parsed.target === 'codex-global' ? 'default' : (parsed.source ?? rec.source_id),
        budget: parsed.budget,
        ...(parsed.include ? { includePrefixes: parsed.include } : {}),
        scanConfig,
        includeCore: parsed.includeCore,
        includeRules: parsed.includeRules,
        ...(parsed.out ? { outFlag: parsed.out } : {}),
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
      };
    } catch { /* fall through to record fields */ }
  }
  return {
    target: fallbackTarget,
    sourceId: fallbackTarget === 'codex-global' ? 'default' : rec.source_id,
    budget: DEFAULT_COMPILE_BUDGET,
    scanConfig,
    includeCore: rec.revision !== null || fallbackTarget === 'codex-global',
    includeRules: false,
    ...(rec.cwd ? { cwd: rec.cwd } : {}),
  };
}

/**
 * Perform all DB reads for one compiled summary inside an already-started
 * read-only repeatable-read snapshot transaction (`beginSnapshotRead`).
 * Shared by `runCompileContext` and `doctor` Stage-2 verification so live
 * recompiles match byte for byte with zero multi-read TOCTOU drift.
 */
export function compileContextInSnapshot(
  tx: BrainEngine,
  opts: CompileSnapshotOptions,
): Promise<CompileSnapshotResult> {
  return withEngineScope(tx, () => compileScopedSnapshot(tx, opts));
}

async function compileScopedSnapshot(tx: BrainEngine, opts: CompileSnapshotOptions): Promise<CompileSnapshotResult> {
  const [brainRef, sourceRow, corePages] = await Promise.all([
    readBrainRef(tx),
    tx.readSourceIncarnation(opts.sourceId),
    listCorePages(tx, { sourceIds: [opts.sourceId] }),
  ]);
  const excludeSlugs = new Set(corePages.map(p => p.slug));
  let core: { text: string; revision: string; command: string } | undefined;
  let coreRenderedRefs: CompiledViewRenderedRef[] = [];
  if (opts.includeCore) {
    const block = await loadCoreBlock(tx, { sessionSourceId: opts.sourceId, excludePrivate: true, notices: [] });
    // Canonicalize --out in the header comment: omit it whenever outFlag resolves to
    // the target's default path so initial default compiles and refresh_argv replays
    // emit byte-identical headers (and --check exits 0 against an unchanged brain).
    const headerCwd = opts.cwd ?? process.cwd();
    // CLI_ONLY local operator-invoked command (refused on thin clients); outFlag is the operator's own destination path.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const resolvedOut = opts.outFlag != null ? resolve(headerCwd, opts.outFlag) : null;
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const isDefaultOut = resolvedOut != null && resolvedOut === resolve(defaultOutPath(opts.target, headerCwd));
    const headerOutFlag = resolvedOut && !isDefaultOut ? resolvedOut : undefined;
    const command = `gbrain compile-context --target ${opts.target}${opts.target === 'codex-global' ? '' : ' --include-core'}${headerOutFlag ? ` --out ${formatShellCommand([headerOutFlag])}` : ''}`;
    core = { text: block.text, revision: block.revision, command };
    coreRenderedRefs = block.pages.map(p => ({ source_id: p.source_id, slug: p.slug, revision: p.revision ?? null }));
  }
  const rulesSection = opts.includeRules
    ? await (await import('../core/rules/section.ts')).rulesSectionFor(tx, { remote: false, sourceId: opts.sourceId })
    : null;
  const ruleRenderedRefs: CompiledViewRenderedRef[] = (rulesSection?.rules ?? []).flatMap(r => {
    const slug = ruleSlugOf(r.id);
    return slug ? [{ source_id: opts.sourceId, slug, revision: r.revision || null }] : [];
  });
  const compiled = await compileView({
    engine: tx,
    sourceId: opts.sourceId,
    target: opts.target,
    budget: opts.budget,
    ...(opts.includePrefixes ? { includePrefixes: opts.includePrefixes } : {}),
    scanConfig: opts.scanConfig,
    excludeSlugs,
    ...(core ? { core } : {}),
    ...(opts.target === 'codex-global' ? { coreOnly: true } : {}),
    ...(rulesSection?.text ? { rules: rulesSection.text } : {}),
  });
  const renderedRefs = dedupeWithdrawalRefs([...coreRenderedRefs, ...ruleRenderedRefs, ...compiled.meta.rendered_refs]);
  const withdrawalFp = await readCompiledWithdrawalDigest(tx, renderedRefs);
  return {
    text: compiled.text,
    meta: compiled.meta,
    brainRef,
    sourceIncarnation: sourceRow?.incarnation ?? null,
    ...(core ? { core } : {}),
    renderedRefs,
    withdrawalFp,
  };
}

/**
 * Signature matches the SELF_HELP_WITHOUT_ENGINE convention in cli.ts:
 * `(engine, args)` with `engine: BrainEngine | null` — the help guard runs
 * FIRST, before the engine is touched, so help answers with no brain.
 */
export async function runCompileContext(
  engine: BrainEngine | null,
  args: string[],
  opts: { cwd?: string } = {},
): Promise<number> {
  if (args.includes('--help') || args.includes('-h')) {
    printCompileContextHelp();
    return EXIT_OK;
  }
  if (!engine) {
    // Defensive: the dispatcher connects before calling with real work.
    process.stderr.write('compile-context: no brain configured (run `gbrain init` first).\n');
    return EXIT_ERROR;
  }

  let flags: CompileFlags;
  try {
    flags = parseCompileFlags(args);
  } catch (err) {
    process.stderr.write(`compile-context: ${(err as Error).message}\n`);
    process.stderr.write('Run `gbrain compile-context --help` for usage.\n');
    return EXIT_ERROR;
  }

  const cwd = opts.cwd ?? process.cwd();

  try {
    // Source resolution runs even when the source flag is omitted (6-tier
    // resolution: flag > env > dotfile > ... > 'default'). The user-global
    // codex file holds the default source's core only.
    const sourceId = flags.target === 'codex-global' ? 'default' : await resolveSourceId(engine, flags.source ?? null, cwd);
    if (sourceId === ALL_SOURCES) {
      process.stderr.write(
        'compile-context: compiles exactly ONE source — pass a concrete source id.\n',
      );
      return EXIT_ERROR;
    }

    // Config loads BEFORE any compile work: a loader failure (malformed
    // operator regex, unreadable allowlist) aborts here, before anything
    // could be written.
    const scanConfig = loadSensitivityConfig({ workspaceRoot: cwd });

    if (flags.out !== undefined && flags.out.trim() === '') {
      process.stderr.write('compile-context: --out requires a non-empty file path.\n');
      return EXIT_ERROR;
    }
    // CLI_ONLY local operator-invoked command (refused on thin clients); flags.out is the operator's own destination path.
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const outPath = flags.out !== undefined ? resolve(cwd, flags.out) : defaultOutPath(flags.target, cwd);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal
    const absOutPath = resolve(cwd, outPath);
    // Core reaches every session that loads this file, so it never goes into a shared (git-tracked) file.
    // --check is strictly read-only and never edits .git/info/exclude.
    if ((flags.includeCore || flags.includeRules) && !flags.stdout) {
      if (flags.target === 'hermes' && !flags.check && !isGitTracked(outPath)) ensureGitExcluded(outPath);
      if (isGitTracked(outPath)) {
        process.stderr.write(`compile-context: ${outPath} is tracked by git, so always-loaded core memory and standing rules will not be written into it (they would be committed and shared). `
          + 'Use a local target (--target claude-code, hermes or codex-global) or --out <untracked path>, or drop --include-core and --include-rules.\n');
        return EXIT_ERROR;
      }
    }

    const priorRecord = !flags.stdout
      ? (() => {
        const state = readCompiledViewsState();
        return state.ok ? (state.files.find(r => r.path === absOutPath) ?? null) : null;
      })()
      : null;

    const existingForCheck = flags.check && !flags.stdout && existsSync(outPath) ? readFileSync(outPath, 'utf-8') : null;

    // Single read-only repeatable-read snapshot closes multi-read TOCTOU races;
    // transaction commits before any filesystem, git, or registry I/O.
    const { snapshot, priorWithdrawalDrifted } = await engine.transaction(async (tx) => {
      await tx.beginSnapshotRead({ readOnly: true });
      const snap = await compileContextInSnapshot(tx, {
        target: flags.target,
        sourceId,
        budget: flags.budget,
        ...(flags.include ? { includePrefixes: flags.include } : {}),
        scanConfig,
        includeCore: flags.includeCore,
        includeRules: flags.includeRules,
        ...(flags.out ? { outFlag: flags.out } : {}),
        cwd,
      });
      let drifted: boolean | null = null;
      if (
        flags.check &&
        priorRecord &&
        priorRecord.withdrawal_fp &&
        (priorRecord.brain_ref == null || priorRecord.brain_ref === snap.brainRef)
      ) {
        const refs = priorRecord.rendered_refs ?? snap.renderedRefs;
        const livePriorFp = await readCompiledWithdrawalDigest(tx, refs);
        // Compare against the SAME prior manifest (never across different manifests when budget changes),
        // and also run 100%-local leak confirmation on removed lines for carried-entity withdrawals.
        let isWithdrawal = livePriorFp !== priorRecord.withdrawal_fp;
        if (!isWithdrawal && existingForCheck !== null && refs.length > 0) {
          const diskBlock = SPLICE_TARGETS.has(flags.target)
            ? (() => { const m = extractManagedBlock(existingForCheck); return m.ok ? m.block : null; })()
            : existingForCheck;
          if (diskBlock !== null && diskBlock !== snap.text) {
            const liveState = await readCompiledRefLiveState(tx, refs);
            if (liveState.sourcesWithWorldLedger.size > 0) {
              const ledger = await readWorldLedgerForConfirmation(tx, refs, true);
              isWithdrawal = confirmDiskLeakLocally(diskBlock, snap.text, ledger.confirmedHashes, ledger.scopedClaims) !== null;
            }
          }
        }
        drifted = isWithdrawal;
      }
      return { snapshot: snap, priorWithdrawalDrifted: drifted };
    });

    const { text, meta } = snapshot;

    // Cross-brain overwrite guard: refuse overwriting a tracked summary file owned by
    // another brain regardless of cwd (protects both cross-workspace refreshes AND
    // same-cwd `--brain` / `GBRAIN_DATABASE_URL` switches).
    if (
      !flags.check &&
      !flags.stdout &&
      existsSync(absOutPath) &&
      priorRecord &&
      priorRecord.brain_ref != null &&
      snapshot.brainRef != null &&
      priorRecord.brain_ref !== snapshot.brainRef
    ) {
      const wsHint = priorRecord.cwd ? ` (workspace: ${priorRecord.cwd})` : '';
      process.stderr.write(
        `compile-context: refusing to overwrite ${absOutPath} because it is tracked for a different brain${wsHint}. ` +
          `Connect to the original brain or pass a different --out path.\n`,
      );
      return EXIT_ERROR;
    }

    // Drops are always reported: slug + family + fingerprint, never the text.
    for (const d of meta.scan_drops) {
      process.stderr.write(`compile-context: ${formatSensitivityDrop(d, cwd)}\n`);
    }

    const envelope = (extra: Partial<CompileEnvelope>): CompileEnvelope => ({
      target: flags.target,
      source_id: sourceId,
      out: flags.stdout ? null : outPath,
      generated_at: new Date().toISOString(),
      ...meta,
      ...extra,
    });

    if (flags.check) {
      let same: boolean;
      if (SPLICE_TARGETS.has(flags.target)) {
        // "Would a write change the file?" — includes missing/absent block.
        same = existingForCheck !== null && spliceCompiledBlock(existingForCheck, text) === existingForCheck;
      } else {
        same = existingForCheck === text;
      }
      const verdict: 'match' | 'diff' = same ? 'match' : 'diff';
      const staleReason: 'withdrawal' | 'content' | undefined = !same && priorWithdrawalDrifted !== null
        ? (priorWithdrawalDrifted ? 'withdrawal' : 'content')
        : undefined;
      if (flags.json) {
        process.stdout.write(`${JSON.stringify(envelope({ check: verdict, out: outPath, ...(staleReason ? { stale_reason: staleReason } : {}) }))}\n`);
      } else {
        process.stdout.write(
          same
            ? `compile-context: up to date (${outPath})\n`
            : `compile-context: STALE — a recompile would change ${outPath}\n`,
        );
      }
      return same ? EXIT_OK : EXIT_DIFF;
    }

    if (flags.stdout) {
      if (flags.json) {
        process.stdout.write(`${JSON.stringify({ ...envelope({}), text })}\n`);
      } else {
        process.stdout.write(text);
      }
      return EXIT_OK;
    }

    // Read current target file RIGHT before splicing/removing (after DB snapshot completes)
    // so concurrent hand-edits saved to AGENTS.md while compiling are never clobbered.
    const unreadable = unreadableFileRefusal(outPath);
    if (unreadable) throw unreadable;
    const existingForWrite = existsSync(outPath) ? readFileSync(outPath, 'utf-8') : null;
    if (flags.target === 'codex-global' && flags.removeCore) {
      if (existingForWrite !== null) atomicWriteTextFile(outPath, removeCompiledBlock(existingForWrite), { freshMode: 0o644 });
      updateCompiledCoreRecord(outPath, null);
      process.stdout.write(flags.json ? `${JSON.stringify(envelope({}))}\n` : `compile-context: removed core memory from ${outPath}\n`);
      return EXIT_OK;
    }
    // The other targets own their whole file, so one that does not start with gbrain's header is somebody's own.
    if (!SPLICE_TARGETS.has(flags.target) && existingForWrite?.trim() && !existingForWrite.trimStart().startsWith(COMPILED_CONTEXT_HEADER)) {
      throw new Error(`${outPath} was not written by gbrain compile-context, so it was left unchanged: --target ${flags.target} replaces the whole file. ` +
        `Pass another path with --out, or use --target codex, which only keeps its own block in the file.`);
    }
    const fileText =
      SPLICE_TARGETS.has(flags.target) ? spliceCompiledBlock(existingForWrite ?? '', text) : text;
    atomicWriteTextFile(outPath, fileText, { freshMode: 0o644 });
    const emittedBlock = SPLICE_TARGETS.has(flags.target)
      ? (() => {
        const managed = extractManagedBlock(fileText);
        return managed.ok ? managed.block : text;
      })()
      : fileText;
    const refreshArgv = buildCompileRefreshArgv(flags, sourceId, absOutPath);
    const tracked = updateCompiledCoreRecord(outPath, {
      target: flags.target,
      brain_ref: snapshot.brainRef,
      source_id: sourceId,
      source_incarnation: snapshot.sourceIncarnation,
      revision: snapshot.core ? snapshot.core.revision : null,
      withdrawal_fp: snapshot.withdrawalFp,
      block_sha256: blockContentSha256(emittedBlock),
      rendered_refs: snapshot.renderedRefs,
      refresh_argv: refreshArgv,
      cwd,
      command: formatShellCommand(refreshArgv),
    });
    if (!tracked.ok) {
      process.stderr.write(`compile-context: warning: wrote ${outPath} but could not update tracking ledger (${tracked.reason}: ${tracked.error})\n`);
    } else if (tracked.quarantined) {
      process.stderr.write(`compile-context: notice: quarantined corrupt tracking ledger to ${tracked.quarantined} and started a fresh ledger\n`);
    }

    if (flags.json) {
      process.stdout.write(`${JSON.stringify(envelope({}))}\n`);
    } else {
      process.stdout.write(
        `compile-context: wrote ${meta.entries_used} entr${meta.entries_used === 1 ? 'y' : 'ies'} ` +
          `(${meta.total_output_tokens} tokens, budget ${meta.requested_budget}) → ${outPath}\n`,
      );
      if (flags.target === 'claude-code') {
        const rel = relative(cwd, outPath);
        process.stdout.write(`Add this line to CLAUDE.md to load it: @${rel}\n`);
      }
    }
    return EXIT_OK;
  } catch (err) {
    process.stderr.write(`compile-context: ${(err as Error).message}\n`);
    return EXIT_ERROR;
  }
}
