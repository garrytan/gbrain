/**
 * `gbrain engine shadow seed`: copies the brain into the shadow's Rust store in short, capped, resumable pieces
 * (src/shadow/seed-pieces.ts). This file is the command: flags, the lifecycle lock, the disk check that runs before
 * anything is opened or deleted, `--restart` (a partial generation), `--reseed` (a finished one, moved aside, never
 * deleted), Ctrl-C, and the rendering of a finished seed or a typed stop (stderr ends with the fix; `--json` prints one
 * value). Nothing here writes to the brain database.
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { shellQuote } from '../core/agent-output.ts';
import { configDir } from '../core/config.ts';
import type { BrainEngine } from '../core/engine.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { exitCodeForCode } from '../core/error-catalogue.ts';
import type { RegistryCode } from '../core/error-registry.ts';
import type { RustEngineAddonLoad } from '../core/rust-engine/addon-loader.ts';
import { digestQuery, quoteIdent } from '../core/persistence/graduation-digest.ts';
import { LIFECYCLE_BUSY_FIX, lifecycleBusyMessage, takeLifecycleLock } from '../shadow/lifecycle-lock.ts';
import { readManagedStorage, storageLine } from '../shadow/managed-gate.ts';
import {
  checkRuntimeFloor, checkSeedDisk, diskFailureObject, diskRefusalLines, estimateLine, estimateSeedBytes, freeBytesFor, sqlstateOf,
  SKIP_DISK_CHECK_FLAG, type FreeBytesResult, type SeedCountFailure, type SeedEstimate, type SeedRelationSizing,
} from '../shadow/seed-disk.ts';
import {
  partialSeedStatus, PGLITE_NO_CAP_WARNING, PGLITE_WARN_ROWS, runPieceSeed, SEED_IMPORT_CALL_ROWS, SEED_PIECE_DEADLINE_MS, SEED_PIECE_MAX_BYTES,
  SeedStop, type PieceSeedRecord, type PieceTarget,
} from '../shadow/seed-pieces.ts';
import { readSeedIncomplete, readSeedProgress, removeSeedIncomplete, removeSeedProgress, seedIncompletePath, seedPartialView, seedProgressPath, writeSeedIncomplete } from '../shadow/seed-progress.ts';
import { lockOwnerOnlyMarks, ownerOnlyMarksPresent } from '../shadow/read-pool.ts';
import { DEFAULT_SEED_BUDGET_MS, MAX_SEED_BATCH_ROWS, ownerOnlyMarksUnreadable, parseSeedBudgetMs, readSeedRecord, SEED_BUDGET_ENV, seedRecordPath } from '../shadow/seed.ts';
import { finishedSeedState } from '../shadow/status-document.ts';
import { readShadowState } from '../shadow/state.ts';

export type SeedStore = PieceTarget & { close(): Promise<void> };

export interface SeedCommandDeps {
  openPrimary: () => Promise<BrainEngine>;
  loadAddon: () => Promise<RustEngineAddonLoad>;
  openStore: (addon: object, storePath: string) => Promise<SeedStore>;
  out: (line: string) => void;
  err: (line: string) => void;
  now: () => Date;
  /** The free space of a path (default statfs); a test seam for the disk check and the floor between pieces. */
  freeBytes?: (path: string) => FreeBytesResult;
  /** Subscribes to Ctrl-C and SIGTERM (default `process`); returns the unsubscribe. */
  onSignal?: (handler: () => void) => () => void;
  /** Ends the process at once (default `process.exit`): the second Ctrl-C, or the 30-second grace. */
  exit?: (code: number) => void;
  /** Test seam: the piece deadline, the faults and the default import call size of the piece seed. */
  /** Test seam: `afterMarksCheck` runs inside `--restart`'s marks transaction, after the check passed and before the store is renamed away. */
  restartFaults?: RestartFaults;
  pieceOptions?: Partial<Pick<Parameters<typeof runPieceSeed>[2], 'pieceDeadlineMs' | 'faults' | 'clock' | 'importCallRows'>>;
}

export class SeedUsageError extends Error {}

export interface SeedArgs {
  json: boolean;
  reseed: boolean;
  yes: boolean;
  restart: boolean;
  skipDiskCheck: boolean;
  budgetMs: number | null;
  budgetSource: 'flag' | typeof SEED_BUDGET_ENV | 'default';
  /** Rows per import call from `--batch-rows`; null means the piece seed's default calls (up to 10000 rows or 16 MiB). */
  batchRows: number | null;
}

/** Flags of other shadow commands, named back when given to `seed`; any other unknown token is reported by position only. */
const KNOWN_FLAGS = new Set(['--plan', '--expect', '--sample-rate', '--write-sample-rate', '--queue-bound', '--delete', '--full', '--import', '--backup', '--evals', '--brain']);
const SEED_FLAGS = '--json, --restart, --reseed [--yes], --skip-disk-check, --budget-minutes <n|none>, --batch-rows <n>';
const BUDGET_USAGE = 'must be a number of minutes (decimals allowed), or 0 or none for no limit';
/** After the first Ctrl-C, the import call in flight gets this long to finish before the process exits. */
export const SEED_INTERRUPT_GRACE_MS = 30_000;

/** `seed`'s flags. `--budget-minutes` wins over GBRAIN_SHADOW_SEED_BUDGET_MINUTES. No raw value is ever echoed. */
export function parseSeedArgs(args: string[], env: Record<string, string | undefined>): SeedArgs {
  const o: SeedArgs = { json: false, reseed: false, yes: false, restart: false, skipDiskCheck: false, budgetMs: DEFAULT_SEED_BUDGET_MS, budgetSource: 'default', batchRows: null };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = (): string => {
      const v = args[++i];
      if (v === undefined || v.startsWith('--')) throw new SeedUsageError(`${a} needs a value`);
      return v;
    };
    if (a === '--json') o.json = true;
    else if (a === '--reseed') o.reseed = true;
    else if (a === '--yes') o.yes = true;
    else if (a === '--restart') o.restart = true;
    else if (a === SKIP_DISK_CHECK_FLAG) o.skipDiskCheck = true;
    else if (a === '--budget-minutes') {
      const ms = parseSeedBudgetMs(value());
      if (ms === undefined) throw new SeedUsageError(`--budget-minutes ${BUDGET_USAGE}`);
      o.budgetMs = ms;
      o.budgetSource = 'flag';
    } else if (a === '--batch-rows') {
      const raw = value();
      const n = Number(raw);
      if (!/^\d+$/.test(raw) || n < 1 || n > MAX_SEED_BATCH_ROWS) throw new SeedUsageError(`--batch-rows must be a whole number from 1 to ${MAX_SEED_BATCH_ROWS}`);
      o.batchRows = n;
    } else {
      const named = KNOWN_FLAGS.has(a) ? ` (${a})` : '';
      throw new SeedUsageError(`argument ${i + 1}${named} is not a flag of engine shadow seed; its flags are ${SEED_FLAGS}`);
    }
  }
  if (o.yes && !o.reseed) throw new SeedUsageError('--yes goes with --reseed only');
  if (o.reseed && o.restart) throw new SeedUsageError('--reseed and --restart do not go together: --restart clears a partial seed, --reseed replaces a finished one');
  const envBudget = env[SEED_BUDGET_ENV];
  if (o.budgetSource === 'default' && envBudget !== undefined && envBudget.trim() !== '') {
    const ms = parseSeedBudgetMs(envBudget);
    if (ms === undefined) throw new SeedUsageError(`${SEED_BUDGET_ENV} ${BUDGET_USAGE}; its value was not used`);
    o.budgetMs = ms;
    o.budgetSource = SEED_BUDGET_ENV;
  }
  return o;
}

interface Brain { key: string; dir: string; engine: string }

/** One typed refusal of the seed: stderr text ending with the fix, or with --json one envelope carrying the `seed` failure. */
type SeedRefusalReason = 'shadow_running' | 'restart_finished' | 'already_seeded' | 'reseed_interrupted' | 'nothing_to_reseed' | 'brain_unavailable' | 'addon_unavailable' | 'reseed_refused' | 'restart_refused';

interface Failure {
  code: RegistryCode;
  reason: string | null;
  message: string;
  fix: string;
  facts?: string[];
  detail?: Record<string, unknown>;
  effects: { confirmed: string[]; unknown: string[] };
}

class SeedRun {
  readonly warnings: string[] = [];
  serverVersion: string | null = null;
  addonBuild: string | null = null;

  /** Real milliseconds since the command began: the budget covers its sizing and disk check, not only the copy. */
  private readonly entered = performance.now();

  /** The last line this run printed to stderr: the message of a plain refusal in `--json`. */
  private lastErr = '';

  constructor(private readonly brain: Brain, private readonly a: SeedArgs, private readonly deps: SeedCommandDeps) {}

  private err(line: string): void {
    this.lastErr = line;
    this.deps.err(line);
  }

  /**
   * A refusal that already printed its one stderr line: in `--json` it also writes the same envelope a typed stop does, so
   * automation reads the reason and the next step instead of an empty stdout. Exit code 1.
   */
  private refuse(reason: SeedRefusalReason, fix: string, detail: Record<string, unknown> = {}, confirmed: string[] = ['nothing was changed'], unknown: string[] = []): number {
    if (this.a.json) {
      const message = this.lastErr.replace(/^engine shadow: /, '').replace(/ Nothing was written\.$/, '');
      this.deps.out(JSON.stringify({ ok: false, error: { code: 'seed_refused', reason, message, suggestion: fix }, seed: this.envelope({ code: 'seed_refused', reason, message, fix, detail, effects: { confirmed, unknown } }) }, null, 2));
    }
    return 1;
  }

  private spentMs(): number { return performance.now() - this.entered; }

  /** Stops with `seed_budget` when the budget is already used up (a count of the brain can take 30 s per relation). */
  private budgetDue(relation: string): void {
    if (this.a.budgetMs === null || this.spentMs() < this.a.budgetMs) return;
    throw new SeedStop('seed_budget', `the seed reached its ${Number((this.a.budgetMs / 60_000).toFixed(2))}-minute budget while sizing ${relation}; every run sizes the brain first, so no run with this budget can copy a row`,
      'The budget ended before the brain was sized. Raise the budget (--budget-minutes <n>), then run gbrain engine shadow seed again.',
      { phase: 'sizing', relation, budget_ms: this.a.budgetMs }, 'no_progress');
  }

  private get storePath(): string { return join(this.brain.dir, 'store'); }
  private free(path: string): FreeBytesResult { return (this.deps.freeBytes ?? freeBytesFor)(path); }

  warn(line: string): void {
    this.warnings.push(line);
    // stderr in both modes: --json keeps stdout for the one envelope, and the warning also rides in `warnings`.
    this.deps.err(`engine shadow: warning: ${line}`);
  }

  /** The `seed` object of a failure envelope. */
  private envelope(f: Failure) {
    const partial = partialSeedStatus(this.brain.dir);
    return {
      code: f.code, reason: f.reason, message: f.message, fix: f.fix,
      phase: null, relation: null, read_rows: null, attempts: null, ...f.detail,
      import_batch_rows: this.a.batchRows ?? SEED_IMPORT_CALL_ROWS, byte_cap: SEED_PIECE_MAX_BYTES, time_cap_ms: SEED_PIECE_DEADLINE_MS,
      last_checkpoint: partial.kind === 'partial' ? partial.summary.last_progress : null,
      progress: partial.kind === 'partial' ? partial.summary : null,
      engine: this.brain.engine, server_version: this.serverVersion, addon_build: this.addonBuild,
      budget_ms: this.a.budgetMs, budget_source: this.a.budgetSource, effects: f.effects, warnings: this.warnings,
    };
  }

  /** Prints a refusal and returns its exit code (the registered code's). */
  fail(f: Failure): number {
    const exitCode = f.code === 'seed_interrupted' ? 130 : exitCodeForCode(f.code, f.reason ?? undefined);
    const partial = partialSeedStatus(this.brain.dir);
    const seed = this.envelope(f);
    if (this.a.json) {
      this.deps.out(JSON.stringify({ ok: false, error: { code: f.code, reason: f.reason, message: f.message, suggestion: f.fix }, seed }, null, 2));
    }
    this.deps.err(`engine shadow: ${f.code}${f.reason ? ` (${f.reason})` : ''}: ${f.message}.`);
    if (partial.kind === 'partial') {
      const s = partial.summary;
      this.deps.err(`  progress: ${s.tables_done}/${s.tables} tables, ${s.rows_copied} rows copied, last checkpoint ${s.last_progress}`);
    }
    for (const line of f.facts ?? []) this.deps.err(`  ${line}`);
    this.deps.err(`Fix: ${f.fix}`);
    return exitCode;
  }

  stopFailure(e: SeedStop): number {
    const unknown = e.code === 'seed_piece_timeout' && e.reason === 'cancel_unconfirmed' ? ['the last piece transaction may still be open on the brain server'] : [];
    return this.fail({
      code: e.code as RegistryCode, reason: e.reason ?? null, message: e.message, fix: e.fix,
      detail: { ...e.detail }, effects: { confirmed: ['nothing in the brain changed', 'the progress file holds every committed import call'], unknown },
    });
  }

  /** An unexpected error: its raw text goes to a private trace file, never to a terminal or --json. */
  unexpected(e: unknown): number {
    const trace = randomBytes(6).toString('hex');
    let kept = false;
    try {
      mkdirSync(this.brain.dir, { recursive: true, mode: 0o700 });
      appendFileSync(join(this.brain.dir, 'seed-error-traces.jsonl'), JSON.stringify({ trace, at: this.deps.now().toISOString(), raw: String(e instanceof Error ? e.stack ?? e.message : e).slice(0, 4000) }) + '\n', { mode: 0o600 });
      kept = true;
    } catch { /* the code and trace id still stand */ }
    const c = (e as { code?: unknown } | null)?.code;
    const code = typeof c === 'string' && /^[a-z0-9_]{1,64}$/i.test(c) ? c : 'error';
    return this.fail({
      code: 'seed_checkpoint_failed', reason: null, message: `the seed stopped on an unexpected error (${code})${kept ? `; its text is kept as trace ${trace} in seed-error-traces.jsonl in the shadow directory` : ''}`,
      fix: `Run ${shellQuote(['gbrain', 'engine', 'shadow', 'seed'])} again: it resumes from the last checkpoint. If it stops the same way, report it with the trace id.`,
      detail: { error_code: code, trace: kept ? trace : null }, effects: { confirmed: ['nothing in the brain changed'], unknown: ['whether the last import call committed (the next run settles it)'] },
    });
  }

  async run(): Promise<number> {
    const lock = takeLifecycleLock(this.brain.dir, this.a.reseed ? 'reseed' : this.a.restart ? 'restart' : 'seed', this.deps.now());
    if (!lock.ok) {
      return this.fail({ code: 'seed_busy', reason: 'held', message: lifecycleBusyMessage(lock.holder), fix: LIFECYCLE_BUSY_FIX, effects: { confirmed: ['nothing was changed'], unknown: [] } });
    }
    try {
      return await this.locked();
    } catch (e) {
      // estimate, retire, restart and store-open errors land here: same typed or traced exit as the copy.
      return e instanceof SeedStop ? this.stopFailure(e) : this.unexpected(e);
    } finally {
      lock.release();
    }
  }

  private async locked(): Promise<number> {
    const { dir } = this.brain;
    const finished = existsSync(seedRecordPath(dir));
    const record = readSeedRecord(dir);
    if (readShadowState(dir)?.enabled) {
      this.err('engine shadow: stop shadow mode first (gbrain engine shadow stop): its child holds the Rust store. Nothing was written.');
      return this.refuse('shadow_running', 'Run gbrain engine shadow stop, then run the seed again.');
    }
    if (this.a.restart && finished) {
      this.err(`engine shadow: --restart only clears a partial store that a stopped seed left; this seed finished (seed.json exists). To replace it, run gbrain engine shadow seed --reseed (a preview).`);
      return this.refuse('restart_finished', 'To replace a finished seed, run gbrain engine shadow seed --reseed (a preview).');
    }
    if (finished && !this.a.reseed) {
      this.err(`engine shadow: already seeded${record ? ` (${record.seed_id}, finished ${record.finished_at})` : ''}. To replace this seed, run gbrain engine shadow seed --reseed (a preview; it moves the old store aside and deletes nothing). Nothing was written.`);
      return this.refuse('already_seeded', 'To replace this seed, run gbrain engine shadow seed --reseed (a preview; it moves the old store aside and deletes nothing).', { seed_id: record?.seed_id ?? null, finished_at: record?.finished_at ?? null });
    }
    const retiring = finished ? null : this.interruptedRetirement();
    if (retiring && !this.a.reseed) {
      this.err('engine shadow: an earlier --reseed --yes stopped after it moved seed.json and before it moved the store, so the store here is the old seed. Run gbrain engine shadow seed --reseed --yes to finish moving it aside and seed again. Nothing was written.');
      return this.refuse('reseed_interrupted', 'Run gbrain engine shadow seed --reseed --yes to finish moving the old store aside and seed again.');
    }
    if (this.a.reseed && !finished && !retiring) {
      this.err('engine shadow: --reseed replaces a finished seed, and there is none. Run gbrain engine shadow seed (it resumes a partial seed). Nothing was written.');
      return this.refuse('nothing_to_reseed', 'Run gbrain engine shadow seed: it resumes a partial seed.');
    }
    if (this.a.reseed && !this.a.yes) return this.reseedPreview();
    let primary: BrainEngine;
    try {
      primary = await this.deps.openPrimary();
    } catch (e) {
      const code = (e as { code?: unknown } | null)?.code;
      this.err(`engine shadow: could not open the brain (${typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'open_failed'}). ${code === 'pglite_busy' ? 'Stop `gbrain serve` and any other process holding this brain, then run the command again. ' : ''}Nothing was written.`);
      return this.refuse('brain_unavailable', code === 'pglite_busy' ? 'Stop gbrain serve and any other process holding this brain, then run the command again.' : 'Check that the brain opens (gbrain doctor), then run the command again.', { error_code: typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'open_failed' });
    }
    try {
      return await this.withPrimary(primary);
    } finally {
      await primary.disconnect().catch(() => undefined);
    }
  }

  private reseedPreview(): number {
    const plan = {
      moves: ['store', 'seed.json'].map(f => join(this.brain.dir, f)),
      to: join(this.brain.dir, 'retired', '<timestamp>'),
      keeps: 'the ledger, reconcile records, reports and drills',
      then: 'seeds a fresh generation; the disk check covers the whole new store, because the retired one stays on disk',
    };
    if (this.a.json) this.deps.out(JSON.stringify({ reseed_plan: plan, confirm: 'gbrain engine shadow seed --reseed --yes' }, null, 2));
    else {
      this.deps.out(`Reseed plan for brain ${this.brain.key}:`);
      this.deps.out(`  moves ${plan.moves.join(' and ')} to ${plan.to}/ (nothing is deleted; ${plan.keeps} stay where they are)`);
      this.deps.out(`  then ${plan.then}`);
      this.deps.out('To go ahead: gbrain engine shadow seed --reseed --yes');
    }
    return 3;
  }

  private async withPrimary(primary: BrainEngine): Promise<number> {
    const load = await this.deps.loadAddon();
    if (!load.ok) {
      this.err(`engine shadow: ${load.code} (${load.reason}): ${addonRefusalText(load.reason)} Nothing was written.`);
      return this.refuse('addon_unavailable', addonRefusalText(load.reason), { addon_code: load.code, addon_reason: load.reason });
    }
    this.addonBuild = typeof (load.addon as { engineBuild?: unknown }).engineBuild === 'string' ? (load.addon as { engineBuild: string }).engineBuild : 'unknown';
    mkdirSync(this.brain.dir, { recursive: true, mode: 0o700 });
    if (hasCapability(primary, 'postgres_admin')) {
      try {
        const [row] = await primary.executeRaw<{ v: string }>(`SELECT current_setting('server_version_num') AS v`);
        this.serverVersion = row?.v ?? null;
      } catch (e) { // silent-read-ok: the version only shapes the start line; the preflight reads it again and stops on a failure
        rethrowCapabilityRefusal(e);
      }
    }
    // The disk check runs before anything is opened or deleted.
    const sized = await this.estimate(primary, load.addon);
    if (sized.rows > PGLITE_WARN_ROWS && !hasCapability(primary, 'postgres_admin')) this.warn(PGLITE_NO_CAP_WARNING);
    if (!this.a.json) this.err(`engine shadow: ${estimateLine(sized.estimate)}`);
    const check = checkSeedDisk({ estimate: sized.estimate, free: this.free(this.storePath), skipDiskCheck: this.a.skipDiskCheck });
    if (check.status !== 'ok') return this.diskFailure(check, sized.estimate);
    if (check.skipped) this.warn(`${SKIP_DISK_CHECK_FLAG}: the disk check was skipped on request; the 1 GiB floor between pieces still applies`);
    if (this.a.reseed && !(await this.retireFinished(load.addon, existsSync(seedRecordPath(this.brain.dir)) ? null : this.interruptedRetirement()))) return this.refuse('reseed_refused', 'Read the message, fix what it names, then run gbrain engine shadow seed --reseed --yes again.');
    if (this.a.restart) {
      // Before the partial store goes: a login that cannot read every owner-only mark would only fail the seed again at its
      // preflight, after the progress that took hours was deleted.
      if (await ownerOnlyMarksUnreadable(q => primary.executeRaw(q, []))) throw restartMarksUnreadable();
      // The check above can go stale while the store opens, so clearPartialStore runs it again, under the marks lock, in
      // the transaction that holds through the rename. Then it checks once more in a fresh transaction before it deletes
      // what it moved aside: a role revoked in between is not blocked by the lock.
      const guard = restartMarksGuard(primary, this.deps.restartFaults);
      const report: ClearReport = { store: 'kept', progress: 'kept', left: [] };
      const cleared = await clearPartialStore(this.brain.dir, load.addon, this.deps.openStore, l => this.err(l), guard.guarded, guard.verify, report);
      // The deletion stood but a later step failed: say what was really removed, and send the caller to the plain seed (a
      // second --restart would find no store to restart).
      if (cleared === 'removed_then_failed') {
        const o = restartOutcome(report, seedProgressPath(this.brain.dir));
        return this.refuse('restart_refused', o.fix, { store_removed: report.store === 'removed' }, o.confirmed, o.unknown);
      }
      if (cleared === 'stranded') return this.refuse('restart_refused', `Move ${report.left.join(' and ')} back to where it came from (see the message above), then run gbrain engine shadow seed --restart again.`, { store_removed: false }, ['nothing was deleted'], report.left.map(p => `moved aside and not put back: ${p}`));
      if (cleared === 'refused') return this.refuse('restart_refused', 'Read the message, fix what it names, then run gbrain engine shadow seed --restart again.');
      const stuck = removeStaleProgress(this.brain.dir);
      if (stuck.length) {
        this.err(`engine shadow: --restart could not remove ${stuck.join(' and ')}, and a seed would stop on it. Delete it yourself, then run gbrain engine shadow seed --restart again.`);
        return this.refuse('restart_refused', `Delete ${stuck.join(' and ')} yourself, then run gbrain engine shadow seed --restart again.`, { store_removed: false }, ['nothing else was changed'], stuck.map(p => `${p} could not be removed`));
      }
    }
    let store: SeedStore;
    try {
      store = await this.deps.openStore(load.addon, this.storePath);
    } catch (e) {
      if ((e as { code?: unknown }).code === 'rust_store_locked') {
        this.err('engine shadow: stop shadow mode first (gbrain engine shadow stop, then wait 30 seconds): another process holds the Rust store. Nothing was written.');
        return this.refuse('shadow_running', 'Run gbrain engine shadow stop, wait 30 seconds, then run the seed again.');
      }
      throw e;
    }
    try {
      return await this.copy(primary, store, load.addon);
    } finally {
      // silent-read-ok: a failed close must not replace the copy's own result; the next open of the store settles it
      await store.close().catch((e: unknown) => { rethrowCapabilityRefusal(e); });
    }
  }

  private async copy(primary: BrainEngine, store: SeedStore, addon: object): Promise<number> {
    const storage = await readManagedStorage(primary, this.deps.now());
    const abort = new AbortController();
    let signals = 0;
    let grace: ReturnType<typeof setTimeout> | null = null;
    const exit = this.deps.exit ?? ((code: number) => process.exit(code));
    const unsubscribe = (this.deps.onSignal ?? defaultOnSignal)(() => {
      signals += 1;
      if (signals > 1) { exit(130); return; }
      this.err(`engine shadow: stopping at the next checkpoint (Ctrl-C again to quit at once; the next run settles an unfinished import call).`);
      abort.abort();
      grace = setTimeout(() => exit(130), SEED_INTERRUPT_GRACE_MS);
      (grace as { unref?: () => void }).unref?.();
    });
    if (!this.a.json) {
      const budget = this.a.budgetMs === null ? 'no time limit' : `a ${Number((this.a.budgetMs / 60_000).toFixed(2))}-minute budget`;
      const cap = hasCapability(primary, 'postgres_admin') ? 'each read capped under 60 s' : 'each read sized to about 15 s (PGLite has no hard cap)';
      this.err(`engine shadow: seeding in short pieces (${cap}) with ${budget}; a stop resumes from its last checkpoint.`);
    }
    const shown = new Map<string, number>();
    let lastLine = 0;
    try {
      const { record, path, resumed } = await runPieceSeed(primary, store, {
        dir: this.brain.dir, storePath: this.storePath, brain: this.brain.key, primaryEngine: this.brain.engine, storage,
        addonBuild: this.addonBuild ?? 'unknown', ...(this.a.batchRows === null ? {} : { batchRows: this.a.batchRows }), budgetMs: this.a.budgetMs, budgetSpentMs: this.spentMs(), now: this.deps.now, signal: abort.signal,
        diskFloor: () => this.floor(),
        scratchStore: () => this.scratch(addon),
        ...this.deps.pieceOptions,
        onEvent: ev => {
          if (ev.kind === 'gap_probe') {
            const held = ev.detail ? ev.detail.split(',') : [];
            const unknown = ev.unknown ?? [];
            if (held.length || unknown.length) {
              const named = [...held.map(t => `${t} (has rows)`), ...unknown.map(t => `${t} (unknown)`)].join(', ');
              this.warn(`gap tables the store cannot copy yet: ${named}. This brain can be shadowed, but not swapped while those rows exist; the seed goes on.`);
            }
          }
          if (this.a.json) return;
          if (ev.kind === 'resume') this.err(`engine shadow: resuming a partial seed (${ev.detail} tables done).`);
          if (ev.kind === 'settled') this.err(`  settled an unfinished import call of ${ev.relation} (${ev.detail})`);
          if (ev.kind === 'piece' && ev.relation) {
            const n = (shown.get(ev.relation) ?? 0) + (ev.rows ?? 0);
            shown.set(ev.relation, n);
            const t = Date.now();
            if (t - lastLine >= 10_000) { lastLine = t; this.err(`  seeding ${ev.relation}: ${n} rows this run`); }
          }
        },
      });
      if (this.a.json) this.deps.out(JSON.stringify({ ...record, resumed, warnings: this.warnings }, null, 2));
      else renderPieceSeed(record, path, resumed, this.deps.out);
      return 0;
    } catch (e) {
      if (e instanceof SeedStop) return this.stopFailure(e);
      return this.unexpected(e);
    } finally {
      unsubscribe();
      if (grace) clearTimeout(grace);
    }
  }

  private floor(): void {
    const c = checkRuntimeFloor(this.free(this.storePath));
    if (c.status === 'ok') return;
    const lines = diskRefusalLines(c, { path: this.storePath, gbrainHome: configDir() });
    throw new SeedStop(c.status === 'short' ? 'seed_disk_short' : 'seed_disk_unknown', lines[2] ?? 'the free space fell below the 1 GiB floor',
      `${lines[0]} ${lines[1]}`, { phase: 'copying' }, c.status === 'short' ? 'runtime_floor' : c.cause);
  }

  private async scratch(addon: object): Promise<SeedStore> {
    const tmp = mkdtempSync(join(this.brain.dir, '.seed-scratch-'));
    const s = await this.deps.openStore(addon, join(tmp, 'store'));
    return { ...s, close: async () => { try { await s.close(); } finally { rmSync(tmp, { recursive: true, force: true }); } } };
  }

  private diskFailure(check: Exclude<ReturnType<typeof checkSeedDisk>, { status: 'ok' }>, estimate: SeedEstimate): number {
    const ctx = { path: this.storePath, gbrainHome: configDir(), estimate };
    const lines = diskRefusalLines(check, ctx);
    const obj = diskFailureObject(check, ctx)!;
    return this.fail({
      code: obj.code as RegistryCode, reason: String(obj.reason), message: check.status === 'short' ? 'the volume that holds the shadow store has too little free space for the estimated store' : 'the seed could not tell whether the disk is big enough',
      fix: `${lines[0]} ${lines[1]}`, facts: lines.slice(2), detail: { phase: 'admission', disk: obj },
      effects: { confirmed: ['nothing was opened, moved or deleted'], unknown: [] },
    });
  }

  /** The row counts and embedding size the disk check needs, read from the brain; the plan comes from a throwaway store. */
  private async estimate(primary: BrainEngine, addon: object): Promise<{ estimate: SeedEstimate; rows: number }> {
    const tmp = mkdtempSync(join(this.brain.dir, '.seed-plan-'));
    let tables: string[];
    try {
      const probe = await this.deps.openStore(addon, join(tmp, 'store'));
      try { tables = (await probe.seedPlan()).relations.map(r => r.relation); } finally { await probe.close().catch(() => undefined); }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
    const copied = this.a.restart || this.a.reseed ? null : copiedRows(this.brain.dir);
    const relations: SeedRelationSizing[] = [];
    let countFailure: SeedCountFailure | null = null;
    const pg = hasCapability(primary, 'postgres_admin');
    const present = new Map<string, number>();
    try {
      const rows = await primary.executeRaw<{ relname: string; n: number | string }>(pg
        ? `SELECT c.relname, c.reltuples::float8 AS n FROM pg_class c WHERE c.relkind IN ('r', 'p') AND c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1::text[])`
        : `SELECT c.relname, -1::float8 AS n FROM pg_class c WHERE c.relkind IN ('r', 'p') AND c.relnamespace = current_schema()::regnamespace AND c.relname = ANY($1::text[])`, [tables]);
      for (const r of rows) present.set(r.relname, Number(r.n));
    } catch (e) {
      rethrowCapabilityRefusal(e);
      countFailure = { cause: 'count_sqlstate', detail: sqlstateOf(e) ?? undefined };
    }
    for (const relation of tables) {
      if (countFailure) break;
      if (!present.has(relation)) continue;
      this.budgetDue(relation);
      const done = copied?.get(relation);
      const reltuples = present.get(relation)!;
      if (pg && reltuples >= 0) {
        const left = rowsLeft(reltuples, done);
        relations.push({ relation, reltuples, ...(left !== undefined ? { remainingRows: left } : {}) });
        continue;
      }
      try {
        const n = await countRows(primary, relation, this.a.budgetMs === null ? 30_000 : Math.max(1_000, Math.min(30_000, Math.ceil(this.a.budgetMs - this.spentMs()))));
        const left = rowsLeft(n, done);
        relations.push({ relation, cappedCount: n, ...(left !== undefined ? { remainingRows: left } : {}) });
      } catch (e) {
        rethrowCapabilityRefusal(e);
        this.budgetDue(relation); // a count cut short by the budget is the budget's stop, not an unknown size
        const state = sqlstateOf(e);
        countFailure = state === '57014' ? { cause: 'count_timeout', relation } : { cause: 'count_sqlstate', relation, detail: state ?? undefined };
      }
    }
    let dims: number | null = null;
    try {
      const [row] = await primary.executeRaw<{ value: string }>(`SELECT value FROM config WHERE key = 'embedding_dimensions'`);
      const n = row ? Number(String(row.value).replace(/"/g, '')) : Number.NaN;
      dims = Number.isInteger(n) && n >= 0 ? n : null;
    } catch (e) { // silent-read-ok: unknown dimensions mark the estimate unresolved (embedding_dimensions), never a smaller size
      rethrowCapabilityRefusal(e);
      dims = null;
    }
    const estimate = estimateSeedBytes({ relations, embeddingDimensions: dims, countFailure });
    return { estimate, rows: estimate.relations.reduce((a, r) => a + r.remaining_rows, 0) };
  }

  /** The `retired/` directory an interrupted `--reseed --yes` was filling, read from its generation marker; null when there is none. */
  private interruptedRetirement(): string | null {
    const marker = readSeedIncomplete(this.brain.dir);
    return marker && marker !== 'damaged' && marker.retiring ? marker.retiring : null;
  }

  /**
   * `--reseed --yes`: seed.json, the finished store and any progress file or marker move to `retired/<timestamp>/`, holding
   * the store's lock; nothing is deleted. A generation marker naming that directory is written before seed.json moves, so
   * a stop between the moves reads as a partial seed (`start` refuses it, a rerun of `--reseed --yes` finishes the move
   * into the same directory) instead of a store with no completion record.
   */
  private async retireFinished(addon: object, resume: string | null): Promise<boolean> {
    const { dir } = this.brain;
    const name = resume ?? this.deps.now().toISOString().replace(/[:.]/g, '-');
    const to = join(dir, 'retired', name);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    const begin = (): void => {
      if (resume) return;
      // A marker left beside a finished seed.json belongs to the generation being retired.
      if (existsSync(seedIncompletePath(dir))) renameSync(seedIncompletePath(dir), join(to, 'seed-incomplete.before-reseed.json'));
      writeSeedIncomplete(dir, { version: 1, seed_id: 'reseed', started_at: this.deps.now().toISOString(), retiring: name });
    };
    if (existsSync(this.storePath)) {
      if (lstatSync(this.storePath).isSymbolicLink()) {
        this.err('engine shadow: --reseed moved nothing: the Rust store path is a symbolic link. Move the link aside yourself, then run --reseed --yes again.');
        return false;
      }
      let probe: SeedStore;
      try {
        probe = await this.deps.openStore(addon, this.storePath);
      } catch (e) {
        const code = (e as { code?: unknown } | null)?.code;
        this.err(code === 'rust_store_locked'
          ? 'engine shadow: --reseed moved nothing: another process holds the Rust store (stop shadow mode and wait 30 seconds, or let a reconcile or drill finish, then run it again).'
          : `engine shadow: --reseed moved nothing: the Rust store did not open (${typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'open_failed'}).`);
        return false;
      }
      try {
        if (readShadowState(dir)?.enabled) {
          this.err('engine shadow: --reseed moved nothing: shadow mode was turned on while it waited. Stop it first (gbrain engine shadow stop).');
          return false;
        }
        begin();
        // seed.json first: a stop between the two moves leaves a store with no completion record, and the marker above says so.
        if (existsSync(seedRecordPath(dir))) renameSync(seedRecordPath(dir), join(to, 'seed.json'));
        renameSync(this.storePath, join(to, 'store'));
      } finally {
        await probe.close().catch(() => undefined);
      }
    } else if (existsSync(seedRecordPath(dir))) {
      begin();
      renameSync(seedRecordPath(dir), join(to, 'seed.json'));
    }
    // A crash after seed.json became durable can leave the generation's progress file beside it; it belongs to the
    // generation being retired, and the new seed would read it as its own. The marker goes last: it is what says the move is not done.
    for (const leftover of [seedProgressPath(dir), seedIncompletePath(dir)]) {
      if (existsSync(leftover)) renameSync(leftover, join(to, basename(leftover)));
    }
    this.err(`engine shadow: --reseed moved the finished store, seed.json and any progress file or marker left beside them to ${to}/ and deleted nothing. To free that space later: ${shellQuote(['rm', '-r', to])}`);
    return true;
  }
}

/** The addon refusal by reason, never the loader's text (it can carry an override path or a loader message). */
const ADDON_REFUSALS: Record<string, string> = {
  override_not_found: 'GBRAIN_RUST_ENGINE_ADDON does not name an existing absolute path to an addon file (its value is not shown). Unset it, or point it at a build from bun run rust:build.',
  not_installed: 'no Rust engine addon is installed for this gbrain version. Run gbrain engine install rust.',
  unsupported_target: 'no Rust engine addon is published for this platform.',
  digest: 'the installed addon does not match the SHA-256 its release names. Run gbrain engine install rust again.',
  load_failed: 'the addon file did not load (an incompatible binary). Run gbrain engine install rust, or rebuild the GBRAIN_RUST_ENGINE_ADDON build.',
  target: 'the addon was built for another platform. Run gbrain engine install rust, or rebuild the GBRAIN_RUST_ENGINE_ADDON build.',
  engine_abi: 'the addon speaks another engine interface version than this gbrain. Run gbrain engine install rust, or rebuild the GBRAIN_RUST_ENGINE_ADDON build.',
  engine_build: 'the addon is a stale build for this gbrain version. Run gbrain engine install rust, or rebuild the GBRAIN_RUST_ENGINE_ADDON build.',
};
export function addonRefusalText(reason: string): string {
  return ADDON_REFUSALS[reason] ?? 'the Rust engine addon did not load. Run gbrain doctor.';
}

function defaultOnSignal(handler: () => void): () => void {
  process.on('SIGINT', handler);
  process.on('SIGTERM', handler);
  return () => { process.off('SIGINT', handler); process.off('SIGTERM', handler); };
}

/** On resume, the rows each relation already copied, from the progress file (read-only); done relations read as Infinity. */
function copiedRows(dir: string): Map<string, number> | null {
  const read = readSeedProgress(dir, null, { keep: false });
  if (read.kind !== 'ok') return null;
  const m = new Map<string, number>();
  for (const [relation, r] of Object.entries(read.progress.relations)) {
    m.set(relation, r.state === 'done' || r.state === 'absent' ? Number.POSITIVE_INFINITY : r.rows_read);
  }
  return m;
}

/** The rows a relation still has to copy: its total less what the progress file says is copied. */
function rowsLeft(total: number, copied: number | undefined): number | undefined {
  if (copied === undefined) return undefined;
  return copied === Number.POSITIVE_INFINITY ? 0 : Math.max(0, total - copied);
}

/** A row count for the disk estimate: on Postgres under a 30-second statement timeout, read-only. */
async function countRows(primary: BrainEngine, relation: string, timeoutMs: number): Promise<number> {
  return primary.transaction(async tx => {
    if (hasCapability(primary, 'postgres_admin')) await tx.executeRaw(`SELECT set_config('statement_timeout', '${Math.floor(timeoutMs)}', true)`);
    const [row] = await tx.executeRaw<{ n: number | string }>(`SELECT count(*)::bigint AS n FROM ${quoteIdent(relation)}`);
    return Number(row?.n ?? 0);
  }, { readOnly: true });
}

export function renderPieceSeed(r: PieceSeedRecord, path: string, resumed: boolean, out: (l: string) => void): void {
  const rows = Object.values(r.relations).reduce((a, x) => a + x.imported, 0);
  out(`Seeded the Rust store from brain ${r.primary_engine} (${r.seed_id}${resumed ? ', resumed' : ''}): ${rows} rows in ${Object.keys(r.relations).length} relations.`);
  out(`  finished ${r.finished_at}; wrote ${path}`);
  out(`  ${r.copy.pieces} pieces in ${r.copy.runs.length} run${r.copy.runs.length === 1 ? '' : 's'}; longest piece ${r.copy.longest_piece_ms} ms (${r.copy.cap_mechanism})`);
  const storage = storageLine(r.storage);
  if (storage) out(`  storage: ${storage}`);
  const values = Object.entries(r.losses.values);
  if (values.length) out(`  values not kept: ${values.map(([k, n]) => `${k} ${n}`).join(', ')}`);
  for (const [rel, x] of Object.entries(r.relations)) if (x.unmapped_columns.length) out(`  ${rel}: columns not kept: ${x.unmapped_columns.join(', ')}`);
  for (const n of r.losses.not_copied.filter(x => x.rows > 0)) out(`  not copied (${n.kind}): ${n.table} ${n.rows} rows; ${n.read}`);
  const deferred = Object.entries(r.deferred).flatMap(([rel, by]) => Object.entries(by).map(([why, n]) => `${rel} ${why} ${n}`));
  if (deferred.length) out(`  deferred to catch-up: ${deferred.join(', ')}`);
  out(`  unfinished jobs not copied: ${r.non_terminal_jobs}; segmented pages read as shells: ${r.segmented_pages}`);
  const gaps = Object.entries(r.unseeded_gap_rows).filter(([, n]) => n > 0);
  out(gaps.length
    ? `  unseeded gap rows: ${r.unseeded_gap_rows_total} (${gaps.map(([g, n]) => `${g} ${n}`).join(', ')}); a swap is refused while any remain`
    : '  unseeded gap rows: 0');
  const behind = r.convergence.not_caught_up;
  out(`  convergence: the pieces are not one snapshot; shadow mode's follower and its first full reconcile catch up${behind.length ? `, except ${behind.length} famil${behind.length === 1 ? 'y' : 'ies'} of change (seed.json convergence.not_caught_up)` : ''}`);
}

export async function runSeedCommand(brain: Brain, a: SeedArgs, deps: SeedCommandDeps): Promise<number> {
  return new SeedRun(brain, a, deps).run();
}

/** The refusal of `--restart` for a login that cannot read every owner-only mark: nothing was deleted. */
function restartMarksUnreadable(): SeedStop {
  return new SeedStop('seed_marks_unreadable', 'row-level security limits what this login reads of owner_only_marks, so a seed would copy only some of them; --restart deleted nothing',
    'Use a brain database login that reads every owner-only mark (one row-level security does not limit), then run gbrain engine shadow seed --restart again.',
    { phase: 'restart', relation: 'owner_only_marks' }, 'owner_only_marks_unreadable');
}

/** What `clearPartialStore` did to the partial store. `stranded` means a check failed after the rename and the store could not be put back. */
export type ClearPartialResult = 'cleared' | 'refused' | 'removed_then_failed' | 'stranded';

/** What `clearPartialStore` found at each path afterwards (from the disk, never assumed). */
export interface ClearReport {
  /** `removed`: nothing is at the store path any more. */
  store: 'removed' | 'kept';
  /** `removed`: nothing is at the progress path any more (or there was none). `kept`: the progress file is still where the seed looks. */
  progress: 'removed' | 'kept';
  /** Paths of moved-aside copies that could not be deleted or put back; they are no longer where the seed looks, except after a `stranded` result. */
  left: string[];
}

/** The marks guard of `--restart`: `guarded` runs its commit inside the marks transaction, `verify` is the same check in a fresh short transaction. */
export interface RestartFaults { afterMarksCheck?: () => void | Promise<void> }
export function restartMarksGuard(primary: BrainEngine, faults?: RestartFaults): { guarded: (commit: () => void) => Promise<void>; verify: () => Promise<void> } {
  const check = async (commit: (() => void) | null): Promise<void> => {
    const marks = await ownerOnlyMarksPresent(primary); // before the transaction's snapshot, as every marks read does
    await primary.transaction(async tx => {
      try {
        if (marks) await lockOwnerOnlyMarks(digestQuery(tx));
        if (await ownerOnlyMarksUnreadable(digestQuery(tx))) throw restartMarksUnreadable();
      } catch (e) {
        // A login that lost its table privilege with a role cannot even lock or read the marks: that is the unreadable case, not an unknown one.
        if ((e as { code?: unknown } | null)?.code === '42501') throw restartMarksUnreadable();
        throw e;
      }
      if (commit) { await faults?.afterMarksCheck?.(); commit(); }
    }, { readOnly: true });
  };
  return { guarded: commit => check(commit), verify: () => check(null) };
}

const pathHolds = (path: string): boolean => {
  try { lstatSync(path); return true; } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ENOENT'; } // a path that cannot be read is treated as still there
};

/** Removes the progress and incomplete-marker files and returns the paths that are still there afterwards (`removeSeedProgress` ignores every unlink error). */
export function removeStaleProgress(dir: string): string[] {
  removeSeedProgress(dir);
  removeSeedIncomplete(dir);
  return [seedProgressPath(dir), seedIncompletePath(dir)].filter(pathHolds);
}

/** What the `removed_then_failed` outcome of `--restart` confirmed, what is unknown, and the command that works next, from `report`. */
export function restartOutcome(report: ClearReport, progressPath: string): { confirmed: string[]; unknown: string[]; fix: string } {
  const confirmed: string[] = [];
  const unknown: string[] = [];
  if (report.store === 'removed') confirmed.push('the partial Rust store was removed');
  else unknown.push('the partial Rust store is still where it was');
  if (report.progress === 'removed') confirmed.push('the seed progress file was removed');
  else unknown.push(`the seed progress file is still at ${progressPath}`);
  for (const p of report.left) unknown.push(`${p} could not be deleted (it no longer blocks a seed; delete it to free the space)`);
  return {
    confirmed, unknown,
    fix: report.progress === 'removed'
      ? 'Run gbrain engine shadow seed to start the seed again from the beginning.'
      : `Delete ${progressPath} yourself (a seed stops on it), then run gbrain engine shadow seed to start the seed again from the beginning.`,
  };
}

/**
 * Deletes the partial Rust store a stopped seed left (`--restart`). It opens the store first, so it holds the store's
 * lock: a store another process holds, or one this build cannot read, is refused and left alone. Holding the lock it
 * checks again that no seed.json exists and that shadow mode is off, then, inside `guarded`, moves the store (the lock
 * moves with it) and its progress files aside. Nothing is deleted until `verify` (a fresh marks check) passes after the
 * move: if it fails or cannot tell, everything is moved back and the failure is thrown, so a login whose marks access
 * went away in between loses nothing. Returns 'cleared' when the partial store is gone (or there was none). Returns
 * 'refused' after printing a refusal when nothing was deleted. Returns 'removed_then_failed' when the move stood and
 * `guarded` failed afterwards but `verify` passed. Returns 'stranded' when the store could not be moved back. `report`
 * is filled from the disk after the deletion.
 */
export async function clearPartialStore(
  dir: string, addon: object, openStore: (addon: object, storePath: string) => Promise<{ close(): Promise<void> }>, err: (l: string) => void,
  /** Runs `commit` (the move aside) while it holds what keeps the primary's marks policy still; it may refuse by throwing. */
  guarded: (commit: () => void) => Promise<void> = async commit => commit(),
  /** Checks again, in a fresh short transaction, after the move; throws when the marks cannot be read. */
  verify: () => Promise<void> = async () => undefined,
  report: ClearReport = { store: 'kept', progress: 'kept', left: [] },
): Promise<ClearPartialResult> {
  const storePath = join(dir, 'store');
  const progressPath = seedProgressPath(dir);
  if (!existsSync(storePath)) return 'cleared';
  if (lstatSync(storePath).isSymbolicLink()) {
    err('engine shadow: --restart deleted nothing: the Rust store path is a symbolic link, and a restart would leave the data it points to. Move the link aside yourself, then run --restart again.');
    return 'refused';
  }
  let probe: { close(): Promise<void> };
  try {
    probe = await openStore(addon, storePath);
  } catch (e) {
    const code = (e as { code?: unknown } | null)?.code;
    err(code === 'rust_store_locked'
      ? 'engine shadow: --restart deleted nothing: another process holds the Rust store (stop shadow mode with gbrain engine shadow stop and wait 30 seconds, or let a running seed, reconcile or drill finish, then run --restart again).'
      : `engine shadow: --restart deleted nothing: the Rust store did not open (${typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'open_failed'}). To delete every shadow file instead, run gbrain engine shadow stop --delete.`);
    return 'refused';
  }
  const moved: Array<{ from: string; to: string }> = [];
  let probeClosed = false;
  const closeProbe = async (): Promise<void> => { if (probeClosed) return; probeClosed = true; await probe.close().catch(() => undefined); }; // once: the store is closed after the move and before anything is deleted
  let committed = false;
  let failure: unknown;
  try {
    if (existsSync(seedRecordPath(dir))) {
      err('engine shadow: --restart deleted nothing: a seed finished while it waited (seed.json exists). To replace it, run gbrain engine shadow seed --reseed (a preview).');
      return 'refused';
    }
    if (readShadowState(dir)?.enabled) {
      err('engine shadow: --restart deleted nothing: shadow mode was turned on while it waited. Stop it first (gbrain engine shadow stop).');
      return 'refused';
    }
    const stamp = `${process.pid}-${Date.now()}`;
    const moveAside = (from: string, optional: boolean): void => {
      if (optional && !pathHolds(from)) return;
      const to = `${from}.deleting-${stamp}`;
      renameSync(from, to);
      moved.push({ from, to });
    };
    /** Puts back what was moved, newest first; returns the moved-aside paths that could not go back (the old place is taken or the rename failed). */
    const putBack = (): string[] => {
      const stuck: string[] = [];
      for (const m of [...moved].reverse()) {
        try {
          if (pathHolds(m.from)) throw new Error('taken');
          renameSync(m.to, m.from);
        } catch { stuck.push(m.to); } // silent-read-ok: a path that cannot go back is reported to the caller
      }
      return stuck;
    };
    const strand = (stuck: string[], cause: unknown): ClearPartialResult => {
      report.left.push(...stuck);
      const code = (cause as { code?: unknown } | null)?.code;
      err(`engine shadow: --restart moved the partial seed aside, then could not put it back (${typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'restart_failed'}). Nothing was deleted. It is at ${stuck.join(' and ')}: move each back to the name without the .deleting- suffix, then run gbrain engine shadow seed --restart again.`);
      return 'stranded';
    };
    try {
      await guarded(() => {
        try {
          moveAside(storePath, false);
          moveAside(progressPath, true);
          moveAside(seedIncompletePath(dir), true);
        } catch (e) {
          const stuck = putBack();
          if (stuck.length) throw Object.assign(new Error('restart could not move the seed aside or put it back'), { strandedPaths: stuck, cause: e });
          throw e; // the move failed and was undone: the store and its progress are untouched
        }
        committed = true;
      });
    } catch (e) {
      const stuck = (e as { strandedPaths?: string[] } | null)?.strandedPaths;
      if (stuck) return strand(stuck, (e as { cause?: unknown }).cause);
      if (!committed) throw e; // refused before the move, or the move was undone
      failure = e; // the move stood and the transaction failed after it
    }
    // The marks check runs again in a fresh transaction now that the store is aside. A role revoked after the first check is
    // not blocked by the marks lock, and a seed that fails its preflight after the store was deleted loses hours of copying.
    try {
      await verify();
    } catch (e) {
      const stuck = putBack();
      if (stuck.length) return strand(stuck, e);
      throw e;
    }
    await closeProbe();
    const gone = (path: string): boolean => {
      try { rmSync(path, { recursive: true, force: true }); } catch { /* checked below */ } // silent-read-ok: the result is read back from the disk
      return !pathHolds(path);
    };
    for (const m of moved) {
      // The store goes with rmSync; a progress file only with unlink, so a path that is not a file is never emptied recursively.
      let removed: boolean;
      if (m.from === storePath) removed = gone(m.to);
      else {
        try { unlinkSync(m.to); } catch { /* checked below */ } // silent-read-ok: the result is read back from the disk
        removed = !pathHolds(m.to);
      }
      if (!removed) report.left.push(m.to);
    }
    report.store = pathHolds(storePath) ? 'kept' : 'removed';
    report.progress = pathHolds(progressPath) ? 'kept' : 'removed';
    if (failure !== undefined) {
      const code = (failure as { code?: unknown } | null)?.code;
      const done = [report.store === 'removed' ? 'the partial Rust store' : '', report.progress === 'removed' ? 'its progress' : ''].filter(Boolean).join(' and ');
      err(`engine shadow: --restart removed ${done || 'nothing'}, then failed (${typeof code === 'string' && /^[a-z0-9_]{1,64}$/i.test(code) ? code : 'restart_failed'}); ${report.progress === 'removed' ? 'nothing is left to resume' : `${progressPath} is still there`}.${report.left.length ? ` It could not delete ${report.left.join(' and ')}.` : ''} ${report.progress === 'removed' ? 'The next seed starts from the beginning: run gbrain engine shadow seed again.' : `Delete ${progressPath} yourself, then run gbrain engine shadow seed.`}`);
      return 'removed_then_failed';
    }
  } finally {
    await closeProbe();
  }
  err(`engine shadow: --restart deleted the partial Rust store that a stopped seed left; the seed starts again from the beginning.${report.left.length ? ` It could not delete ${report.left.join(' and ')}; delete it to free the space.` : ''}`);
  return 'cleared';
}

/** `start`'s check: a seed that did not finish refuses, with the reason and the next step. Null when start may go on. */
export function partialSeedRefusal(dir: string): { reason: string; message: string; fix: string } | null {
  const view = seedPartialView(dir, finishedSeedState(dir));
  if (!view) {
    // A generation marker beside a finished seed.json: the publish was interrupted after seed.json; that seed is whole.
    return null;
  }
  const s = view.summary;
  const what = s ? `a seed that did not finish (${s.tables_done}/${s.tables} tables, ${s.rows_copied} rows copied, last progress ${s.last_progress})` : `a seed that did not finish (${view.reason})`;
  const retiring = view.state === 'orphaned' && (() => { const m = readSeedIncomplete(dir); return !!m && m !== 'damaged' && !!m.retiring; })();
  const fix = retiring
    ? 'An earlier --reseed --yes stopped before it moved the store: run gbrain engine shadow seed --reseed --yes to finish it.'
    : view.state === 'damaged_final'
    ? 'seed.json cannot be read: to replace that seed, run gbrain engine shadow seed --reseed (a preview).'
    : view.state === 'partial'
      ? 'Run gbrain engine shadow seed to finish it (it resumes), then start again.'
      : 'Run gbrain engine shadow seed: it says what it needs (a --restart of the partial generation, at the owner\'s choice).';
  return { reason: view.state, message: `the shadow store holds ${what}, so shadow mode was not started on it`, fix };
}

