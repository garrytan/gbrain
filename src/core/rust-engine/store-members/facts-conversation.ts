/**
 * Group 5 facts members, conversation fact publication and relink (src/core/engine-sql/facts-conversation.ts), served from
 * the facts store (rust/crates/gbrain-store/src/facts/conversation.rs and conversation_reads.rs).
 *
 * Two members need no store call: a store write runs alone, so `lockPageById` has no row to lock, and the store always
 * keeps the `fact_relink_attempts` table, so `factRelinkAttemptsTableExists` is true. A fact id, page id or id list that
 * PGLite binds as `bigint` and the store cannot read the same way (a fraction) refuses rather than guess at PGLite's
 * cast error.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const readNewestConversationFactId: Member<'readNewestConversationFactId'> = (brain, sourceId, slug) =>
  storeCall({ member: 'readNewestConversationFactId' }, () => brain.readNewestConversationFactId({ sourceId, slug }));

export const readReextractOutcomeRow: Member<'readReextractOutcomeRow'> = (brain, sourceId, slug) =>
  storeCall({ member: 'readReextractOutcomeRow' }, () => brain.readReextractOutcomeRow({ sourceId, slug }));

/** The store keeps the `fact_relink_attempts` table on every brain (rust/crates/gbrain-store/src/facts/relink.rs). */
export const factRelinkAttemptsTableExists: Member<'factRelinkAttemptsTableExists'> = async () => true;
