import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
import type { BeliefSuppression } from '../../engine-sql/belief-ledger.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import type { BeliefStateRowsInput, BeliefStateRows } from '../../engine-sql/belief-state.ts';
import { pagePolicyFlags } from './private-provenance.ts';
import { privatePagesFilterFragment } from '../../search/private-visibility.ts';
import { readTransactionSettings, applyTransactionSettings } from './transactions.ts';
export const readBeliefRedactions: Member<'readBeliefRedactions'> = (brain, sourceId, subjectKeys, fieldHashes) =>
  storeCall({ member: 'readBeliefRedactions', sourceId },
    () => brain.readBeliefRedactions({ sourceId, subjectKeys: [...subjectKeys], fieldHashes: [...fieldHashes] }));

interface TombstoneAnswer { fps: string[] }

export const readBeliefTombstones: Member<'readBeliefTombstones'> = async (brain, sourceId, factFps, takeFps) => {
  const answer = await storeCall({ member: 'readBeliefTombstones', sourceId },
    () => brain.readBeliefTombstones({ sourceId, factFps: [...factFps], takeFps: [...takeFps] })) as TombstoneAnswer;
  return answer.fps;
};

export const endBeliefLifetime: Member<'endBeliefLifetime'> = (brain, lifetime) =>
  storeCall({ member: 'endBeliefLifetime' }, () => brain.endBeliefLifetime(lifetime));

export const insertBeliefEvents: Member<'insertBeliefEvents'> = (brain, rows) =>
  storeCall({ member: 'insertBeliefEvents' }, () => brain.insertBeliefEvents([...rows]));

export const markBeliefCommits: Member<'markBeliefCommits'> = (brain, publicationIds) =>
  storeCall({ member: 'markBeliefCommits' }, () => brain.markBeliefCommits([...publicationIds]));

export const readBeliefFactsById: Member<'readBeliefFactsById'> = async (brain, ids) =>
  ids.length ? storeCall({ member: 'readBeliefFactsById' }, () => brain.readBeliefFactsById([...ids])) : [];

/**
 * The streams' raw state. A page's `visible` is judged by the no-caller page policy (`privatePagesFilterFragment`), as
 * the SQL read is. The writer tier is the transaction's `gbrain.write_trust_tier`; `planModePrev` is restored as the SQL
 * read restores it (null: the read switched and restored the mode itself, no net change).
 */
export const readBeliefStateRows = async function readBeliefStateRows(this: RustEngine, brain: StoreBrain, input: BeliefStateRowsInput): Promise<BeliefStateRows> {
  const rows = await storeCall({ member: 'readBeliefStateRows', sourceId: input.sourceId }, () => brain.readBeliefStateRows({ sourceId: input.sourceId,
    slugs: [...input.slugs], pageIds: [...input.pageIds], knownFp: input.knownFp, visibility: pagePolicyFlags('readBeliefStateRows', privatePagesFilterFragment('p')) })) as BeliefStateRows;
  const [writerTier] = await readTransactionSettings.call(this, brain, ['gbrain.write_trust_tier']);
  if (input.planModePrev != null) await applyTransactionSettings.call(this, brain, ['plan_cache_mode'], [input.planModePrev]);
  return { ...rows, writer_tier: writerTier ?? null };
};

// The interface types each pair as { incarnation, slug }; callers (resolveLifetimes) pass wider page needs, so only the
// two named fields cross to the store, which refuses an unknown one.
export const readOpenBeliefLifetimes: Member<'readOpenBeliefLifetimes'> = (brain, pairs) =>
  storeCall({ member: 'readOpenBeliefLifetimes' }, () => brain.readOpenBeliefLifetimes(pairs.map(({ incarnation, slug }) => ({ incarnation, slug }))));
