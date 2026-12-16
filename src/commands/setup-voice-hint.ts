/**
 * commands/setup-voice-hint.ts — filesystem splice/strip, locked ledger, and
 * doctor drift view for the optional, default-OFF ephemeral voice delivery
 * hint managed block (pure contract lives in src/core/setup/voice-hint-block.ts).
 */
import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteTextFile } from '../core/bootstrap/atomic-write.ts';
import { configDir } from '../core/config.ts';
import { blockPresent, probeBlock, removeBlock, spliceBlock } from '../core/managed-block.ts';
import {
  brainFirstTarget,
  CURSOR_HEAD,
  direntExists,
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
  voiceHintUnsupportedRefusal,
  type VoiceHintOutcome,
  type VoiceHintView,
  type VoiceHintViewState,
};

/** A voice-hint ledger that cannot be parsed: ownership is unknown, so nothing is silently dropped. */
export class VoiceHintLedgerUnreadable extends Error {
  constructor(readonly path: string, why: string) {
    super(`${path} is unreadable (${why}); ownership is unknown, so no voice-hint block was changed. Fix or restore ${path}, then re-run.`);
  }
}

export function voiceHintLedgerPath(): string {
  return join(configDir(), VOICE_HINT_LEDGER_FILE);
}

/** Recorded voice-hint decisions; returns [] only when no ledger file exists. Throws VoiceHintLedgerUnreadable on corrupt JSON. */
export function readVoiceHintLedger(): VoiceHintLedgerEntry[] {
  const path = voiceHintLedgerPath();
  if (!existsSync(path)) return [];
  const text = readFileSync(path, 'utf8');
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

export function inspectVoiceHint(path: string, expected?: string): { state: VoiceHintState; version?: number } {
  if (!existsSync(path)) return { state: 'no_file' };
  const probe = probeBlock(VOICE_HINT_MARKERS, readFileSync(path, 'utf8'));
  if (probe.state === 'absent') return { state: 'absent' };
  if (probe.state === 'damaged') return { state: 'damaged' };
  const body = probe.interior ?? '';
  const m = /<!-- gbrain voice-hint v(\d+)/.exec(body);
  const version = m ? Number(m[1]) : undefined;
  if (expected !== undefined) return { state: body === expected ? 'current' : 'stale', version };
  return { state: version === VOICE_HINT_VERSION ? 'current' : 'stale', version };
}

function stateForRefusal(path: string): VoiceHintState {
  try { return inspectVoiceHint(path).state; } catch { return 'absent'; }
}

function ownedEmptyFile(prior: VoiceHintLedgerEntry | undefined, path: string, stripped: string): boolean {
  return (prior?.created_file ?? false) && !lstatSync(path).isSymbolicLink() && (stripped.trim() === '' || stripped === CURSOR_HEAD);
}

function stripOtherTargets(harness: string, keepPath: string, dryRun: boolean, explicitWorkspace: boolean | undefined): void {
  if (explicitWorkspace && harness === 'openclaw') return;
  const others = readVoiceHintLedger().filter((e) =>
    e.harness === harness && !sameLedgerPath(e.path, keepPath) && e.status === 'installed' && !isProjectSurface(e.harness, e.path));
  for (const other of others) {
    removeVoiceHintLocked({ harness: other.harness, path: other.path, dryRun, recordDeclined: true });
  }
}

function syncVoiceHintLocked(opts: {
  target: BrainFirstTarget;
  decision: VoiceHintDecision;
  writer: string;
  dryRun: boolean;
  explicitWorkspace?: boolean;
}): VoiceHintOutcome {
  const { target, decision } = opts;
  const m = voiceHintMarkersFor(target.harness);
  const body = renderVoiceHintBlock(target.harness);
  const before = inspectVoiceHint(target.path, body);
  const out = (action: VoiceHintOutcome['action'], detail: string): VoiceHintOutcome =>
    ({ harness: target.harness, path: target.path, role: target.role, decision, action, state_before: before.state, detail });
  try {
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
      if (!target.project) stripOtherTargets(target.harness, target.path, opts.dryRun, opts.explicitWorkspace);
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
      const recorded = opts.decision.source === 'prior' || opts.decision.source === 'default';
      if (outermost && recorded) {
        try {
          return syncVoiceHintLocked({ ...opts, decision: resolveVoiceHintDecision(undefined, priorVoiceHint(opts.target.harness, opts.target.path)) });
        } catch (e) {
          return {
            harness: opts.target.harness, path: opts.target.path, role: opts.target.role,
            decision: opts.decision, action: 'preserve', state_before: stateForRefusal(opts.target.path),
            detail: e instanceof Error ? e.message : String(e),
          };
        }
      }
      return syncVoiceHintLocked(opts);
    },
    (why) => ({
      harness: opts.target.harness, path: opts.target.path, role: opts.target.role,
      decision: opts.decision, action: 'preserve', state_before: stateForRefusal(opts.target.path),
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

export function removeVoiceHint(opts: { harness: string; path: string; dryRun: boolean }): VoiceHintOutcome {
  return underInstructionLedgerLock(
    opts.dryRun,
    () => removeVoiceHintLocked(opts),
    (why) => ({
      harness: opts.harness, path: opts.path, role: 'instruction file',
      decision: { value: 'declined', source: 'flag' }, action: 'preserve',
      state_before: stateForRefusal(opts.path), detail: `${why}; ${opts.path} was left as it was`,
    }),
  );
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
  let ledger: VoiceHintLedgerEntry[];
  try {
    ledger = readVoiceHintLedger();
  } catch (e) {
    return {
      harness: opts.harness, path: opts.target.path, role: opts.target.role,
      decision: { value: opts.voiceHint === true ? 'accepted' : 'declined', source: 'flag' },
      action: 'preserve', state_before: stateForRefusal(opts.target.path),
      detail: e instanceof Error ? e.message : String(e),
    };
  }
  if (opts.remove) {
    const ledgerPaths = ledger
      .filter((e) => e.harness === opts.harness && (!opts.workspace || sameLedgerPath(e.path, opts.target.path)))
      .map((e) => e.path);
    const paths = [opts.target.path, ...ledgerPaths.filter((p) => !sameLedgerPath(p, opts.target.path))];
    let last: VoiceHintOutcome | null = null;
    for (const p of paths) {
      const prior = latestLedgerMatch(ledger, opts.harness, p);
      const state = stateForRefusal(p);
      if (!prior && (state === 'no_file' || state === 'absent')) continue;
      const r = removeVoiceHint({ harness: opts.harness, path: p, dryRun: opts.dryRun });
      if (r.action === 'preserve') return r;
      if (r.action === 'remove' || !last) last = r;
    }
    return last;
  }
  const prior = latestLedgerMatch(ledger, opts.harness, opts.target.path);
  const state = stateForRefusal(opts.target.path);
  const hasOtherInstalled = opts.voiceHint === false && ledger.some((e) =>
    e.harness === opts.harness && e.status === 'installed' && (!opts.workspace || sameLedgerPath(e.path, opts.target.path)));
  if (opts.voiceHint === undefined && prior?.status !== 'installed' && state !== 'current' && state !== 'stale' && state !== 'damaged') {
    return null;
  }
  if (opts.voiceHint === false && !prior && !hasOtherInstalled && (state === 'no_file' || state === 'absent')) {
    return {
      harness: opts.harness, path: opts.target.path, role: opts.target.role,
      decision: { value: 'declined', source: 'flag' }, action: 'skip', state_before: state,
      detail: `no voice-hint block in ${opts.target.path}`,
    };
  }
  const decision = resolveVoiceHintDecision(opts.voiceHint, prior);
  return syncVoiceHint({
    target: opts.target, decision, writer: `gbrain setup ${opts.harness}`,
    dryRun: opts.dryRun, explicitWorkspace: Boolean(opts.workspace),
  });
}

/**
 * Read-only view for `gbrain doctor --only harness_wiring`.
 * Returns `[]` when no voice-hint ledger exists and no tracked instruction
 * file holds a voice-hint marker (keeping plain-install doctor JSON
 * byte-for-byte unchanged).
 */
export function voiceHintViews(): VoiceHintView[] {
  const views: VoiceHintView[] = [];
  const seen = new Set<string>();
  const add = (harness: string, path: string, state: VoiceHintViewState, refreshOverride?: string) => {
    const key = `${harness}:${path}`;
    if (seen.has(key)) return;
    seen.add(key);
    const flag = state === 'orphan_present' ? '--no-voice-hint' : '--voice-hint';
    const refresh_argv = ['gbrain', 'setup', harness, '--instructions-only', flag, ...(harness === 'openclaw' ? ['--workspace', dirname(path)] : [])];
    views.push({ harness, path, state, refresh: refreshOverride ?? refresh_argv.join(' '), refresh_argv });
  };
  let entries: VoiceHintLedgerEntry[] = [];
  try {
    entries = readVoiceHintLedger();
  } catch (e) {
    add('voice-hint', voiceHintLedgerPath(), 'ledger_unreadable', e instanceof Error ? e.message : String(e));
  }
  for (const e of entries) {
    const live = e.harness === 'codex' && isBrainFirstHarness(e.harness) ? brainFirstTarget('codex') : undefined;
    const path = live && !('error' in live) && dirname(live.path) === dirname(e.path) ? live.path : e.path;
    const inspected = inspectVoiceHint(path, renderVoiceHintBlock(e.harness));
    if (e.status === 'installed') {
      const s: VoiceHintViewState = inspected.state === 'current' ? 'current'
        : inspected.state === 'stale' ? 'stale'
          : inspected.state === 'damaged' ? 'damaged' : 'missing';
      add(e.harness, path, s);
    } else if (inspected.state === 'damaged') {
      add(e.harness, path, 'damaged');
    } else if (inspected.state === 'current' || inspected.state === 'stale') {
      add(e.harness, path, 'orphan_present');
    }
  }
  for (const bf of readBrainFirstLedger()) {
    if (!existsSync(bf.path)) continue;
    let text = '';
    try { text = readFileSync(bf.path, 'utf8'); } catch { continue; }
    if (!blockPresent(VOICE_HINT_MARKERS, text)) continue;
    const inspected = inspectVoiceHint(bf.path, renderVoiceHintBlock(bf.harness));
    if (inspected.state === 'damaged') add(bf.harness, bf.path, 'damaged');
    else if (inspected.state === 'current' || inspected.state === 'stale') add(bf.harness, bf.path, 'orphan_present');
  }
  return views;
}
