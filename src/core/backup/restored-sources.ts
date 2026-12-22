/**
 * The settings a source keeps when a backup restore detaches it, and the check and repair for brains restored by a
 * release that dropped them.
 *
 * A restore replaces the config of a source whose connector or checkout it detaches (quarantine.ts), so nothing of the
 * old machine can run. `settingsKeptOnRestore` names what survives besides the display settings: `owner_only` (written
 * out, because the source kind that can imply it is dropped with the connector) and an `extract_atoms` opt-out. Both only
 * narrow what gbrain does with the source, and neither starts anything.
 *
 * Every restore stores the configs it replaced in the config row `restore.<id>.detached_execution`, and the detached
 * source names that restore in `restore_detached`. The check follows that link, so it reads each source's settings as
 * they were before the restore. A setting whose key is present again was chosen after the restore and is left alone, and
 * so is a source that was removed or added again (it no longer carries the link).
 */
import type { BrainEngine } from '../engine.ts';
import { isOwnerOnlySourceConfig, OWNER_ONLY_FLAG } from '../access/owner-only.ts';
import { ensureOwnerOnlyMarkTriggersAtRun, OWNER_ONLY_MARKS_SINCE } from '../access/owner-only-marks.ts';
import { extractAtomsOffConfig } from '../cycle/source-atom-policy.ts';
import {
  closedUntracedPage, countUntracedRows, derivedFromRestoredSources, listUntracedPages, lockRestoredSource, markUntracedRows, pageStillOwnerOnly, reopenUntracedPages,
  restoredSourceRows, rowSecurityLimitedTables, type UntracedPage,
} from '../engine-sql/restored-sources.ts';
import { opError } from '../ops/contract.ts';
import { coerceSourceConfigObject } from '../sources-load.ts';

type SourceConfig = Record<string, unknown>;

export function settingsKeptOnRestore(config: SourceConfig): SourceConfig {
  return {
    ...(isOwnerOnlySourceConfig(config) ? { [OWNER_ONLY_FLAG]: true } : {}),
    ...(extractAtomsOffConfig(config) ? { extract_atoms: false } : {}),
  };
}

/**
 * `needs_repair`: a setting is missing and nothing has set it since. `ok`: every setting is in force. `changed_since`: one
 * was set to something else after the restore. `replaced`: the source was removed, or added again, after the restore.
 */
export type RestoredSourceStatus = 'needs_repair' | 'ok' | 'changed_since' | 'replaced';
export interface RestoredSourceFinding {
  source_id: string;
  status: RestoredSourceStatus;
  /** The settings the source had before the restore. */
  had: SourceConfig;
  /** The ones a repair would put back. */
  missing: SourceConfig;
  /** The ones not in force today, whatever the reason; empty for a source that is gone. */
  not_in_force: string[];
}
export interface RestoredSourcesPlan {
  restores: number;
  /** Restore records that could not be read in full; a source whose entry is unreadable is not in `sources`. */
  unreadable_records: string[];
  /** Detached sources whose restore record is gone, so their earlier settings are unknown. */
  no_record: string[];
  sources: RestoredSourceFinding[];
  /** An owner-only row may have been deleted while its source lacked the setting, which leaves no mark; true too when a record cannot tell. */
  origin_may_be_gone: boolean;
}

const RECORD_KEY = /^restore\.(.+)\.detached_execution$/;

export async function planRestoredSources(engine: Pick<BrainEngine, 'listConfigKeys' | 'getConfig' | 'listAllSources'>): Promise<RestoredSourcesPlan> {
  const records = new Map<string, Map<string, SourceConfig>>();
  /** Restores by a release that dropped the settings. */
  const dropping = new Set<string>();
  const unreadable: string[] = [];
  let restores = 0;
  for (const key of await engine.listConfigKeys('restore.')) {
    const id = RECORD_KEY.exec(key)?.[1];
    if (!id) continue;
    restores++;
    const raw = await engine.getConfig(key);
    try {
      const { sources, settings_kept: kept } = JSON.parse(raw!) as { sources: Array<{ id: string; config: unknown }>; settings_kept?: boolean };
      const configs = sources.map(s => [s.id, coerceSourceConfigObject(s.config).value] as const);
      records.set(id, new Map(configs.flatMap(([source, config]) => config ? [[source, config] as const] : [])));
      if (kept !== true) dropping.add(id);
      if (configs.some(([, config]) => !config)) unreadable.push(key);
    } catch { unreadable.push(key); }
  }
  const current = new Map((await engine.listAllSources({ includeArchived: true })).map(s => [s.id, s.config as SourceConfig]));

  /** What the source had before the restores its config links to. A restore of a restored brain links to the earlier one. */
  const before = (id: string, config: SourceConfig): { had: SourceConfig; recorded: boolean; dropped: boolean; seen: Set<string> } => {
    const had: SourceConfig = {}, decided = new Set<string>(), seen = new Set<string>();
    let recorded = true, dropped = false;
    for (let at = config; typeof at.restore_detached === 'string' && !seen.has(at.restore_detached);) {
      seen.add(at.restore_detached);
      const earlier = records.get(at.restore_detached)?.get(id);
      if (!earlier) { recorded = false; break; }
      const kept = settingsKeptOnRestore(earlier);
      dropped ||= dropping.has(at.restore_detached) && OWNER_ONLY_FLAG in kept;
      for (const [key, value] of Object.entries(kept)) if (!decided.has(key)) had[key] = value;
      for (const key of [OWNER_ONLY_FLAG, 'extract_atoms']) if (key in earlier || key in kept) decided.add(key);
      at = earlier;
    }
    return { had, recorded, dropped, seen };
  };

  const sources: RestoredSourceFinding[] = [], noRecord: string[] = [];
  const followed = new Map<string, Set<string>>();
  let originMayBeGone = unreadable.length > 0;
  for (const [id, config] of current) {
    if (typeof config.restore_detached !== 'string') continue;
    const { had, recorded, dropped, seen } = before(id, config);
    followed.set(id, seen);
    if (!recorded) noRecord.push(id);
    if (!Object.keys(had).length) continue;
    const now = settingsKeptOnRestore(config);
    const missing = Object.fromEntries(Object.entries(had).filter(([key]) => !(key in now) && !(key in config)));
    // Set to false since: the owner opened the source, so what came from it is open too.
    originMayBeGone ||= dropped && !(OWNER_ONLY_FLAG in config && !(OWNER_ONLY_FLAG in now));
    const changed = Object.keys(had).some(key => !(key in now) && key in config);
    sources.push({ source_id: id, status: Object.keys(missing).length ? 'needs_repair' : changed ? 'changed_since' : 'ok', had, missing, not_in_force: Object.keys(had).filter(key => !(key in now)) });
  }
  // A record the source's own links do not reach belongs to an earlier source of that id, removed or added again since.
  const replaced = new Map<string, SourceConfig>();
  for (const [restoreId, record] of records) for (const [id, config] of record) {
    const had = settingsKeptOnRestore(config);
    if (!Object.keys(had).length || followed.get(id)?.has(restoreId)) continue;
    replaced.set(id, { ...replaced.get(id), ...had });
    originMayBeGone ||= dropping.has(restoreId) && OWNER_ONLY_FLAG in had;
  }
  for (const [id, had] of replaced) {
    const config = current.get(id);
    const now = config ? settingsKeptOnRestore(config) : had;
    const notInForce = Object.keys(had).filter(key => !(key in now));
    // A source can carry both: what its own restores dropped, and what an earlier source of its id had besides.
    const own = sources.find(s => s.source_id === id);
    if (own && notInForce.every(key => key in own.had)) continue;
    sources.push({ source_id: id, status: 'replaced', had, missing: {}, not_in_force: notInForce });
  }
  sources.sort((a, b) => a.source_id < b.source_id ? -1 : a.source_id > b.source_id ? 1 : 0);
  return { restores, unreadable_records: unreadable.sort(), no_record: noRecord.sort(), sources, origin_may_be_gone: originMayBeGone || noRecord.length > 0 };
}

export interface RestoredSourcesReport extends Omit<RestoredSourcesPlan, 'sources' | 'origin_may_be_gone'> {
  restored: boolean;
  needs_repair: boolean;
  sources: Array<RestoredSourceFinding & { pages: number | null; facts: number | null }>;
  /** Live pages that lost owner-only status: those in the sources, and those elsewhere derived from them. Null on an engine that cannot count them. */
  pages_affected: number | null;
  derived_pages: number | null;
  derived_facts: number | null;
  /** Rows derived from a row that no longer exists, and concepts and questions with no recorded input. An input deleted after the restore left no mark, so its origin cannot be told. Null when not counted. */
  untraced_rows: number | null;
  /** Concepts and questions with a recorded input. One that also had an owner-only input, deleted after the restore, looks the same. Null when not counted. */
  unsure_concepts: number | null;
}

export const lostOwnerOnly = (source: RestoredSourceFinding): boolean => OWNER_ONLY_FLAG in source.missing;

/** Refused before anything is read: a row the running role cannot see would be reported as "never restored", or its live children as orphans. */
async function assertAllRowsReadable(engine: BrainEngine): Promise<void> {
  if (engine.kind === 'rust') return;
  const tables = await rowSecurityLimitedTables(engine);
  if (!tables.length) return;
  const run = `Run it as the owner of ${tables.join(', ')} (with FORCE ROW LEVEL SECURITY off).`;
  throw opError('writer_coordinator_required', `Restored sources were not checked: row-level security applies to ${tables.join(', ')} for this database role, so rows may be hidden from it; no source or row was changed.`, run, {
    docs: 'docs/guides/repair.md#restored-source-settings',
    fix: { consent: [], actor: 'user', why: 'Row-level security can hide rows from the running role, so the result could wrongly say that nothing needs a repair.', user_message: run, requires_exclusive: false },
  });
}

/** Marks need the owner_only_marks table and SQL: refused by name, before anything is changed. */
export async function assertUntracedSupported(engine: BrainEngine): Promise<void> {
  if (engine.kind === 'rust') throw opError('invalid_params', '--include-untraced is not available on the Rust engine, and neither is --reopen; no source or row was changed.', 'Leave the option out.');
  await assertAllRowsReadable(engine);
  if (!await hasMarks(engine)) throw opError('invalid_params', `--include-untraced needs database schema v${OWNER_ONLY_MARKS_SINCE} or later, and so does --reopen; no source or row was changed.`, "Upgrade this brain's database schema from its own gbrain home, then try again.");
}
const hasMarks = async (engine: BrainEngine): Promise<boolean> => Number(await engine.getConfig('version')) >= OWNER_ONLY_MARKS_SINCE;

/** Read-only: which restored sources lost a setting, and how many rows that touches. */
export async function checkRestoredSources(engine: BrainEngine): Promise<RestoredSourcesReport> {
  await assertAllRowsReadable(engine);
  const { origin_may_be_gone: originMayBeGone, ...plan } = await planRestoredSources(engine);
  const lost = plan.sources.filter(lostOwnerOnly).map(s => s.source_id);
  const counts = engine.kind !== 'rust';
  const rows = new Map(counts && plan.sources.length ? (await restoredSourceRows(engine, plan.sources.map(s => s.source_id))).map(r => [r.source_id, r]) : []);
  const derived = !counts ? null : lost.length ? await derivedFromRestoredSources(engine, lost) : { pages: 0, facts: 0 };
  const untraced = !originMayBeGone ? { rows: 0, unsure: 0 } : counts && await hasMarks(engine) ? await countUntracedRows(engine, lost) : null;
  return {
    ...plan,
    restored: plan.restores > 0 || plan.no_record.length > 0,
    needs_repair: plan.sources.some(s => s.status === 'needs_repair'),
    sources: plan.sources.map(s => ({ ...s, pages: counts ? Number(rows.get(s.source_id)?.pages ?? 0) : null, facts: counts ? Number(rows.get(s.source_id)?.facts ?? 0) : null })),
    pages_affected: derived && lost.reduce((n, id) => n + Number(rows.get(id)?.pages ?? 0), derived.pages),
    derived_pages: derived && derived.pages,
    derived_facts: derived && derived.facts,
    untraced_rows: untraced && untraced.rows,
    unsure_concepts: untraced && untraced.unsure,
  };
}

/** The pages `--include-untraced` would make owner-only. */
export async function untracedPages(engine: BrainEngine): Promise<UntracedPage[]> {
  await assertUntracedSupported(engine);
  const plan = await planRestoredSources(engine);
  return plan.origin_may_be_gone ? listUntracedPages(engine, plan.sources.filter(lostOwnerOnly).map(s => s.source_id)) : [];
}

/** Opens pages again that `--include-untraced` closed, with the rows it closed only because they derive from them. All or none. */
export async function reopenRestoredPages(engine: BrainEngine, pages: readonly UntracedPage[], opts: { apply: boolean }): Promise<number> {
  await assertUntracedSupported(engine);
  const reopen = async (tx: BrainEngine): Promise<number> => {
    const ids: string[] = [];
    for (const page of pages) {
      const id = await closedUntracedPage(tx, page);
      if (!id) throw opError('invalid_params', `${page.source_id}:${page.slug} is not a page that --include-untraced made owner-only; no page was opened.`, 'Name pages the repair closed, as <source>:<slug>.');
      ids.push(id);
    }
    if (!opts.apply) return 0;
    const opened = await reopenUntracedPages(tx, ids);
    for (const [i, id] of ids.entries()) if (await pageStillOwnerOnly(tx, id)) {
      throw opError('invalid_params', `${pages[i]!.source_id}:${pages[i]!.slug} also comes from another owner-only page or row, so it stays owner-only; no page was opened.`, 'If that page was closed by the same repair, name both.');
    }
    return opened;
  };
  return opts.apply ? engine.transaction(reopen) : reopen(engine);
}

export interface RestoredSourcesRepair { repaired: Array<{ source_id: string; set: SourceConfig }>; marked_rows: number }

/** Puts back what the check names, for `only` or for every source that needs it. Each source is read again under its row lock. */
export async function repairRestoredSources(engine: BrainEngine, opts: { only?: readonly string[]; includeUntraced?: boolean }): Promise<RestoredSourcesRepair> {
  if (opts.includeUntraced) await assertUntracedSupported(engine);
  const result = await engine.transaction(async tx => {
    await assertAllRowsReadable(tx);
    const wanted = (plan: RestoredSourcesPlan) => plan.sources.filter(s => s.status === 'needs_repair' && (!opts.only?.length || opts.only.includes(s.source_id)));
    if (engine.kind !== 'rust') for (const { source_id } of wanted(await planRestoredSources(tx))) await lockRestoredSource(tx, source_id);
    const plan = await planRestoredSources(tx);
    const repaired: RestoredSourcesRepair['repaired'] = [];
    for (const { source_id, missing } of wanted(plan)) {
      if (!await tx.updateSourceConfig(source_id, missing)) throw new Error(`source ${source_id} went away during the repair; nothing was changed`);
      repaired.push({ source_id, set: missing });
    }
    return { repaired, marked_rows: opts.includeUntraced && plan.origin_may_be_gone ? await markUntracedRows(tx) : 0 };
  });
  // The brain holds an owner-only source again: a delete trigger missing until now would let a later delete leave no mark.
  if (engine.kind !== 'rust' && (result.marked_rows || result.repaired.some(r => OWNER_ONLY_FLAG in r.set))) await ensureOwnerOnlyMarkTriggersAtRun(engine, true);
  return result;
}
