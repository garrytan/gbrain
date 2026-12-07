/**
 * compiled_context_withdrawal_stale (P0 privacy) &
 * compiled_context_withdrawal_hygiene (hygiene):
 *
 * Verifies that tracked compiled summary files (`~/.gbrain/compiled-core.json`)
 * do not carry facts that were later forgotten or purged.
 *
 * Two-stage design:
 *   - 0 DB queries when the registry is empty or corrupt.
 *   - Stage 1: compare each matching record's stored `withdrawal_fp` and
 *     rendered page `knowledge_revision` against the current brain (skips
 *     records from other brains via `brain_ref`). Clean files stop here.
 *   - Stage 2 (only on Stage-1 drift): recompile inside a single read-only
 *     snapshot transaction and diff against disk.
 *       - Confirmed exposure of a withdrawn or purged world claim still on
 *         disk -> P0 `fail` on `compiled_context_withdrawal_stale` (never
 *         echoes the forgotten/purged claim text in messages or details;
 *         read-only `--check` fix so nothing auto-rewrites project files).
 *       - Unconfirmed drift, pre-upgrade legacy records, corrupt registry,
 *         symlink/oversized/damaged files, or unsupported engine -> `warn` on
 *         `compiled_context_withdrawal_hygiene` (never P0).
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { agentFix, checkError } from '../check-fix.ts';
import { readBrainRef } from '../../../core/brain-ref.ts';
import {
  readCompiledFileFromDisk,
  readCompiledViewsState,
  type CompiledViewRecord,
} from '../../../core/context/compiled-core.ts';
import {
  claimMatchesWithdrawalHashes,
  readCompiledRefLiveState,
  readCompiledWithdrawalDigest,
  readWorldLedgerForConfirmation,
} from '../../../core/context/compiled-withdrawal-digest.ts';
import { loadSensitivityConfig } from '../../../core/context/sensitivity-scan.ts';
import { isEngineCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { withdrawalFenceBlocks } from '../../../core/facts/withdrawal-overlay.ts';
import { normalizeLoweredClaim } from '../../../core/facts/withdrawal-schema.ts';
import { escapeFenceCell, parseRowCells, stripStrikethrough } from '../../../core/fence-shared.ts';
import {
  compileContextInSnapshot,
  compileOptionsFromRecord,
  spliceCompiledBlock,
} from '../../compile-context.ts';

const DOCS = 'docs/guides/checkpoint-compaction.md';
const SPLICE_TARGETS = new Set(['codex', 'codex-global']);
const DISPLAY_CAP = 5;

type ConfirmationMethod = 'fence_hash' | 'withdrawn_text' | 'removed_line_hash';

export interface ConfirmedLeakFinding {
  path: string;
  target: string;
  source_id: string;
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
    | 'engine_unsupported';
  path?: string;
  target?: string;
  source_id?: string;
  refresh?: string;
  refresh_argv?: string[];
  detail: string;
}

function checkArgvFor(rec: Pick<CompiledViewRecord, 'target' | 'source_id' | 'refresh_argv'>): string[] {
  const base = Array.isArray(rec.refresh_argv) && rec.refresh_argv.length >= 2
    ? [...rec.refresh_argv]
    : ['gbrain', 'compile-context', '--target', rec.target, ...(rec.target === 'codex-global' ? [] : ['--source', rec.source_id])];
  if (!base.includes('--check')) base.push('--check');
  if (!base.includes('--json')) base.push('--json');
  return base;
}

function activeWorldFenceClaims(text: string): string[] {
  if (!text.includes('gbrain:facts:begin')) return [];
  const out: string[] = [];
  for (const block of withdrawalFenceBlocks(text)) {
    for (const f of block.parsed.facts) {
      if (f.active && !f.forgotten && f.visibility === 'world') out.push(f.claim);
    }
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function normalizeWhitespaceLower(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function confirmDiskLeak(
  diskViewText: string,
  liveViewText: string,
  allHashes: ReadonlySet<string>,
  withdrawnClaims: readonly string[],
): { confirmation: ConfirmationMethod; matches: number } | null {
  if (allHashes.size === 0 && withdrawnClaims.length === 0) return null;

  // Signal A: active world fence claims on disk matching a world withdrawal or purge hash
  // that are no longer active in the live compiled view.
  const liveActiveHashes = new Set<string>();
  for (const claim of activeWorldFenceClaims(liveViewText)) {
    liveActiveHashes.add(normalizeLoweredClaim(claim));
    liveActiveHashes.add(claim);
  }
  let fenceMatches = 0;
  for (const claim of activeWorldFenceClaims(diskViewText)) {
    if (liveActiveHashes.has(normalizeLoweredClaim(claim)) || liveActiveHashes.has(claim)) continue;
    if (claimMatchesWithdrawalHashes(claim, allHashes)) fenceMatches++;
  }
  if (fenceMatches > 0) return { confirmation: 'fence_hash', matches: fenceMatches };

  const liveLineSet = new Set(liveViewText.split('\n'));
  const removedLines = diskViewText.split('\n').filter(line => !liveLineSet.has(line));
  if (removedLines.length === 0) return null;

  // Signal B: removed text contains a known withdrawn world fact's text that disappeared from live view.
  const removedLower = removedLines.join('\n').toLowerCase();
  const removedNorm = normalizeWhitespaceLower(removedLines.join('\n'));
  const diskNorm = normalizeWhitespaceLower(diskViewText);
  const liveNorm = normalizeWhitespaceLower(liveViewText);
  let textMatches = 0;
  for (const claim of withdrawnClaims) {
    const trimmed = claim.trim();
    if (!trimmed) continue;
    const escaped = escapeFenceCell(trimmed).toLowerCase();
    const norm = normalizeWhitespaceLower(trimmed);
    const matchesRemoved = trimmed.length >= 4
      ? (removedLower.includes(trimmed.toLowerCase()) || removedLower.includes(escaped) || (norm.length >= 4 && removedNorm.includes(norm)))
      : removedLines.some(line => line.trim().toLowerCase() === trimmed.toLowerCase());
    if (matchesRemoved && countOccurrences(diskNorm, norm) > countOccurrences(liveNorm, norm)) {
      textMatches++;
    }
  }
  if (textMatches > 0) return { confirmation: 'withdrawn_text', matches: textMatches };

  // Signal C: removed lines / table cells / synopsis bullets whose hash directly matches a world purge or withdrawal.
  let lineHashMatches = 0;
  for (const rawLine of removedLines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const candidates: string[] = [trimmed];
    if (trimmed.startsWith('|')) {
      const cells = parseRowCells(trimmed);
      if (cells && cells.length >= 2) {
        const claimCell = stripStrikethrough(cells[1]!.trim()).text.trim();
        if (claimCell) candidates.push(claimCell);
      }
    }
    if (trimmed.startsWith('- ')) {
      const colonIdx = trimmed.indexOf(': ');
      if (colonIdx > 2) candidates.push(trimmed.slice(colonIdx + 2).trim());
    }
    if (candidates.some(c => claimMatchesWithdrawalHashes(c, allHashes))) lineHashMatches++;
  }
  if (lineHashMatches > 0) return { confirmation: 'removed_line_hash', matches: lineHashMatches };

  return null;
}

async function inspectRecord(
  engine: BrainEngine,
  rec: CompiledViewRecord,
  diskViewText: string,
  fullDiskText: string,
): Promise<{ confirmed?: ConfirmedLeakFinding; hygiene?: HygieneFinding }> {
  const refs = rec.rendered_refs!;
  const liveFp = await readCompiledWithdrawalDigest(engine, refs);
  let revDrifted = false;
  if (liveFp === rec.withdrawal_fp && refs.length > 0) {
    const liveState = await readCompiledRefLiveState(engine, refs);
    revDrifted = refs.some(ref => {
      if (!liveState.sourcesWithWorldLedger.has(ref.source_id)) return false;
      const liveRev = liveState.revisions.get(`${ref.source_id}\0${ref.slug}`);
      return liveRev === undefined || (ref.revision != null && liveRev !== ref.revision);
    });
  }
  if (liveFp === rec.withdrawal_fp && !revDrifted) return {};

  // Stage 2: single repeatable-read snapshot recompile + diff confirmation.
  const scanConfig = loadSensitivityConfig({ workspaceRoot: rec.cwd ?? process.cwd() });
  const opts = compileOptionsFromRecord(rec, scanConfig);
  if (!opts) {
    return {
      hygiene: {
        kind: 'possible_withdrawal_drift',
        path: rec.path,
        target: rec.target,
        source_id: rec.source_id,
        refresh: rec.command,
        refresh_argv: rec.refresh_argv ?? undefined,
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
    if (same) return { same: true as const };
    const ledger = await readWorldLedgerForConfirmation(
      tx,
      refs,
      revDrifted ? [...new Set(refs.map(r => r.source_id))] : [],
    );
    return { same: false as const, liveText: compiled.text, hashes: ledger.hashes, withdrawnClaims: ledger.claims };
  });

  if (stage2.same) return {};

  const confirmed = confirmDiskLeak(diskViewText, stage2.liveText, stage2.hashes, stage2.withdrawnClaims);
  if (confirmed) {
    return {
      confirmed: {
        path: rec.path,
        target: rec.target,
        source_id: rec.source_id,
        refresh: rec.command,
        refresh_argv: checkArgvFor(rec),
        confirmation: confirmed.confirmation,
        matches: confirmed.matches,
      },
    };
  }

  // Only emit possible_withdrawal_drift hygiene warning when withdrawal_fp itself changed
  // (a withdrawal/purge actually touched this file's refs) and the file differs from live compile.
  if (liveFp !== rec.withdrawal_fp) {
    return {
      hygiene: {
        kind: 'possible_withdrawal_drift',
        path: rec.path,
        target: rec.target,
        source_id: rec.source_id,
        refresh: rec.command,
        refresh_argv: checkArgvFor(rec),
        detail: 'a world withdrawal or purge occurred on rendered pages and the compiled file differs from a fresh compile; refresh to ensure no paraphrased text remains',
      },
    };
  }

  return {};
}

export async function compiledContextWithdrawalChecks(
  engine: BrainEngine,
): Promise<{ stale: Omit<Check, 'name'>; hygiene: Omit<Check, 'name'> }> {
  const regState = readCompiledViewsState();
  if (!regState.ok) {
    return {
      stale: {
        status: 'ok',
        message: 'No confirmed withdrawn or purged facts in compiled summaries (registry unreadable; see compiled_context_withdrawal_hygiene).',
        details: { checked: 0, confirmed: [], registry_unreadable: true, docs: DOCS },
      },
      hygiene: {
        status: 'warn',
        message: `Compiled summary registry is corrupt or unreadable (${regState.error}); withdrawal staleness could not be verified. Re-run gbrain compile-context for your tracked summary files.`,
        details: { checked: 0, issues: [{ kind: 'registry_corrupt', detail: regState.error }], docs: DOCS },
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

  try {
    const currentBrainRef = await readBrainRef(engine);
    for (const rec of regState.files) {
      if (rec.brain_ref != null && currentBrainRef != null && rec.brain_ref !== currentBrainRef) continue;
      const disk = readCompiledFileFromDisk(rec.path, rec.target);
      if (disk.status === 'missing' || disk.status === 'block_missing') continue;
      checked++;
      if (disk.status === 'symlink') {
        hygieneIssues.push({ kind: 'symlink', path: rec.path, target: rec.target, source_id: rec.source_id, detail: 'compiled summary path is a symlink and was not inspected' });
        continue;
      }
      if (disk.status === 'too_large') {
        hygieneIssues.push({ kind: 'oversized', path: rec.path, target: rec.target, source_id: rec.source_id, detail: `compiled summary exceeds 4 MiB (${disk.bytes} bytes) and was not inspected` });
        continue;
      }
      if (disk.status === 'unreadable') {
        hygieneIssues.push({ kind: 'unreadable', path: rec.path, target: rec.target, source_id: rec.source_id, detail: disk.error });
        continue;
      }
      if (disk.status === 'damaged') {
        hygieneIssues.push({ kind: 'damaged_markers', path: rec.path, target: rec.target, source_id: rec.source_id, detail: disk.reason });
        continue;
      }

      if (rec.withdrawal_fp == null || !Array.isArray(rec.rendered_refs)) {
        hygieneIssues.push({
          kind: 'legacy_record',
          path: rec.path,
          target: rec.target,
          source_id: rec.source_id,
          refresh: rec.command,
          refresh_argv: checkArgvFor(rec),
          detail: 'compiled before withdrawal tracking; re-run compile-context to record a withdrawal digest',
        });
        continue;
      }

      const outcome = await inspectRecord(engine, rec, disk.block, disk.content);
      if (outcome.confirmed) confirmed.push(outcome.confirmed);
      if (outcome.hygiene) hygieneIssues.push(outcome.hygiene);
    }
  } catch (err) {
    if (isEngineCapabilityRefusal(err)) {
      const reason = err instanceof Error ? err.message : String(err);
      return {
        stale: {
          status: 'ok',
          message: 'No confirmed withdrawn or purged facts in compiled summaries (engine unsupported; see compiled_context_withdrawal_hygiene).',
          details: { checked, confirmed: [], engine_unsupported: true, docs: DOCS },
        },
        hygiene: {
          status: 'warn',
          message: `Compiled summary withdrawal check is unsupported on this engine: ${reason}.`,
          details: { checked, health: 'unknown', reason: 'engine_unsupported', issues: [{ kind: 'engine_unsupported', detail: reason }], docs: DOCS },
          fix_unavailable_reason: 'check_errored',
        },
      };
    }
    const errored = checkError('compiled_context_withdrawal_hygiene', 'inspect tracked compiled summaries', err);
    const { name: _n, ...erroredBody } = errored;
    return {
      stale: {
        status: 'ok',
        message: 'No confirmed withdrawn or purged facts in compiled summaries (check errored; see compiled_context_withdrawal_hygiene).',
        details: { checked, confirmed: [], docs: DOCS },
      },
      hygiene: erroredBody,
    };
  }

  const staleCheck: Omit<Check, 'name'> = confirmed.length === 0
    ? {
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
          const extra = confirmed.length > DISPLAY_CAP ? ` (+ ${confirmed.length - DISPLAY_CAP} more)` : '';
          return `${confirmed.length} compiled summar${confirmed.length === 1 ? 'y still carries' : 'ies still carry'} withdrawn or purged fact(s) on disk: ${shown}${extra}.`;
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
          const extra = hygieneIssues.length > DISPLAY_CAP ? ` (+ ${hygieneIssues.length - DISPLAY_CAP} more)` : '';
          return `${hygieneIssues.length} compiled summary hygiene issue(s): ${shown}${extra}.`;
        })(),
        details: {
          checked,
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
          : { fix_unavailable_reason: 'no_safe_automatic_fix' as const }),
      };

  return { stale: staleCheck, hygiene: hygieneCheck };
}

async function runCompiledContextWithdrawal(ctx: DoctorContext): Promise<Check[]> {
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];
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
