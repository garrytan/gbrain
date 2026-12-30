/**
 * compiled_context_withdrawal_stale (P0 privacy) &
 * compiled_context_withdrawal_hygiene (hygiene):
 *
 * Verifies that tracked compiled summary files (`~/.gbrain/compiled-core.json`)
 * do not carry facts that were later forgotten or purged.
 *
 * Two-stage design:
 *   - 0 DB queries when the registry is empty or corrupt.
 *   - Stage 1: compare each matching record's stored `withdrawal_fp`,
 *     `block_sha256` (catches restored older files e.g. from Git), and
 *     rendered page `knowledge_revision` against the current brain (skips
 *     records from other brains via `brain_ref`). Clean files stop here.
 *   - Stage 2 (only on Stage-1 drift): recompile inside a single read-only
 *     snapshot transaction and confirm strictly scoped leaks 100% locally
 *     (zero disk text sent to DB; strict `disk > live` live-exclusion guard).
 *       - Confirmed exposure of a withdrawn or purged world claim still on
 *         disk -> P0 `fail` on `compiled_context_withdrawal_stale` (never
 *         echoes the forgotten/purged claim text; per-record error isolation
 *         so a later failure never discards earlier P0 confirmations).
 *       - Unconfirmed drift, pre-upgrade legacy records, corrupt registry,
 *         symlink/oversized/damaged files, per-record errors, or unsupported
 *         engine -> `warn` on `compiled_context_withdrawal_hygiene` (never P0).
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, entryChecks, type DoctorContext, type DoctorEntry } from '../context.ts';
import { agentFix } from '../check-fix.ts';
import { readBrainRef } from '../../../core/brain-ref.ts';
import {
  formatRefreshCommandForDisplay,
  readCompiledFileFromDisk,
  readCompiledViewsState,
  type CompiledViewRecord,
} from '../../../core/context/compiled-core.ts';
import {
  blockContentSha256,
  confirmDiskLeakLocally,
  readCompiledRefLiveState,
  readCompiledWithdrawalDigest,
  readWorldLedgerForConfirmation,
  type DiskLeakConfirmationMethod,
} from '../../../core/context/compiled-withdrawal-digest.ts';
import { loadSensitivityConfig } from '../../../core/context/sensitivity-scan.ts';
import { isEngineCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import {
  compileContextInSnapshot,
  compileOptionsFromRecord,
  spliceCompiledBlock,
} from '../../compile-context.ts';

const DOCS = 'docs/guides/checkpoint-compaction.md';
const SPLICE_TARGETS = new Set(['codex', 'codex-global']);
const DISPLAY_CAP = 5;

type ConfirmationMethod = DiskLeakConfirmationMethod;

export interface ConfirmedLeakFinding {
  path: string;
  target: string;
  source_id: string;
  cwd?: string;
  refresh: string;
  refresh_argv: string[];
  confirmation: ConfirmationMethod;
  matches: number;
}

export interface HygieneFinding {
  kind:
    | 'registry_corrupt'
    | 'legacy_record'
    | 'symlink'
    | 'oversized'
    | 'unreadable'
    | 'damaged_markers'
    | 'possible_withdrawal_drift'
    | 'check_error'
    | 'engine_unsupported';
  path?: string;
  target?: string;
  source_id?: string;
  cwd?: string;
  refresh?: string;
  refresh_argv?: string[];
  detail: string;
}

function checkArgvFor(rec: Pick<CompiledViewRecord, 'path' | 'target' | 'source_id' | 'refresh_argv'>): string[] {
  const base = Array.isArray(rec.refresh_argv) && rec.refresh_argv.length >= 2
    ? [...rec.refresh_argv]
    : [
        'gbrain',
        'compile-context',
        '--target',
        rec.target,
        ...(rec.target === 'codex-global' ? [] : ['--source', rec.source_id, '--out', rec.path]),
      ];
  if (!base.includes('--check')) base.push('--check');
  if (!base.includes('--json')) base.push('--json');
  return base;
}

async function inspectRecord(
  engine: BrainEngine,
  rec: CompiledViewRecord,
  diskViewText: string,
  fullDiskText: string,
): Promise<{ confirmed?: ConfirmedLeakFinding; hygiene?: HygieneFinding; unverified?: boolean }> {
  const refs = rec.rendered_refs!;
  const liveFp = await readCompiledWithdrawalDigest(engine, refs);
  const diskBlockSha = blockContentSha256(diskViewText);
  const blockDrifted = rec.block_sha256 != null && rec.block_sha256 !== diskBlockSha;
  const fpDrifted = liveFp !== rec.withdrawal_fp;
  let revDrifted = false;
  if (!fpDrifted && !blockDrifted && refs.length > 0) {
    const liveState = await readCompiledRefLiveState(engine, refs);
    revDrifted = refs.some(ref => {
      if (!liveState.sourcesWithWorldLedger.has(ref.source_id)) return false;
      const liveRev = liveState.revisions.get(`${ref.source_id}\0${ref.slug}`);
      return liveRev === undefined || (ref.revision != null && liveRev !== ref.revision);
    });
  }
  if (!fpDrifted && !blockDrifted && !revDrifted) return {};

  // Stage 2: single repeatable-read snapshot recompile + strictly scoped DB confirmation.
  const scanConfig = loadSensitivityConfig({ workspaceRoot: rec.cwd ?? process.cwd() });
  const opts = compileOptionsFromRecord(rec, scanConfig);
  if (!opts) {
    return {
      unverified: true,
      hygiene: {
        kind: 'possible_withdrawal_drift',
        path: rec.path,
        target: rec.target,
        source_id: rec.source_id,
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        refresh: formatRefreshCommandForDisplay(rec),
        refresh_argv: checkArgvFor(rec),
        detail: `unknown compile target '${rec.target}'; could not verify withdrawal drift`,
      },
    };
  }

  const stage2 = await engine.transaction(async tx => {
    await tx.beginSnapshotRead({ readOnly: true });
    const compiled = await compileContextInSnapshot(tx, opts);
    const same = SPLICE_TARGETS.has(rec.target)
      ? spliceCompiledBlock(fullDiskText, compiled.text) === fullDiskText
      : fullDiskText === compiled.text;
    if (same) return { same: true as const, confirmed: null, hasUnscoped: false };
    const ledger = await readWorldLedgerForConfirmation(
      tx,
      refs,
      revDrifted || blockDrifted,
      blockDrifted && refs.length === 0 ? rec.source_id : undefined,
    );
    const confirmed = confirmDiskLeakLocally(
      diskViewText,
      compiled.text,
      ledger.confirmedHashes,
      ledger.scopedClaims,
    );
    return { same: false as const, confirmed, hasUnscoped: ledger.hasUnscopedSourceTombstone };
  });

  const displayRefresh = formatRefreshCommandForDisplay(rec);

  if (stage2.confirmed) {
    return {
      confirmed: {
        path: rec.path,
        target: rec.target,
        source_id: rec.source_id,
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        refresh: displayRefresh,
        refresh_argv: checkArgvFor(rec),
        confirmation: stage2.confirmed.confirmation,
        matches: stage2.confirmed.matches,
      },
    };
  }

  if (!stage2.same && (fpDrifted || blockDrifted)) {
    return {
      hygiene: {
        kind: 'possible_withdrawal_drift',
        path: rec.path,
        target: rec.target,
        source_id: rec.source_id,
        ...(rec.cwd ? { cwd: rec.cwd } : {}),
        refresh: displayRefresh,
        refresh_argv: checkArgvFor(rec),
        detail: blockDrifted
          ? 'the compiled summary block on disk differs from the last recorded compile and from a fresh compile; refresh to sync it'
          : 'a world withdrawal or purge occurred on rendered pages and the compiled file differs from a fresh compile; refresh to ensure no paraphrased text remains',
      },
    };
  }

  return {};
}

function buildStaleAndHygieneChecks(
  checked: number,
  confirmed: readonly ConfirmedLeakFinding[],
  hygieneIssues: readonly HygieneFinding[],
  extra: { engineUnsupported?: boolean; unknownHealth?: boolean; unverified?: number } = {},
): { stale: Omit<Check, 'name'>; hygiene: Omit<Check, 'name'> } {
  const unverified = extra.unverified ?? 0;
  const verified = Math.max(0, checked - unverified);
  const staleUnknown = Boolean(extra.unknownHealth || extra.engineUnsupported || unverified > 0);
  const staleCheck: Omit<Check, 'name'> = confirmed.length === 0
    ? staleUnknown
      ? {
          status: 'warn',
          message: extra.engineUnsupported
            ? 'Could not verify compiled summaries for withdrawn or purged facts (engine unsupported; see compiled_context_withdrawal_hygiene).'
            : unverified > 0
              ? `No confirmed withdrawn or purged facts in ${verified} verified compiled summar${verified === 1 ? 'y' : 'ies'} (${unverified} not verified; see compiled_context_withdrawal_hygiene).`
              : 'Could not verify compiled summaries for withdrawn or purged facts (see compiled_context_withdrawal_hygiene).',
          details: {
            checked,
            verified,
            unverified,
            confirmed: [],
            health: 'unknown',
            reason: extra.engineUnsupported ? 'engine_unsupported' : 'errored',
            ...(extra.engineUnsupported ? { engine_unsupported: true } : {}),
            docs: DOCS,
          },
          fix_unavailable_reason: 'check_errored',
        }
      : {
          status: 'ok',
          message: checked === 0
            ? 'No tracked compiled summaries for this brain.'
            : `All ${checked} tracked compiled summar${checked === 1 ? 'y is' : 'ies are'} clear of withdrawn and purged facts.`,
          details: { checked, confirmed: [], docs: DOCS },
        }
    : {
        status: 'fail',
        message: (() => {
          const shown = confirmed.slice(0, DISPLAY_CAP).map(c => `${c.path} (refresh: ${c.refresh})`).join('; ');
          const extraCount = confirmed.length > DISPLAY_CAP ? ` (+ ${confirmed.length - DISPLAY_CAP} more)` : '';
          return `${confirmed.length} compiled summar${confirmed.length === 1 ? 'y still carries' : 'ies still carry'} withdrawn or purged fact(s) on disk: ${shown}${extraCount}.`;
        })(),
        details: {
          checked,
          confirmed: confirmed.map(({ refresh_argv: _argv, ...rest }) => rest),
          docs: DOCS,
        },
        fix: agentFix(
          confirmed[0]!.refresh_argv,
          'Read-only diff check of the first stale compiled summary; run its refresh command from details to rewrite the file.',
          'compiled_context_withdrawal_stale',
          { docs: DOCS },
        ),
      };

  const firstRefreshable = hygieneIssues.find(h => Array.isArray(h.refresh_argv) && h.refresh_argv.length > 0);
  const hygieneCheck: Omit<Check, 'name'> = hygieneIssues.length === 0
    ? {
        status: 'ok',
        message: 'No compiled summary hygiene issues.',
        details: { checked, issues: [], docs: DOCS },
      }
    : {
        status: 'warn',
        message: (() => {
          const shown = hygieneIssues.slice(0, DISPLAY_CAP).map(h => h.path ? `${h.path}: ${h.detail}` : h.detail).join('; ');
          const extraCount = hygieneIssues.length > DISPLAY_CAP ? ` (+ ${hygieneIssues.length - DISPLAY_CAP} more)` : '';
          return `${hygieneIssues.length} compiled summary hygiene issue(s): ${shown}${extraCount}.`;
        })(),
        details: {
          checked,
          ...(extra.unknownHealth ? { health: 'unknown' } : {}),
          ...(extra.engineUnsupported ? { reason: 'engine_unsupported' } : {}),
          issues: hygieneIssues.map(({ refresh_argv: _argv, ...rest }) => rest),
          docs: DOCS,
        },
        ...(firstRefreshable?.refresh_argv
          ? {
              fix: agentFix(
                firstRefreshable.refresh_argv,
                'Read-only diff check of the compiled summary; run its refresh command from details to update it.',
                'compiled_context_withdrawal_hygiene',
                { docs: DOCS },
              ),
            }
          : { fix_unavailable_reason: (extra.unknownHealth ? 'check_errored' : 'no_safe_automatic_fix') as 'check_errored' | 'no_safe_automatic_fix' }),
      };

  return { stale: staleCheck, hygiene: hygieneCheck };
}

export async function compiledContextWithdrawalChecks(
  engine: BrainEngine,
): Promise<{ stale: Omit<Check, 'name'>; hygiene: Omit<Check, 'name'> }> {
  const regState = readCompiledViewsState();
  if (!regState.ok) {
    return {
      stale: {
        status: 'warn',
        message: 'Could not verify compiled summaries for withdrawn or purged facts (registry unreadable; see compiled_context_withdrawal_hygiene).',
        details: { checked: 0, confirmed: [], registry_unreadable: true, health: 'unknown', reason: 'errored', docs: DOCS },
        fix_unavailable_reason: 'check_errored',
      },
      hygiene: {
        status: 'warn',
        message: `Compiled summary registry ${regState.path} is corrupt or unreadable (${regState.error}); withdrawal staleness could not be verified. Move aside or remove ${regState.path}, or re-run gbrain compile-context to quarantine it and rebuild tracking.`,
        details: { checked: 0, health: 'unknown', issues: [{ kind: 'registry_corrupt', path: regState.path, detail: regState.error }], docs: DOCS },
        fix_unavailable_reason: 'no_safe_automatic_fix',
      },
    };
  }

  if (regState.files.length === 0) {
    return {
      stale: {
        status: 'ok',
        message: 'No tracked compiled summaries.',
        details: { checked: 0, confirmed: [], docs: DOCS },
      },
      hygiene: {
        status: 'ok',
        message: 'No compiled summary hygiene issues.',
        details: { checked: 0, issues: [], docs: DOCS },
      },
    };
  }

  const confirmed: ConfirmedLeakFinding[] = [];
  const hygieneIssues: HygieneFinding[] = [];
  let checked = 0;
  let unverified = 0;
  let engineUnsupported = false;
  let unknownHealth = false;

  let currentBrainRef: string | null = null;
  try {
    currentBrainRef = await readBrainRef(engine);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    if (isEngineCapabilityRefusal(err)) {
      return buildStaleAndHygieneChecks(0, [], [{ kind: 'engine_unsupported', detail }], { engineUnsupported: true, unknownHealth: true });
    }
    return buildStaleAndHygieneChecks(0, [], [{ kind: 'check_error', detail: `could not read brain identity: ${detail}` }], { unknownHealth: true });
  }

  for (const rec of regState.files) {
    if (rec.brain_ref != null && currentBrainRef != null && rec.brain_ref !== currentBrainRef) continue;
    const disk = readCompiledFileFromDisk(rec.path, rec.target);
    if (disk.status === 'missing' || disk.status === 'block_missing') continue;
    checked++;
    const common = { path: rec.path, target: rec.target, source_id: rec.source_id, ...(rec.cwd ? { cwd: rec.cwd } : {}) };
    if (disk.status === 'symlink') {
      unverified++;
      hygieneIssues.push({ kind: 'symlink', ...common, detail: 'compiled summary path is a symlink and was not inspected' });
      continue;
    }
    if (disk.status === 'too_large') {
      unverified++;
      hygieneIssues.push({ kind: 'oversized', ...common, detail: `compiled summary exceeds 4 MiB (${disk.bytes} bytes) and was not inspected` });
      continue;
    }
    if (disk.status === 'unreadable') {
      unverified++;
      hygieneIssues.push({ kind: 'unreadable', ...common, detail: disk.error });
      continue;
    }
    if (disk.status === 'damaged') {
      unverified++;
      hygieneIssues.push({ kind: 'damaged_markers', ...common, detail: disk.reason });
      continue;
    }
    if (rec.withdrawal_fp == null || !Array.isArray(rec.rendered_refs)) {
      unverified++;
      hygieneIssues.push({
        kind: 'legacy_record',
        ...common,
        refresh: formatRefreshCommandForDisplay(rec),
        refresh_argv: checkArgvFor(rec),
        detail: 'compiled before withdrawal tracking; re-run compile-context to record a withdrawal digest',
      });
      continue;
    }

    // Per-record isolation: one failed inspection never discards earlier confirmed P0 leaks.
    try {
      const outcome = await inspectRecord(engine, rec, disk.block, disk.content);
      if (outcome.unverified) unverified++;
      if (outcome.confirmed) confirmed.push(outcome.confirmed);
      if (outcome.hygiene) hygieneIssues.push(outcome.hygiene);
    } catch (err) {
      unverified++;
      const detail = err instanceof Error ? err.message : String(err);
      if (isEngineCapabilityRefusal(err)) {
        engineUnsupported = true;
        unknownHealth = true;
        hygieneIssues.push({ kind: 'engine_unsupported', ...common, detail });
        break;
      }
      unknownHealth = true;
      hygieneIssues.push({ kind: 'check_error', ...common, detail: `inspection failed: ${detail}` });
    }
  }

  return buildStaleAndHygieneChecks(checked, confirmed, hygieneIssues, { engineUnsupported, unknownHealth, unverified });
}

async function runCompiledContextWithdrawal(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = entryChecks(ctx);
  ctx.progress.heartbeat('compiled_context_withdrawal_stale');
  const { stale, hygiene } = await compiledContextWithdrawalChecks(engine);
  checks.push({ name: 'compiled_context_withdrawal_stale', ...stale });
  checks.push({ name: 'compiled_context_withdrawal_hygiene', ...hygiene });
  return checks;
}

export const compiledContextWithdrawalEntry: DoctorEntry = {
  name: 'compiled_context_withdrawal_stale',
  emits: ['compiled_context_withdrawal_stale', 'compiled_context_withdrawal_hygiene'],
  run: runCompiledContextWithdrawal,
};
