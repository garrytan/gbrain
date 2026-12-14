/** Part 7b (7.5 fence and timeline scans): the SQL facade of group f, merged into Part7b7375SqlMembers (part7b-7375-facade.ts). */
import type { BrainEngine } from '../engine.ts';
import type { AtomFenceQuery, ContactRowQuery, TimelineMarkupQuery } from '../engine-members/part7b-7375-f.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { Part7b7375Base } from './part7b-7375-base.ts';
import * as scans from './part7b-7375-f.ts';

/**
 * The engine's own `executeRaw`, looked up on `engine` at each statement: the two atom reads keep the statement deadline Postgres gives it
 * (PGLite ignores `timeoutMs`, as on master). `engine` is the facade's `this` at call time, never a getter's: through the doctor's deadline
 * wrapper a getter runs on the raw engine, so a getter that captured `this.executeRaw` would lose the wrapper's bound.
 */
const engineRawOf = (engine: Pick<BrainEngine, 'executeRaw'>): EngineRawRead =>
  (<R = Record<string, unknown>>(sql: string, params?: unknown[], opts?: { timeoutMs?: number }) => engine.executeRaw<R>(sql, params, opts)) as EngineRawRead;

export class Part7b7375FenceScansSqlMembers extends Part7b7375Base {
  /** The raw read of the scans that ran `engine.executeRaw` on master, guarded for abort refusal. */
  private get _fenceRaw(): EngineRawRead {
    const exec = this._part7bSql;
    return (<R = Record<string, unknown>>(sql: string, params?: unknown[]) => exec.executeRaw<R>(sql, params)) as EngineRawRead;
  }
  /** The deadline-bound reader of the two atom reads, built on the `engine` the read was called on (see `engineRawOf`), never on this method's own `this`. */
  private _fenceBoundedRaw(engine: Pick<BrainEngine, 'executeRaw'>): EngineRawRead { return engineRawOf(engine); }
  listContactRowPages(sourceIds: readonly string[], q: ContactRowQuery) { return scans.listContactRowPages(this._fenceRaw, sourceIds, q); }
  listSplitFactsPages(sourceIds: readonly string[]) { return scans.listSplitFactsPages(this._fenceRaw, sourceIds); }
  listAtomFenceCandidates(sourceIds: readonly string[], q: AtomFenceQuery) { return scans.listAtomFenceCandidates(this._fenceBoundedRaw(this), sourceIds, q); }
  listPageTruths(ids: readonly number[], opts?: { timeoutMs?: number }) { return scans.listPageTruths(this._fenceBoundedRaw(this), ids, opts?.timeoutMs); }
  listConnectorFencePages(sourceIds: readonly string[], kinds: readonly string[], segmented: boolean) { return scans.listConnectorFencePages(this._fenceRaw, sourceIds, kinds, segmented); }
  listDateBulletPages(sourceIds: readonly string[], afterId: number, slugs: readonly string[], limit: number) { return scans.listDateBulletPages(this._fenceRaw, sourceIds, afterId, slugs, limit); }
  listMaterializedMarkerPages(sourceIds: readonly string[], afterId: number) { return scans.listMaterializedMarkerPages(this._fenceRaw, sourceIds, afterId); }
  listTimelineMarkupRows(q: TimelineMarkupQuery) { return scans.listTimelineMarkupRows(this._fenceRaw, q); }
}

export interface Part7b7375FenceScansSqlMembers extends Pick<BrainEngine, 'executeRaw'> {}
