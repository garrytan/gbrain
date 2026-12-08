/**
 * The mention pass's statements (engine-sql/mention-pass.ts) and the gazetteer, extract snapshot and explain reads
 * (engine-sql/mention-reads.ts) on the Rust store (rust/crates/gbrain-store/src/mention_state.rs,
 * cli_reads/mention_reads.rs; rust/docs/store/mention-state.md). The two advisory locks have nothing to take: a store
 * write transaction holds the store's one writer, so they resolve at once.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

const call = <T>(member: string, run: () => Promise<unknown>): Promise<T> => storeCall({ member }, run) as Promise<T>;

export const listMentionSourceIds: Member<'listMentionSourceIds'> = (brain) => call('listMentionSourceIds', () => brain.listMentionSourceIds());
export const readPageStampTimes: Member<'readPageStampTimes'> = (brain, slugs, sourceIds) => call('readPageStampTimes', () => brain.readPageStampTimes([...slugs], [...sourceIds]));
