/**
 * A classic sync imports what its Git delta names, so a file already committed that a wider selection admits (a
 * `sync.exclude` pattern removed, a `sync.include_hidden` folder added, or a one-off `--exclude` the next run does not
 * repeat) never reaches an incremental run: no later delta names it, and only `sync --full` imported it. The selection
 * a sync advances under is recorded per source with its bookmark, as `sync.metafile_pages.applied.<source>` is; a run
 * whose selection admits what the recorded one kept out adds the tree's files it newly admits to its delta once.
 */
import type { BrainEngine } from '../../core/engine.ts';
import type { SyncOpts } from '../sync.ts';

const appliedKey = (sourceId: string) => `sync.selection_applied.${sourceId}`;

/** What narrows a run's selection: its exclusions and its hidden-folder waivers, as the run applies them. */
export interface SyncSelection { exclude: string[]; includeHidden: string[] }

export function selectionOf(opts: Pick<SyncOpts, 'exclude' | 'includeHidden'>): SyncSelection {
  return { exclude: [...new Set(opts.exclude ?? [])].sort(), includeHidden: [...new Set(opts.includeHidden ?? [])].sort() };
}

/** The selection recorded with the source's bookmark, when it kept out something `current` admits; else null. */
export async function narrowerAppliedSelection(engine: Pick<BrainEngine, 'getConfig'>, sourceId: string, current: SyncSelection): Promise<SyncSelection | null> {
  const recorded = recordedSelection(await engine.getConfig(appliedKey(sourceId)));
  if (!recorded) return null;
  const widened = recorded.exclude.some(pattern => !current.exclude.includes(pattern))
    || current.includeHidden.some(pattern => !recorded.includeHidden.includes(pattern));
  return widened ? recorded : null;
}

/** A record that is not `{ exclude: string[], includeHidden: string[] }` reads as none: the run records its own. */
function recordedSelection(raw: string | null): SyncSelection | null {
  if (raw === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const strings = (value: unknown) => Array.isArray(value) && value.every(item => typeof item === 'string') ? value as string[] : null;
  const exclude = strings((parsed as Record<string, unknown>).exclude), includeHidden = strings((parsed as Record<string, unknown>).includeHidden);
  return exclude && includeHidden ? { exclude, includeHidden } : null;
}

/** Records the selection a classic sync of `sourceId` just advanced under (written with its bookmark). */
export async function recordSelectionApplied(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>, sourceId: string, selection: SyncSelection): Promise<void> {
  const next = JSON.stringify(selection);
  if ((await engine.getConfig(appliedKey(sourceId))) !== next) await engine.setConfig(appliedKey(sourceId), next);
}
