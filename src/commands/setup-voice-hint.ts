/**
 * commands/setup-voice-hint.ts — filesystem splice/strip, locked ledger, and
 * doctor drift view for the optional, default-OFF ephemeral voice delivery
 * hint managed block (pure contract lives in src/core/setup/voice-hint-block.ts).
 */
import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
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
  inspectBrainFirst,
  isBrainFirstHarness,
  isProjectSurface,
  latestLedgerMatch,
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

/** Recorded voice-hint decisions; returns [] only when no ledger file exists. Throws VoiceHintLedgerUnreadable on I/O, JSON, or schema errors. */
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
      || typeof e.harness !== 'string' || !isBrainFirstHarness(e.harness)
      || typeof e.path !== 'string' || !isAbsolute(e.path)
      || (e.status !== 'installed' && e.status !== 'declined')
      || typeof e.created_file !== 'boolean'
      || typeof e.updated_at !== 'string'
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
  const normalized: VoiceHintLedgerEntry = { ...entry, path: resolve(entry.path) };
  const rest = readVoiceHintLedger().filter((e) => !(e.harness === normalized.harness && sameLedgerPath(e.path, normalized.path)));
  writeVoiceHintLedger([...rest, normalized]);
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
  return prior?.created_file === true && !lstatSync(path).isSymbolicLink() && (stripped.trim() === '' || stripped === CURSOR_HEAD);
}

/** If voice-hint created an instruction file and all blocks have now been stripped, unlink the stray 0-byte file. */
export function unlinkEmptyOwnedFile(wasOwned: boolean, path: string, dryRun: boolean): void {
  if (!wasOwned || dryRun) return;
  try {
    if (lstatSync(path).isSymbolicLink()) return;
    const text = readFileSync(path, 'utf8');
    if (text.trim() === '' || text === CURSOR_HEAD) unlinkSync(path);
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw e;
  }
}

/** Secondary user-global targets across both ledgers (plus Codex's sibling AGENTS.md/AGENTS.override.md). Excludes OpenClaw (each workspace is independent). */
function secondaryGlobalPaths(ledger: VoiceHintLedgerEntry[], harness: string, keepPath: string, project: boolean): string[] {
  if (harness === 'openclaw' || project) return [];
  const seen = new Set<string>([canonicalizePath(keepPath)]);
  const out: string[] = [];
  const push = (p: string) => {
    if (isProjectSurface(harness, p)) return;
    const key = canonicalizePath(p);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  for (const e of ledger) if (e.harness === harness) push(e.path);
  for (const bf of readBrainFirstLedger()) if (bf.harness === harness) push(bf.path);
  if (harness === 'codex') {
    const sibling = basename(keepPath) === 'AGENTS.override.md' ? join(dirname(keepPath), 'AGENTS.md') : join(dirname(keepPath), 'AGENTS.override.md');
    const st = inspectVoiceHint(sibling).state;
    if (st === 'current' || st === 'stale' || st === 'damaged') push(sibling);
  }
  return out;
}

/**
 * Strip secondary user-global targets when opting out on harnesses whose
 * user-global target can move (e.g. Codex AGENTS.override.md). Matches
 * brain-first.ts:533 by excluding openclaw (each workspace is an independent
 * agent). Reports both failures and every stripped path truthfully.
 */
function stripOtherTargets(harness: string, keepPath: string, dryRun: boolean): { removed: string[]; failure: VoiceHintOutcome | null } {
  const paths = secondaryGlobalPaths(readVoiceHintLedger(), harness, keepPath, false);
  const actionable: string[] = [];
  for (const p of paths) {
    const inspected = inspectVoiceHint(p);
    if (inspected.state === 'damaged' || inspected.state === 'unreadable') {
      return {
        removed: [],
        failure: {
          harness, path: p, role: 'instruction file',
          decision: { value: 'declined', source: 'flag' }, action: 'preserve', state_before: inspected.state,
          detail: inspected.state === 'damaged'
            ? `the voice-hint markers in ${p} were hand-edited; remove the block by hand`
            : `${p} could not be read (${inspected.error ?? 'unreadable'}); nothing was changed`,
        },
      };
    }
    if (inspected.state === 'current' || inspected.state === 'stale' || priorVoiceHint(harness, p)?.status === 'installed') {
      actionable.push(p);
    }
  }
  const removed: string[] = [];
  for (const p of actionable) {
    const r = removeVoiceHintLocked({ harness, path: p, dryRun, recordDeclined: true });
    if (r.action === 'preserve') return { removed, failure: r };
    if (r.action === 'remove') removed.push(p);
  }
  return { removed, failure: null };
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
  let mutated = false;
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
      // A default decline with no prior record never strips an existing block placed by another brain or config dir.
      if (decision.source === 'default') {
        return out('skip', `voice-hint is off by default (${target.path} left unchanged)`);
      }
      let secondaryRemoved: string[] = [];
      if (!target.project) {
        const sec = stripOtherTargets(target.harness, target.path, opts.dryRun);
        if (sec.failure) return sec.failure;
        secondaryRemoved = sec.removed;
        if (secondaryRemoved.length > 0) mutated = true;
      }
      if (before.state === 'no_file' || before.state === 'absent') {
        if (prior?.status === 'installed') record('declined', false);
        if (secondaryRemoved.length > 0) {
          return out('remove', `voice-hint block from ${secondaryRemoved.join(', ')}; opt-out recorded`);
        }
        return out('skip', `no voice-hint block in ${target.path}; opt-out recorded`);
      }
      const existing = readFileSync(target.path, 'utf8');
      if (!opts.dryRun) {
        const stripped = removeBlock(m, existing).text;
        if (ownedEmptyFile(prior, target.path, stripped)) unlinkSync(target.path);
        else writeUnlessChanged(target.path, existing, false, stripped);
        mutated = true;
      }
      record('declined', false);
      const allRemoved = [target.path, ...secondaryRemoved].join(', ');
      return out('remove', `voice-hint block from ${allRemoved}; opt-out recorded`);
    }
    if (before.state === 'current') {
      record('installed', prior?.created_file === true);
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
      mutated = true;
    }
    record('installed', created || (prior?.created_file === true));
    return out('write', `voice-hint block ${before.state === 'stale' ? 'upgraded in' : created ? 'in new file' : 'appended to'} ${target.path}`);
  } catch (e) {
    return out('preserve', `${target.path} could not be updated (${e instanceof Error ? e.message : String(e)}); ${mutated ? 'check file and ledger state with gbrain doctor' : 'nothing else was changed'}`);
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
  const priorTarget = latestLedgerMatch(ledger, opts.harness, opts.target.path);
  if (!opts.remove && opts.voiceHint !== false && priorTarget?.status === 'installed' && !isVoiceHintCapableHarness(opts.harness)) {
    return voiceHintUnsupportedRefusal(opts.harness);
  }
  const checkPaths = [opts.target.path];
  if (opts.remove || opts.voiceHint === false) {
    checkPaths.push(...secondaryGlobalPaths(ledger, opts.harness, opts.target.path, opts.target.project));
  }
  for (const p of checkPaths) {
    const inspected = inspectVoiceHint(p);
    const prior = latestLedgerMatch(ledger, opts.harness, p);
    if (inspected.state === 'damaged') {
      const dec = opts.remove
        ? { value: 'declined' as const, source: 'flag' as const }
        : resolveVoiceHintDecision(opts.voiceHint, prior);
      return voiceHintDamagedRefusal({
        harness: opts.harness, path: p, role: opts.target.role,
        decision: dec, action: 'preserve', state_before: 'damaged',
        detail: `the voice-hint markers in ${p} were hand-edited (duplicate, orphan or out of order)`,
      });
    }
    if (inspected.state === 'unreadable' && (opts.voiceHint !== undefined || Boolean(prior))) {
      return voiceHintUnreadableRefusal(p, inspected.error ?? 'unreadable');
    }
  }
  return null;
}

/**
 * High-level setup helper: returns null on plain installs when voice-hint is
 * neither requested nor already recorded in this brain's ledger (guaranteeing
 * byte-identical plain-install output, JSON, and filesystem state).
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
        const priorTarget = latestLedgerMatch(ledger, opts.harness, opts.target.path);
        if (inspected.state === 'unreadable') {
          if (opts.remove && opts.voiceHint === undefined && !priorTarget) return null;
          return preserveErr(`${opts.target.path} could not be read (${inspected.error ?? 'unreadable'}); nothing was changed`, 'unreadable');
        }
        if (opts.remove) {
          // OpenClaw workspaces are independent agents (matching brain-first.ts:533), so --remove targets only opts.target.path.
          const paths = [opts.target.path, ...secondaryGlobalPaths(ledger, opts.harness, opts.target.path, opts.target.project)];
          for (const p of paths) {
            const st = inspectVoiceHint(p);
            const priorP = latestLedgerMatch(ledger, opts.harness, p);
            if (st.state === 'unreadable' && opts.voiceHint === undefined && !priorP) continue;
            if (st.state === 'damaged' || st.state === 'unreadable') {
              return {
                ...preserveErr(
                  st.state === 'damaged'
                    ? `the voice-hint markers in ${p} were hand-edited; remove the block by hand`
                    : `${p} could not be read (${st.error ?? 'unreadable'}); nothing was changed`,
                  st.state,
                ),
                path: p,
              };
            }
          }
          let last: VoiceHintOutcome | null = null;
          for (const p of paths) {
            const prior = latestLedgerMatch(ledger, opts.harness, p);
            const st = inspectVoiceHint(p).state;
            if (!prior && (st === 'no_file' || st === 'absent' || (st === 'unreadable' && opts.voiceHint === undefined))) continue;
            const r = removeVoiceHintLocked({ harness: opts.harness, path: p, dryRun: opts.dryRun });
            if (r.action === 'preserve') return r;
            if (r.action === 'remove' || !last) last = r;
          }
          return last;
        }
        const secondary = opts.voiceHint === false ? secondaryGlobalPaths(ledger, opts.harness, opts.target.path, opts.target.project) : [];
        const hasActionableSecondary = secondary.some((p) => {
          const st = inspectVoiceHint(p).state;
          return st === 'current' || st === 'stale' || st === 'damaged' || st === 'unreadable' || latestLedgerMatch(ledger, opts.harness, p)?.status === 'installed';
        });
        if (opts.voiceHint === false && !priorTarget && !hasActionableSecondary && (inspected.state === 'no_file' || inspected.state === 'absent')) {
          return {
            harness: opts.harness, path: opts.target.path, role: opts.target.role,
            decision: { value: 'declined', source: 'flag' }, action: 'skip', state_before: inspected.state,
            detail: `no voice-hint block in ${opts.target.path}`,
          };
        }
        const decision = resolveVoiceHintDecision(opts.voiceHint, priorTarget);
        if (decision.value === 'accepted' && !isVoiceHintCapableHarness(opts.harness)) {
          return preserveErr(voiceHintUnsupportedRefusal(opts.harness).message, inspected.state);
        }
        return syncVoiceHintLocked({ target: opts.target, decision, writer: `gbrain setup ${opts.harness}`, dryRun: opts.dryRun });
      },
      (why) => preserveErr(`${why}; ${opts.target.path} was left as it was`),
    );
  }

  // Plain install fast path: untouched installs never strip unknown blocks or touch any lockfile.
  let ledger: VoiceHintLedgerEntry[];
  try {
    ledger = readVoiceHintLedger();
  } catch (e) {
    return preserveErr(e instanceof Error ? e.message : String(e));
  }
  const prior = latestLedgerMatch(ledger, opts.harness, opts.target.path);
  if (prior?.status !== 'installed') return null;
  const inspected = inspectVoiceHint(opts.target.path);
  if (inspected.state === 'unreadable') {
    return preserveErr(`${opts.target.path} could not be read (${inspected.error ?? 'unreadable'}); nothing was changed`, 'unreadable');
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
  // Resolve canonical duplicates by updated_at (matching latestLedgerMatch; ties go to later index).
  const latestEntries = new Map<string, VoiceHintLedgerEntry>();
  for (const e of entries) {
    const key = `${e.harness}:${canonicalizePath(e.path)}`;
    const prev = latestEntries.get(key);
    if (!prev || (e.updated_at ?? '') >= (prev.updated_at ?? '')) {
      latestEntries.set(key, e);
    }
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
    const bf = isBrainFirstHarness(harness) ? latestLedgerMatch(readBrainFirstLedger(), harness, path) : undefined;
    const access = bf?.status === 'installed' ? bf.access : undefined;
    // Only pass --no-instructions when this exact surface declined brain-first or no brain-first block is present on disk.
    const bfOnDisk = bf?.status === 'installed' ? 'present' : inspectBrainFirst(path).state;
    const skipInstructions = (bf?.status === 'declined' && bfOnDisk !== 'current' && bfOnDisk !== 'stale') || (bf === undefined && (bfOnDisk === 'no_file' || bfOnDisk === 'absent'));
    const keepLiveInstructions = !skipInstructions && bf?.status !== 'installed' && (bfOnDisk === 'current' || bfOnDisk === 'stale');
    const refresh_argv = [
      'gbrain', 'setup', harness, '--instructions-only',
      ...(access?.kind === 'mcp' && access.server !== 'gbrain' ? ['--name', access.server] : []),
      ...(access?.kind === 'mcp' && access.surface ? ['--surface', access.surface] : []),
      ...(access?.kind === 'mcp' && access.serves === 'several' ? ['--serves', 'several'] : []),
      ...(skipInstructions ? ['--no-instructions'] : keepLiveInstructions ? ['--instructions'] : []),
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
    } else if (inspected.state === 'current' || inspected.state === 'stale' || (e.status === 'installed' && !capable)) {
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
