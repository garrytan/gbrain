/**
 * commands/setup-voice-hint.ts — filesystem splice/strip, locked ledger, and
 * doctor drift view for the optional, default-OFF ephemeral voice delivery
 * hint managed block (pure contract lives in src/core/setup/voice-hint-block.ts).
 */
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { shellQuote } from '../core/agent-output.ts';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { configDir } from '../core/config.ts';
import { probeBlock, removeBlock, spliceBlock } from '../core/managed-block.ts';
import type { OperationError } from '../core/ops/contract.ts';
import {
  brainFirstTarget,
  canonicalizePath,
  CURSOR_HEAD,
  direntExists,
  isBrainFirstHarness,
  isProjectSurface,
  latestLedgerMatch,
  priorBrainFirst,
  readBrainFirstLedger,
  sameLedgerPath,
  underInstructionLedgerLock,
  writeUnlessChanged,
  type BrainFirstHarness,
  type BrainFirstTarget,
} from '../core/setup/brain-first.ts';
import {
  describeVoiceHintOutcome,
  isVoiceHintCapableHarness,
  renderVoiceHintBlock,
  resolveVoiceHintDecision,
  VOICE_HINT_LEDGER_FILE,
  VOICE_HINT_MARKERS,
  VOICE_HINT_VERSION,
  voiceHintDamagedRefusal,
  voiceHintMarkersFor,
  voiceHintUnreadableRefusal,
  voiceHintUnsupportedRefusal,
  type VoiceHintDecision,
  type VoiceHintLedgerEntry,
  type VoiceHintOutcome,
  type VoiceHintState,
  type VoiceHintView,
  type VoiceHintViewState,
} from '../core/setup/voice-hint-block.ts';

export {
  describeVoiceHintOutcome,
  isVoiceHintCapableHarness,
  voiceHintDamagedRefusal,
  voiceHintUnreadableRefusal,
  voiceHintUnsupportedRefusal,
  type VoiceHintOutcome,
  type VoiceHintView,
  type VoiceHintViewState,
};

/** A voice-hint ledger that cannot be parsed or read: ownership is unknown, so nothing is silently dropped. */
export class VoiceHintLedgerUnreadable extends Error {
  constructor(readonly path: string, why: string) {
    super(`${path} is unreadable (${why}); ownership is unknown, so no voice-hint block was changed. Fix or restore ${path}, then re-run.`);
  }
}

export function voiceHintLedgerPath(): string {
  return join(configDir(), VOICE_HINT_LEDGER_FILE);
}

/** Validate incompatible CLI flag combinations involving --voice-hint / --no-voice-hint. */
export function validateVoiceHintFlags(args: string[], harness: string | undefined): string | null {
  const on = args.includes('--voice-hint');
  const off = args.includes('--no-voice-hint');
  if (!on && !off) return null;
  if (on && off) return 'pass --voice-hint or --no-voice-hint, not both';
  if (on && args.includes('--remove')) return '--voice-hint cannot be combined with --remove; use --remove alone or --no-voice-hint; nothing was written';
  if (args.includes('--skills-index-only') || args.includes('--status') || args.includes('--wakeshift')) {
    return '--voice-hint and --no-voice-hint cannot be combined with --skills-index-only, --status, or --wakeshift; nothing was written';
  }
  if (off && (harness === 'claude-code' || harness === 'codex') && !args.includes('--instructions-only')) {
    return '--no-voice-hint on claude-code or codex requires --instructions-only; nothing was written';
  }
  if (off && harness === 'pi') {
    return '--no-voice-hint does not apply to pi; nothing was written';
  }
  return null;
}

/** Recorded voice-hint decisions; returns [] only when no ledger file exists. Throws VoiceHintLedgerUnreadable on I/O or JSON errors. */
export function readVoiceHintLedger(): VoiceHintLedgerEntry[] {
  const path = voiceHintLedgerPath();
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw new VoiceHintLedgerUnreadable(path, e instanceof Error ? e.message : String(e));
  }
  let raw: { version?: unknown; entries?: unknown };
  try {
    raw = JSON.parse(text) as { version?: unknown; entries?: unknown };
  } catch (e) {
    throw new VoiceHintLedgerUnreadable(path, e instanceof Error ? e.message : String(e));
  }
  if (raw?.version !== 1 || !Array.isArray(raw.entries)) {
    throw new VoiceHintLedgerUnreadable(path, 'not a version-1 ledger');
  }
  const entries: VoiceHintLedgerEntry[] = [];
  for (let i = 0; i < raw.entries.length; i++) {
    const e = raw.entries[i] as Partial<VoiceHintLedgerEntry> | null;
    if (
      !e || typeof e !== 'object'
      || typeof e.harness !== 'string'
      || typeof e.path !== 'string'
      || (e.status !== 'installed' && e.status !== 'declined')
    ) {
      throw new VoiceHintLedgerUnreadable(path, `entry ${i} is malformed`);
    }
    entries.push(e as VoiceHintLedgerEntry);
  }
  return entries;
}

function writeVoiceHintLedger(entries: VoiceHintLedgerEntry[]): void {
  atomicWriteTextFile(voiceHintLedgerPath(), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, { freshMode: 0o600 });
}

function upsertVoiceHintLedger(entry: VoiceHintLedgerEntry): void {
  const rest = readVoiceHintLedger().filter((e) => !(e.harness === entry.harness && sameLedgerPath(e.path, entry.path)));
  writeVoiceHintLedger([...rest, entry]);
}

function dropVoiceHintLedger(harness: string, path: string): void {
  const cur = readVoiceHintLedger();
  const next = cur.filter((e) => !(e.harness === harness && sameLedgerPath(e.path, path)));
  if (next.length !== cur.length) writeVoiceHintLedger(next);
}

export function priorVoiceHint(harness: string, path: string): VoiceHintLedgerEntry | undefined {
  return latestLedgerMatch(readVoiceHintLedger(), harness, path);
}

export function inspectVoiceHint(path: string, expected?: string): { state: VoiceHintState; version?: number; error?: string } {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'no_file' };
    return { state: 'unreadable', error: e instanceof Error ? e.message : String(e) };
  }
  const probe = probeBlock(VOICE_HINT_MARKERS, text);
  if (probe.state === 'absent') return { state: 'absent' };
  if (probe.state === 'damaged') return { state: 'damaged' };
  const body = probe.interior ?? '';
  const m = /<!-- gbrain voice-hint v(\d+)/.exec(body);
  const version = m ? Number(m[1]) : undefined;
  if (expected !== undefined) return { state: body === expected ? 'current' : 'stale', version };
  return { state: version === VOICE_HINT_VERSION ? 'current' : 'stale', version };
}

function ownedEmptyFile(prior: VoiceHintLedgerEntry | undefined, path: string, stripped: string): boolean {
  return (prior?.created_file ?? false) && !lstatSync(path).isSymbolicLink() && (stripped.trim() === '' || stripped === CURSOR_HEAD);
}

function secondaryGlobalPaths(ledger: VoiceHintLedgerEntry[], harness: string, keepPath: string, project: boolean, installedOnly: boolean): string[] {
  if (harness === 'openclaw' || project) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const e of ledger) {
    if (e.harness !== harness || sameLedgerPath(e.path, keepPath) || isProjectSurface(e.harness, e.path)) continue;
    if (installedOnly && e.status !== 'installed') continue;
    const key = canonicalizePath(e.path);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e.path);
  }
  return out;
}

/**
 * Strip secondary user-global targets when opting out on harnesses whose
 * user-global target can move (e.g. Codex AGENTS.override.md). Matches
 * brain-first.ts:533 by excluding openclaw (each workspace is an independent
 * agent). Returns any preserve failure rather than discarding it.
 */
function stripOtherTargets(harness: string, keepPath: string, dryRun: boolean): VoiceHintOutcome | null {
  const paths = secondaryGlobalPaths(readVoiceHintLedger(), harness, keepPath, false, true);
  for (const p of paths) {
    const inspected = inspectVoiceHint(p);
    if (inspected.state === 'damaged' || inspected.state === 'unreadable') {
      return {
        harness, path: p, role: 'instruction file',
        decision: { value: 'declined', source: 'flag' }, action: 'preserve', state_before: inspected.state,
        detail: inspected.state === 'damaged'
          ? `the voice-hint markers in ${p} were hand-edited; remove the block by hand`
          : `${p} could not be read (${inspected.error ?? 'unreadable'}); nothing was changed`,
      };
    }
  }
  for (const p of paths) {
    const r = removeVoiceHintLocked({ harness, path: p, dryRun, recordDeclined: true });
    if (r.action === 'preserve') return r;
  }
  return null;
}

function syncVoiceHintLocked(opts: {
  target: BrainFirstTarget;
  decision: VoiceHintDecision;
  writer: string;
  dryRun: boolean;
}): VoiceHintOutcome {
  const { target, decision } = opts;
  const m = voiceHintMarkersFor(target.harness);
  const body = renderVoiceHintBlock(target.harness);
  const before = inspectVoiceHint(target.path, body);
  const out = (action: VoiceHintOutcome['action'], detail: string): VoiceHintOutcome =>
    ({ harness: target.harness, path: target.path, role: target.role, decision, action, state_before: before.state, detail });
  try {
    if (before.state === 'unreadable') {
      return out('preserve', `${target.path} could not be read (${before.error ?? 'unreadable'}); nothing was changed`);
    }
    const recorded = priorVoiceHint(target.harness, target.path);
    const prior = recorded && sameLedgerPath(recorded.path, target.path) ? recorded : undefined;
    const record = (status: 'installed' | 'declined', created: boolean) => {
      if (opts.dryRun) return;
      upsertVoiceHintLedger({
        harness: target.harness, path: target.path, status, block_version: VOICE_HINT_VERSION,
        writer: opts.writer, created_file: created, updated_at: new Date().toISOString(),
      });
    };
    if (before.state === 'damaged') {
      return out('preserve', `the voice-hint markers in ${target.path} were hand-edited (duplicate, orphan or out of order); fix or delete them, then re-run`);
    }
    if (decision.value === 'declined') {
      if (decision.source === 'default' && (before.state === 'no_file' || before.state === 'absent')) {
        return out('skip', `voice-hint is off by default (no block in ${target.path})`);
      }
      if (!target.project) {
        const secondaryFailure = stripOtherTargets(target.harness, target.path, opts.dryRun);
        if (secondaryFailure) return secondaryFailure;
      }
      if (before.state === 'no_file' || before.state === 'absent') {
        if (prior?.status === 'installed') record('declined', false);
        return out('skip', `no voice-hint block in ${target.path}; opt-out recorded`);
      }
      const existing = readFileSync(target.path, 'utf8');
      if (!opts.dryRun) {
        const stripped = removeBlock(m, existing).text;
        if (ownedEmptyFile(prior, target.path, stripped)) unlinkSync(target.path);
        else writeUnlessChanged(target.path, existing, false, stripped);
      }
      record('declined', false);
      return out('remove', `voice-hint block from ${target.path}; opt-out recorded`);
    }
    if (before.state === 'current') {
      record('installed', prior?.created_file ?? false);
      return out('keep', `voice-hint block in ${target.path} is current`);
    }
    if (target.harness === 'hermes' && (before.state === 'no_file' || readFileSync(target.path, 'utf8').trim() === '')) {
      return out('skip', `${target.path} is missing or empty, and Hermes uses a non-empty SOUL.md instead of its default identity; start Hermes once or write your identity there, then re-run`);
    }
    const created = before.state === 'no_file' && !direntExists(target.path);
    if (!opts.dryRun) {
      const existing = before.state === 'no_file'
        ? (created && target.harness === 'cursor' ? CURSOR_HEAD : '')
        : readFileSync(target.path, 'utf8');
      writeUnlessChanged(target.path, existing, before.state === 'no_file', spliceBlock(m, existing, body));
    }
    record('installed', created || (prior?.created_file ?? false));
    return out('write', `voice-hint block ${before.state === 'stale' ? 'upgraded in' : created ? 'in new file' : 'appended to'} ${target.path}`);
  } catch (e) {
    return out('preserve', `${target.path} could not be updated (${e instanceof Error ? e.message : String(e)}); nothing else was changed`);
  }
}

export function syncVoiceHint(opts: {
  target: BrainFirstTarget;
  decision: VoiceHintDecision;
  writer: string;
  dryRun: boolean;
  explicitWorkspace?: boolean;
}): VoiceHintOutcome {
  return underInstructionLedgerLock(
    opts.dryRun,
    (outermost) => {
      let decision = opts.decision;
      if (outermost && (decision.source === 'prior' || decision.source === 'default')) {
        try {
          decision = resolveVoiceHintDecision(undefined, priorVoiceHint(opts.target.harness, opts.target.path));
        } catch (e) {
          return {
            harness: opts.target.harness, path: opts.target.path, role: opts.target.role,
            decision, action: 'preserve', state_before: inspectVoiceHint(opts.target.path).state,
            detail: e instanceof Error ? e.message : String(e),
          };
        }
      }
      if (decision.value === 'accepted' && !isVoiceHintCapableHarness(opts.target.harness)) {
        return {
          harness: opts.target.harness, path: opts.target.path, role: opts.target.role,
          decision, action: 'preserve', state_before: inspectVoiceHint(opts.target.path).state,
          detail: voiceHintUnsupportedRefusal(opts.target.harness).message,
        };
      }
      if (!opts.dryRun) {
        try {
          readVoiceHintLedger();
        } catch (e) {
          return {
            harness: opts.target.harness, path: opts.target.path, role: opts.target.role,
            decision, action: 'preserve', state_before: inspectVoiceHint(opts.target.path).state,
            detail: e instanceof Error ? e.message : String(e),
          };
        }
      }
      return syncVoiceHintLocked({ ...opts, decision });
    },
    (why) => ({
      harness: opts.target.harness, path: opts.target.path, role: opts.target.role,
      decision: opts.decision, action: 'preserve', state_before: inspectVoiceHint(opts.target.path).state,
      detail: `${why}; ${opts.target.path} was left as it was`,
    }),
  );
}

function removeVoiceHintLocked(opts: { harness: string; path: string; dryRun: boolean; recordDeclined?: boolean }): VoiceHintOutcome {
  const m = voiceHintMarkersFor(opts.harness);
  const before = inspectVoiceHint(opts.path);
  const decision: VoiceHintDecision = { value: 'declined', source: 'flag' };
  const out = (action: VoiceHintOutcome['action'], detail: string): VoiceHintOutcome =>
    ({ harness: opts.harness, path: opts.path, role: 'instruction file', decision, action, state_before: before.state, detail });
  try {
    if (before.state === 'unreadable') {
      return out('preserve', `${opts.path} could not be read (${before.error ?? 'unreadable'}); nothing was changed`);
    }
    const prior = latestLedgerMatch(readVoiceHintLedger(), opts.harness, opts.path);
    if (before.state === 'damaged') {
      return out('preserve', `the voice-hint markers in ${opts.path} were hand-edited; remove the block by hand`);
    }
    if (before.state === 'no_file' || before.state === 'absent') {
      if (!opts.dryRun) {
        if (opts.recordDeclined) {
          upsertVoiceHintLedger({
            harness: opts.harness, path: opts.path, status: 'declined', block_version: VOICE_HINT_VERSION,
            writer: `gbrain setup ${opts.harness}`, created_file: false, updated_at: new Date().toISOString(),
          });
        } else {
          dropVoiceHintLedger(opts.harness, opts.path);
        }
      }
      return out('skip', `no voice-hint block in ${opts.path}`);
    }
    if (!opts.dryRun) {
      const existing = readFileSync(opts.path, 'utf8');
      const stripped = removeBlock(m, existing).text;
      const deleteFile = ownedEmptyFile(prior, opts.path, stripped);
      if (deleteFile) unlinkSync(opts.path);
      else writeUnlessChanged(opts.path, existing, false, stripped);
      if (opts.recordDeclined) {
        upsertVoiceHintLedger({
          harness: opts.harness, path: opts.path, status: 'declined', block_version: VOICE_HINT_VERSION,
          writer: `gbrain setup ${opts.harness}`, created_file: false, updated_at: new Date().toISOString(),
        });
      } else {
        dropVoiceHintLedger(opts.harness, opts.path);
      }
      return out('remove', `voice-hint block from ${opts.path}${deleteFile ? ' (file removed: gbrain created it and nothing else was in it)' : ''}`);
    }
    return out('remove', `voice-hint block from ${opts.path}`);
  } catch (e) {
    return out('preserve', `${opts.path} could not be updated (${e instanceof Error ? e.message : String(e)})`);
  }
}

/** Fail-closed pre-check before hermesMcpStep, brain-first, or skills mutate anything on disk. */
export function voiceHintPrecheck(opts: {
  harness: BrainFirstHarness;
  target: BrainFirstTarget;
  voiceHint?: boolean;
  remove: boolean;
}): OperationError | null {
  let ledger: VoiceHintLedgerEntry[];
  try {
    ledger = readVoiceHintLedger();
  } catch (e) {
    const path = e instanceof VoiceHintLedgerUnreadable ? e.path : voiceHintLedgerPath();
    return voiceHintUnreadableRefusal(path, e instanceof Error ? e.message : String(e));
  }
  const checkPaths = [opts.target.path];
  if (opts.remove || opts.voiceHint === false) {
    checkPaths.push(...secondaryGlobalPaths(ledger, opts.harness, opts.target.path, opts.target.project, !opts.remove));
  }
  for (const p of checkPaths) {
    const inspected = inspectVoiceHint(p);
    if (inspected.state === 'damaged') {
      const dec: VoiceHintDecision = opts.voiceHint === true
        ? { value: 'accepted', source: 'flag' }
        : { value: 'declined', source: opts.voiceHint === false || opts.remove ? 'flag' : 'default' };
      return voiceHintDamagedRefusal({
        harness: opts.harness, path: p, role: opts.target.role,
        decision: dec, action: 'preserve', state_before: 'damaged',
        detail: `the voice-hint markers in ${p} were hand-edited (duplicate, orphan or out of order)`,
      });
    }
    if (inspected.state === 'unreadable' && (opts.voiceHint !== undefined || opts.remove || latestLedgerMatch(ledger, opts.harness, p))) {
      return voiceHintUnreadableRefusal(p, inspected.error ?? 'unreadable');
    }
  }
  return null;
}

/**
 * High-level setup helper: returns null on plain installs when voice-hint is
 * neither requested nor already recorded/present (guaranteeing byte-identical
 * plain-install output, JSON, and filesystem state).
 */
export function voiceHintSetupStep(opts: {
  harness: BrainFirstHarness;
  target: BrainFirstTarget;
  voiceHint?: boolean;
  remove: boolean;
  dryRun: boolean;
  workspace?: string;
}): VoiceHintOutcome | null {
  const preserveErr = (why: string, state: VoiceHintState = inspectVoiceHint(opts.target.path).state): VoiceHintOutcome => ({
    harness: opts.harness, path: opts.target.path, role: opts.target.role,
    decision: { value: opts.voiceHint === true ? 'accepted' : 'declined', source: 'flag' },
    action: 'preserve', state_before: state, detail: why,
  });

  // Explicit --remove and --voice-hint/--no-voice-hint serialize under the ledger lock.
  if (opts.remove || opts.voiceHint !== undefined) {
    return underInstructionLedgerLock(
      opts.dryRun,
      () => {
        let ledger: VoiceHintLedgerEntry[];
        try {
          ledger = readVoiceHintLedger();
        } catch (e) {
          return preserveErr(e instanceof Error ? e.message : String(e));
        }
        const inspected = inspectVoiceHint(opts.target.path);
        if (inspected.state === 'unreadable') {
          return preserveErr(`${opts.target.path} could not be read (${inspected.error ?? 'unreadable'}); nothing was changed`, 'unreadable');
        }
        if (opts.remove) {
          // OpenClaw workspaces are independent agents (matching brain-first.ts:533), so --remove targets only opts.target.path.
          const paths = [opts.target.path, ...secondaryGlobalPaths(ledger, opts.harness, opts.target.path, opts.target.project, false)];
          for (const p of paths) {
            const st = inspectVoiceHint(p);
            if (st.state === 'damaged' || st.state === 'unreadable') {
              return preserveErr(
                st.state === 'damaged'
                  ? `the voice-hint markers in ${p} were hand-edited; remove the block by hand`
                  : `${p} could not be read (${st.error ?? 'unreadable'}); nothing was changed`,
                st.state,
              );
            }
          }
          let last: VoiceHintOutcome | null = null;
          for (const p of paths) {
            const prior = latestLedgerMatch(ledger, opts.harness, p);
            const st = inspectVoiceHint(p).state;
            if (!prior && (st === 'no_file' || st === 'absent')) continue;
            const r = removeVoiceHintLocked({ harness: opts.harness, path: p, dryRun: opts.dryRun });
            if (r.action === 'preserve') return r;
            if (r.action === 'remove' || !last) last = r;
          }
          return last;
        }
        const prior = latestLedgerMatch(ledger, opts.harness, opts.target.path);
        const hasOtherNonOpenclaw = opts.voiceHint === false && secondaryGlobalPaths(ledger, opts.harness, opts.target.path, opts.target.project, true).length > 0;
        if (opts.voiceHint === false && !prior && !hasOtherNonOpenclaw && (inspected.state === 'no_file' || inspected.state === 'absent')) {
          return {
            harness: opts.harness, path: opts.target.path, role: opts.target.role,
            decision: { value: 'declined', source: 'flag' }, action: 'skip', state_before: inspected.state,
            detail: `no voice-hint block in ${opts.target.path}`,
          };
        }
        const decision = resolveVoiceHintDecision(opts.voiceHint, prior);
        if (decision.value === 'accepted' && !isVoiceHintCapableHarness(opts.harness)) {
          return preserveErr(voiceHintUnsupportedRefusal(opts.harness).message, inspected.state);
        }
        return syncVoiceHintLocked({ target: opts.target, decision, writer: `gbrain setup ${opts.harness}`, dryRun: opts.dryRun });
      },
      (why) => preserveErr(`${why}; ${opts.target.path} was left as it was`),
    );
  }

  // Plain install fast path: read-only check so untouched installs never touch any lockfile.
  let ledger: VoiceHintLedgerEntry[];
  try {
    ledger = readVoiceHintLedger();
  } catch (e) {
    return preserveErr(e instanceof Error ? e.message : String(e));
  }
  const prior = latestLedgerMatch(ledger, opts.harness, opts.target.path);
  const inspected = inspectVoiceHint(opts.target.path);
  if (inspected.state === 'unreadable') {
    return preserveErr(`${opts.target.path} could not be read (${inspected.error ?? 'unreadable'}); nothing was changed`, 'unreadable');
  }
  if (prior?.status !== 'installed' && inspected.state !== 'current' && inspected.state !== 'stale' && inspected.state !== 'damaged') {
    return null;
  }
  const decision = resolveVoiceHintDecision(undefined, prior);
  return syncVoiceHint({ target: opts.target, decision, writer: `gbrain setup ${opts.harness}`, dryRun: opts.dryRun });
}

/**
 * Read-only view for `gbrain doctor --only harness_wiring`.
 * Returns `[]` when no voice-hint ledger exists and no tracked instruction
 * file holds a voice-hint marker (keeping plain-install doctor JSON
 * byte-for-byte unchanged).
 */
export function voiceHintViews(): VoiceHintView[] {
  let entries: VoiceHintLedgerEntry[];
  try {
    entries = readVoiceHintLedger();
  } catch (e) {
    // Early return matches skillsIndexViews: when ownership is unknown, never misclassify opted-in blocks as orphan_present.
    return [{
      harness: '*',
      path: voiceHintLedgerPath(),
      state: 'ledger_unreadable',
      refresh: e instanceof Error ? e.message : String(e),
      refresh_argv: [],
    }];
  }
  // Resolve canonical duplicates using latest-entry-wins (matching latestLedgerMatch).
  const latestEntries = new Map<string, VoiceHintLedgerEntry>();
  for (const e of entries) {
    latestEntries.set(`${e.harness}:${canonicalizePath(e.path)}`, e);
  }
  const views: VoiceHintView[] = [];
  const seen = new Set<string>();
  const add = (harness: string, path: string, state: VoiceHintViewState, forceOptOut = false, refreshOverride?: string) => {
    const key = `${harness}:${canonicalizePath(path)}`;
    if (seen.has(key)) return;
    seen.add(key);
    if (state === 'unreadable') {
      views.push({ harness, path, state, refresh: refreshOverride ?? `${path} could not be read`, refresh_argv: [] });
      return;
    }
    const flag = state === 'orphan_present' || forceOptOut || !isVoiceHintCapableHarness(harness) ? '--no-voice-hint' : '--voice-hint';
    const bf = isBrainFirstHarness(harness) ? priorBrainFirst(harness, path) : undefined;
    const access = bf?.status === 'installed' ? bf.access : undefined;
    const refresh_argv = [
      'gbrain', 'setup', harness, '--instructions-only',
      ...(access?.kind === 'mcp' && access.server !== 'gbrain' ? ['--name', access.server] : []),
      ...(access?.kind === 'mcp' && access.surface ? ['--surface', access.surface] : []),
      ...(access?.kind === 'mcp' && access.serves === 'several' ? ['--serves', 'several'] : []),
      ...(bf?.status !== 'installed' ? ['--no-instructions'] : []),
      flag,
      ...(harness === 'openclaw' ? ['--workspace', dirname(path)] : []),
      ...(harness === 'claude-code' && basename(path) === 'CLAUDE.local.md' ? ['--scope', 'project'] : []),
    ];
    views.push({ harness, path, state, refresh: refreshOverride ?? shellQuote(refresh_argv), refresh_argv });
  };
  const inspectLedgerEntry = (e: VoiceHintLedgerEntry, targetPath: string) => {
    const inspected = inspectVoiceHint(targetPath, renderVoiceHintBlock(e.harness));
    const capable = isVoiceHintCapableHarness(e.harness);
    if (inspected.state === 'unreadable') {
      add(e.harness, targetPath, 'unreadable', false, inspected.error);
    } else if (e.status === 'installed' && capable) {
      const s: VoiceHintViewState = inspected.state === 'current' ? 'current'
        : inspected.state === 'stale' ? 'stale'
          : inspected.state === 'damaged' ? 'damaged' : 'missing';
      add(e.harness, targetPath, s);
    } else if (inspected.state === 'damaged') {
      add(e.harness, targetPath, 'damaged', true);
    } else if (inspected.state === 'current' || inspected.state === 'stale') {
      add(e.harness, targetPath, 'orphan_present', true);
    }
  };
  for (const e of latestEntries.values()) {
    const live = e.harness === 'codex' && isBrainFirstHarness(e.harness) ? brainFirstTarget('codex') : undefined;
    const switched = live && !('error' in live) && dirname(live.path) === dirname(e.path) && !sameLedgerPath(live.path, e.path);
    if (switched) {
      inspectLedgerEntry(e, live.path);
      inspectLedgerEntry({ ...e, status: 'declined' }, e.path);
    } else {
      inspectLedgerEntry(e, e.path);
    }
  }
  for (const bf of readBrainFirstLedger()) {
    if (seen.has(`${bf.harness}:${canonicalizePath(bf.path)}`)) continue;
    const inspected = inspectVoiceHint(bf.path, renderVoiceHintBlock(bf.harness));
    if (inspected.state === 'damaged') add(bf.harness, bf.path, 'damaged', true);
    else if (inspected.state === 'current' || inspected.state === 'stale') add(bf.harness, bf.path, 'orphan_present', true);
  }
  return views;
}
