/**
 * Write comparisons, the shadow child's part (write-compare.ts has the design). Each full sample is replayed on a SCRATCH Rust
 * store: opened in a private directory of its own (see `scratchRootDefault`), seeded with the sample's preimage rows through `importRelation`,
 * given the same write, read back and deleted. The live shadow store and the primary are never touched, and no Rust code beyond
 * what the shadow already uses is involved. One sample runs at a time; a sample that finds the queue full, or a scratch run that
 * hangs, is counted `uncomparable`, never `comparable`.
 */
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { RustEngineAddonLoad } from '../core/rust-engine/addon-loader.ts';
import { openRustEngine, type RustEngineAddonHandle } from '../core/rust-engine.ts';
import { configDir } from '../core/config.ts';
import { safeCode } from './child-checks.ts';
import { decodeValue, encodeValue } from './codec.ts';
import { shadowAdapterVersion } from './adapter-identity.ts';
import { scratchFamilyBack, withChunkModel, type FamilyPre } from './write-families.ts';
import { droppedWeight, ID_TARGET_WRITES, nothingToCompare, pageRefs, PILOT_WRITES, writeFamily, pageSet, readBack, readBackText, SAVE_FAILURE_EXIT_MS, WRITE_SAMPLE_FORMAT, writeReturn, type PageRef, type StateColumnsRead, type WriteEvent, type WriteOutcome, type WriteTally } from './write-compare.ts';

/** Columns the seed always reports as unmapped and the typed read-back never shows (rust/docs/store/seed.md, "Some unmapped columns are expected": `pages.generation`, the primary's cache clock, and `pages.content_author` / `content_author_hash`, who wrote the text, which no typed read returns). */
const EXPECTED_UNMAPPED: ReadonlySet<string> = new Set(['generation', 'content_author', 'content_author_hash']);
/**
 * Replays waiting behind the one that runs: a sync sends a page sample every 15-25 ms and a replay takes about 42 ms, so a burst of 28 edits found room for 16 and shed 12 (`queue_full`).
 * 256 samples is about 11 s of replay (inside the 30 s exit deadline), a few MB for the usual few-KB sample; the byte bound holds the worst case (a sample line is at most 512 KB), counted at
 * the line's size (the parsed event is a few times larger in memory). A sample past either bound is still counted `uncomparable` / `queue_full` (except a disk-write failure, a known limit in the changelog), never dropped by the queue and never comparable.
 */
export const WRITE_QUEUE_BOUND = 256;
/**
 * Chunk, tag and alias samples (write-families.ts) waiting, held apart from the page and link samples above: a sync sends about four family samples per page, which filled the
 * shared queue and shed page and link samples. A page or link sample always replays before a waiting family sample and has the whole WRITE_QUEUE_BOUND to itself; a family
 * sample past this bound, or past FAMILY_QUEUE_BYTES of waiting family lines, is counted `uncomparable` / `family_queue_full`. Family lines count toward WRITE_QUEUE_BYTES too, but never
 * hold more than half of it, so page and link samples always keep 8 MiB. A full sync of a few hundred pages queues several hundred family samples at once, and a family replay is
 * not cheap: each opens a scratch store, imports the preimage, writes and reads back (about 40-55 ms, like a page replay), so 1024 would take most of a minute. The bound that
 * holds is time (FAMILY_DRAIN_BUDGET_MS): a family sample is admitted only while the queue ahead of it is expected to drain within it.
 */
export const FAMILY_QUEUE_BOUND = 1024;
/**
 * The longest a queued family sample may expect to wait, counted from its arrival: half the child's 30 s exit deadline (child.ts SHADOW_CHILD_EXIT_DEADLINE_MS), so the page
 * and link samples (at most WRITE_QUEUE_BOUND, about 11 s) still fit behind it. The wait is the samples ahead (page and link ones first) times each kind's mean replay time,
 * measured as replays run (REPLAY_MS_PRIOR until then). A family sample past it is `family_queue_full`, never left to reach the deadline as `child_exit_deadline`.
 */
export const FAMILY_DRAIN_BUDGET_MS = 15_000;
/** The mean replay time each kind starts from, measured on the scratch store (a page replay about 42 ms, a chunk, tag or alias replay 42-53 ms). */
export const REPLAY_MS_PRIOR = { pilot: 42, family: 50 } as const;
export const WRITE_QUEUE_BYTES = 16 * 1024 * 1024;
export const FAMILY_QUEUE_BYTES = WRITE_QUEUE_BYTES / 2;
export const WRITE_COMPARE_TIMEOUT_MS = 30_000;

export interface WriteComparerDeps {
  dir: string;
  load: RustEngineAddonLoad;
  tally: WriteTally;
  /** False once the shadow directory is gone (`stop --delete`): nothing is created or counted then. */
  alive: () => boolean;
  openEngine?: (addon: RustEngineAddonHandle, path: string) => Record<string, any>;
  onError?: (where: string, error: unknown) => void;
  timeoutMs?: number;
  /** Where scratch stores are made; default `scratchRootDefault()` (a seam for tests). */
  scratchRoot?: string;
  /** The adapter version this child records its epoch under (a sample must name the same producer version); default `shadowAdapterVersion()` (adapter-identity.ts). */
  adapterVersion?: number | string;
  /** The mean replay time each kind starts from; default REPLAY_MS_PRIOR (a seam for tests of the count bound). */
  replayMsPrior?: { pilot: number; family: number };
}

/**
 * Scratch stores hold copies of primary page content, which may be private: they live in the gbrain data home (the same disk and owner as the brain),
 * in a `scratch/` directory beside `shadow/`, never in a shared system temp directory and never under the shadow directory (so `stop --delete` and a
 * store that is still opening cannot undo each other, and a replay needs no drill lock). Shadow evidence itself holds no page content.
 */
export const scratchRootDefault = (): string => join(configDir(), 'scratch');
type Verdict = [WriteOutcome, string?];
/** The pages a sample says it touched: only well-formed refs, and none at all when any is malformed. */
const namedPages = (v: unknown): PageRef[] => (Array.isArray(v) && v.every((r) => typeof r?.source === 'string' && r.source && typeof r?.slug === 'string' && r.slug) ? v.map((r) => ({ source: r.source, slug: r.slug })) : []);

/** The columns of each family table a family read-back compares (write-families.ts): the import may leave any other column out (ids, clocks, hashes), never one of these. */
const FAMILY_COMPARED: Readonly<Record<string, ReadonlySet<string>>> = {
  content_chunks: new Set(['chunk_index', 'chunk_text', 'chunk_source', 'model', 'token_count', 'language', 'symbol_name', 'symbol_type', 'start_line', 'end_line', 'parent_symbol_path', 'doc_comment', 'symbol_name_qualified', 'modality', 'embedded_at', 'embedding', 'page_id', 'projected_byte_start', 'projected_byte_end']),
  tags: new Set(['page_id', 'tag', 'tag_source']),
  page_aliases: new Set(['source_id', 'alias_norm', 'slug', 'origin', 'case_sensitive', 'alias_text']),
};

export function createWriteComparer(d: WriteComparerDeps): { handle(event: WriteEvent, bytes?: number, qualifying?: number): void; unreadable(weight: number, qualifying: number): void; idle(): Promise<boolean>; abandon(): void; flush(): boolean; pass(): boolean; missing(n: number, nonqualifying?: number, windowLost?: number): void; finish(): boolean } {
  // Each replay gets a private (0700) directory named for this process, removed when the replay ends, whatever its outcome. Directories of processes
  // that no longer exist (a killed child) are swept here, at shadow start; another child never deletes a live one.
  const scratchRoot = d.scratchRoot ?? scratchRootDefault();
  const prefix = `write-compare-${process.pid}-`;
  try {
    mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
    chmodSync(scratchRoot, 0o700);
    for (const name of readdirSync(scratchRoot)) {
      const pid = /^write-compare-(\d+)-/.exec(name)?.[1];
      if (!pid || Number(pid) === process.pid) continue;
      try { process.kill(Number(pid), 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') rmSync(join(scratchRoot, name), { recursive: true, force: true }); }
    }
  } catch { /* silent-read-ok: an unreadable scratch directory only leaves old scratch stores behind; nothing is counted from it, and a replay then fails as uncomparable */ }
  d.tally.recover(); // a replay a killed process left unresolved
  let chain: Promise<void> = Promise.resolve();
  let queued = 0; // page and link samples waiting or running
  let familyQueued = 0; // chunk, tag and alias samples waiting or running
  let queuedBytes = 0;
  let familyBytes = 0; // the family part of queuedBytes
  // Waiting samples in arrival order, page and link samples first: each link of `chain` runs the next one (one link per sample, so `idle` waits for all).
  const pilotQueue: WriteEvent[] = []; const familyQueue: WriteEvent[] = [];
  const queuedSize = new WeakMap<WriteEvent, number>();
  let runs = 0;
  let wedged = false;
  const waiting = new Set<WriteEvent>(); // queued replays that have not started
  const replayMs: { pilot: number; family: number } = { ...(d.replayMsPrior ?? REPLAY_MS_PRIOR) }; // each kind's mean replay time, moved a fifth of the way toward each replay that runs to its end

  async function replay(event: WriteEvent): Promise<Verdict> {
    if (!d.load.ok) return ['uncomparable', 'addon_unavailable'];
    if (!d.alive()) return ['uncomparable', 'shadow_dir_deleted'];
    if (event.moved) return ['uncomparable', 'moved']; // another write landed in between: neither verdict can be trusted, a match included
    const args = decodeValue(event.args) as unknown[];
    const pre = event.pre!;
    // A chunk, tag or alias sample names its page in its preimage (write-families.ts) and has its own read-back below: the page rules here do not apply to it.
    // The pages come from the arguments; a write that names them by id has them looked up by the serving process, which sends them (any other write's `targets` is ignored).
    const targets = event.fam ? [] : ID_TARGET_WRITES.has(event.op) ? namedPages(event.targets) : pageRefs(event.op, args);
    if (!event.fam && !targets.length) return ['uncomparable', 'target_unresolved']; // nothing to read back from either side: a match would prove nothing
    // A write whose pages the copy does not hold, or a link removal with no link to remove, changes nothing on either side: it compares nothing.
    const vacuous = event.fam ? undefined : nothingToCompare(event.op, args, targets, pre);
    if (vacuous) return ['uncomparable', vacuous];
    runs++;
    let run = ''; let engine: Record<string, any> | null = null;
    try {
      mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
      run = mkdtempSync(join(scratchRoot, prefix)); // mode 0700: the store, its lock and its socket all live in here and go together
      const dir = join(run, 'store');
      engine = (d.openEngine ?? ((addon, path) => openRustEngine({ addon, databasePath: path }) as unknown as Record<string, any>))(d.load.addon as RustEngineAddonHandle, dir);
      await engine.connect({ database_path: dir });
      const store = await engine.storeFor('seed');
      // The three page columns the typed reads do not return come from one read-only store call. An addon without it cannot be compared (a store with no `brain` is a test double).
      if (store.brain && typeof store.brain.readPageComparisonColumns !== 'function') return ['uncomparable', 'addon_unavailable'];
      const columns: StateColumnsRead | undefined = store.brain && (async (refs: PageRef[]) => store.brain.readPageComparisonColumns(refs.map((r) => ({ source_id: r.source, slug: r.slug }))));
      const fp = event.fam ? pre as FamilyPre : undefined;
      const relations = fp ? [['sources', fp.sources], ['pages', fp.pages], ['tags', fp.tags], ['content_chunks', fp.content_chunks], ['page_aliases', fp.page_aliases]] as const : [['sources', pre.sources], ['pages', pre.pages], ['links', pre.links]] as const;
      for (const [relation, rows] of relations) {
        // A preimage relation the sample does not carry is not an empty one: the copy cannot be validated.
        if (!Array.isArray(rows)) return ['uncomparable', 'preimage_not_loaded'];
        if (!rows.length) continue;
        const done = await store.importRelation(`write-compare-${runs}`, relation, rows);
        // The scratch store must hold exactly the rows the primary held: a skipped, dropped or lossy import, or a column it does not keep (of a family table, one the read-back compares), is not that copy.
        const kept = (c: string): boolean => EXPECTED_UNMAPPED.has(c) || (FAMILY_COMPARED[relation] !== undefined && !FAMILY_COMPARED[relation]!.has(c));
        if (done.imported !== rows.length || done.skipped || done.dropped || Object.keys(done.losses).length || done.unmapped_columns?.some((c: string) => !kept(c))) return ['uncomparable', 'preimage_not_loaded'];
      }
      if (fp) { // a chunk, tag or alias sample: the write, the later writes of its transaction in order, then the family's answer
        try { await engine[event.op](...withChunkModel(event.op, args, fp.model)); for (const call of event.then ?? []) { const [op, a] = decodeValue(call) as [string, unknown[]]; await engine[op](...withChunkModel(op, a, fp.model)); } } catch (error) { d.onError?.('write', error); return ['uncomparable', 'rust_write_failed']; }
        return JSON.stringify(await scratchFamilyBack(engine, fp)) === JSON.stringify(decodeValue(event.post)) ? ['comparable'] : ['unexplained_difference'];
      }
      // A write that names pages by id needs the scratch store to hold the same ids, or it would change other pages there.
      if (ID_TARGET_WRITES.has(event.op)) {
        const wanted = new Set(((args[0] as { ids?: unknown[] } | undefined)?.ids ?? []).map(String));
        const held = await Promise.all(targets.map(async (r) => String((await engine!.getPage(r.slug, { sourceId: r.source, includeDeleted: true }))?.id)));
        if (held.some((id) => !wanted.has(id)) || new Set(held).size !== wanted.size) return ['uncomparable', 'preimage_not_loaded'];
      }
      // The copy as it holds the preimage, read the way the read-back is: a write whose read-back equals it changed no compared value (a repeated stamp, a
      // same-value update), whatever row count it returned, so it compares nothing (outside-voice p15 finding 7).
      const readText = async (): Promise<string> => readBackText(encodeValue(await readBack(engine!, targets, pageSet(targets, pre), columns, { op: event.op })));
      const before = await readText();
      let affected: unknown;
      try { affected = await engine[event.op](...args); for (const call of event.then ?? []) await engine.updatePageContextualRetrievalState(...decodeValue(call) as unknown[]); } catch (error) { d.onError?.('write', error); return ['uncomparable', `rust_write_failed`]; }
      // A write must return here what it returned there (how many rows it changed, the slugs a soft delete hid): equal rows with another return is a caller-visible difference.
      const mine = writeReturn(event.op, affected);
      if (typeof event.affected === 'number' && mine.affected !== event.affected) return ['unexplained_difference']; // a missing count where the primary returned one disagrees too
      if ('returned' in event && JSON.stringify(mine.returned ?? null) !== JSON.stringify(event.returned ?? null)) return ['unexplained_difference'];
      const theirs = await readText();
      if (theirs !== readBackText(event.post)) return ['unexplained_difference'];
      // A write that changed no row on the primary (and none here), or no compared value on either, agrees on nothing: two unchanged copies prove nothing about the write.
      return event.affected === 0 || theirs === before ? ['uncomparable', 'nothing_to_compare'] : ['comparable'];
    } finally {
      await engine?.disconnect().catch(() => undefined);
      if (run) try { rmSync(run, { recursive: true, force: true }); } catch { /* swept at the next shadow start */ }
    }
  }

  /** The page-and-link part of each queued sample's own weight (0 or 1), as the line's bytes stated it: its verdict settles that much of `settled_qualifying`. */
  const ownQualifying = new WeakMap<WriteEvent, number>();
  async function run(event: WriteEvent): Promise<void> {
    if (!waiting.delete(event)) return; // counted by abandon() at the exit deadline
    let verdict: Verdict;
    try {
      if (wedged) verdict = ['uncomparable', 'scratch_wedged'];
      else if (!d.tally.begin()) verdict = ['uncomparable', 'mark_unwritten']; // the in-flight mark is not on disk, so no replay runs: its verdict could be lost
      else {
        const started = Date.now(); const opened = runs;
        const work = replay(event);
        verdict = await new Promise<Verdict>((resolve, reject) => {
          const timer = setTimeout(() => { wedged = true; resolve(['uncomparable', 'timeout']); }, d.timeoutMs ?? WRITE_COMPARE_TIMEOUT_MS);
          work.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
        });
        const kind = event.fam ? 'family' : 'pilot';
        if (runs > opened && verdict[1] !== 'timeout') replayMs[kind] += (Date.now() - started - replayMs[kind]) / 5;
      }
    } catch (error) {
      d.onError?.('write', error);
      verdict = ['uncomparable', safeCode((error as { code?: unknown })?.code)];
    }
    if (event.fam && (verdict[0] === 'comparable' || verdict[0] === 'unexplained_difference')) d.tally.noteFamily(event.fam, verdict[0]); // a family verdict: kept apart from the write bar (write-families.ts)
    else d.tally.note(verdict[0], verdict[1], 1, true, 1, ownQualifying.get(event) ?? 0); // the replay is over: its verdict ends its in-flight mark and settles the sample's own weight (1)
  }

  return {
    /** `bytes`: the size of the line the sample arrived in (0 when not known). */
    handle(event, bytes = 0, qualifying = 0) {
      // A line stands for 1 + `dropped` owed samples (supervisor.ts sampleWeight): the earlier losses it carries settle here, at once, and the sample itself settles with its own last outcome, so each is credited once.
      // `qualifying`: the line's page-and-link part (write-compare.ts sampleQualifyingWeight on its bytes, as the serving process counted it); never more of it is settled as qualifying than that.
      const shed = droppedWeight(event.dropped);
      const shedQ = Math.min(shed, qualifying); const ownQ = Math.min(1, Math.max(0, qualifying - shedQ));
      if (shed > 0) d.tally.note('uncomparable', 'send_shed', shed, false, shed, shedQ);
      // The serving process can only report what it saw itself; a verdict (`comparable`, `unexplained_difference`) is made here, from a replay.
      if (event.outcome === 'capability_missing' || event.outcome === 'uncomparable') { d.tally.note(event.outcome, event.family ?? event.reason, 1, false, 1, ownQ); return; }
      if (typeof event.op !== 'string') { d.tally.note('uncomparable', 'no_sample', 1, false, 1, ownQ); return; } // a malformed record never stops the child
      if (!event.fam && !PILOT_WRITES.has(event.op)) { d.tally.note('capability_missing', writeFamily(event.op), 1, false, 1, ownQ); return; } // an op this build does not compare (an older build's pilot list) is never counted
      if (!event.pre || !event.args) { d.tally.note('uncomparable', 'no_sample', 1, false, 1, ownQ); return; }
      // A sample another build made (older or newer) reads back other fields: compared, an identical write would read as a difference.
      if (event.v !== WRITE_SAMPLE_FORMAT) { d.tally.note('uncomparable', 'sample_format', 1, false, 1, ownQ); return; }
      // A serving process that outlived an upgrade samples with its old build while this child (of the upgraded install) compares: its read-back is not this build's, so it is no evidence for this epoch. A line that names no producer is an older one's.
      // Compared as text: a build of the last hand-numbered adapter sent the number (54), this build names the same adapter as the text '54'.
      // Only a number or a string names a producer: any other value (an array, an object) is a malformed line, never converted to text (`String` can throw on it).
      const producer: unknown = event.producer_adapter_version;
      if ((typeof producer !== 'number' && typeof producer !== 'string') || String(producer) !== String(d.adapterVersion ?? shadowAdapterVersion())) { d.tally.note('uncomparable', 'producer_version', 1, false, 1, ownQ); return; }
      const fam = !!event.fam;
      if (fam ? familyQueued >= FAMILY_QUEUE_BOUND : queued >= WRITE_QUEUE_BOUND) { d.tally.note('uncomparable', fam ? 'family_queue_full' : 'queue_full', 1, false, 1, ownQ); return; }
      if (fam && familyBytes + bytes > FAMILY_QUEUE_BYTES) { d.tally.note('uncomparable', 'family_queue_full', 1, false, 1, ownQ); return; }
      if (fam && queued * replayMs.pilot + (familyQueued + 1) * replayMs.family > FAMILY_DRAIN_BUDGET_MS) { d.tally.note('uncomparable', 'family_queue_full', 1, false, 1, ownQ); return; }
      if (queuedBytes + bytes > WRITE_QUEUE_BYTES) { d.tally.note('uncomparable', 'queue_full', 1, false, 1, ownQ); return; }
      ownQualifying.set(event, ownQ); queuedSize.set(event, bytes);
      if (fam) { familyQueued++; familyBytes += bytes; familyQueue.push(event); } else { queued++; pilotQueue.push(event); }
      queuedBytes += bytes; waiting.add(event);
      chain = chain.then(async () => {
        const next = pilotQueue.shift() ?? familyQueue.shift();
        if (!next) return;
        try { await run(next); } finally { const size = queuedSize.get(next) ?? 0; if (next.fam) { familyQueued--; familyBytes -= size; } else queued--; queuedBytes -= size; } // every path (a replay, an abandoned one, an early return) ends here
      });
    },
    /**
     * A write line that could not be read (the weight its text states, `sampleWeight`), settled whole so it cannot hold its session unsettled. Only its page and link writes (`qualifying`, `sampleQualifyingWeight`) are `uncomparable` / `line_unreadable`;
     * the rest are writes the shadow never compares, booked as `capability_missing` / `line_unreadable_nonqualifying` (the split the owed record used), never as uncomparable page and link writes.
     */
    unreadable(weight, qualifying) {
      const q = Math.min(weight, Math.max(0, qualifying));
      if (q > 0) d.tally.note('uncomparable', 'line_unreadable', q, false, q, q);
      if (weight - q > 0) d.tally.note('capability_missing', 'line_unreadable_nonqualifying', weight - q, false, weight - q, 0);
    },
    /** The lost lines a client or retired child holds are written (the 2 s flusher); true when none is left. */
    flush: () => d.tally.flush(),
    /** The 10 s pass: one more save, the lost lines held, the gone sessions settled. True when saves have been failing for `SAVE_FAILURE_EXIT_MS` with outcomes held: the child should exit (it is restarted, and the next owner books what it never settled). */
    pass() { d.tally.save(); return d.tally.stuckMs() >= SAVE_FAILURE_EXIT_MS; },
    /** Samples the serving process owed that never reached this child's pipe: `uncomparable` / `pipe_unflushed`, except `nonqualifying` of them, writes the shadow never compares (capability_missing / `pipe_unflushed_nonqualifying`); `windowLost` (1 for an open marker never closed) is one of the page and link writes, booked as the lost window. */
    missing: (n, nonqualifying = 0, windowLost = 0) => d.tally.missing(n, nonqualifying, windowLost),
    /** After the final save: removes this session's owed file when it is closed and settled. */
    finish: () => d.tally.finish(),
    idle: () => chain.then(() => d.tally.save()), // the last save also folds the lost samples the serving process recorded; true only when everything this child counted is saved (the caller keeps the sent count when it is not)
    /** At the child's exit deadline: replays still queued will never run, so each is counted `uncomparable`, then one last save. The running replay keeps its in-flight mark. */
    abandon() {
      if (waiting.size) { let q = 0; for (const e of waiting) q += ownQualifying.get(e) ?? 0; d.tally.note('uncomparable', 'child_exit_deadline', waiting.size, false, waiting.size, q); }
      waiting.clear();
      d.tally.save();
    },
  };
}
