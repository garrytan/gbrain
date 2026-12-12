/**
 * Doctor search and knowledge reads (src/core/engine-sql/doctor-search.ts), served from the page, alias, body, link,
 * source and projection-queue records each check reads (rust/crates/gbrain-store/src/cli_reads/doctor_search.rs,
 * rust/docs/store/cli-reads-doctor-search.md). This file serves only the atom extraction backlog count
 * (rust/crates/gbrain-store/src/link_queries/atom_backlog.rs).
 *
 * Export only BrainEngine members from this file: index.ts spreads the whole module into STORE_MEMBERS.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const countAtomExtractionBacklog: Member<'countAtomExtractionBacklog'> = async (brain, query) =>
  storeCall({ member: 'countAtomExtractionBacklog' }, async () => Number(await brain.countAtomExtractionBacklog(query)));
