/**
 * Doctor page reads (src/core/engine-sql/doctor-pages.ts), served from the page, body, raw-data, link and source records
 * each check reads (rust/crates/gbrain-store/src/cli_reads/doctor_pages.rs, rust/docs/store/cli-reads-doctor-pages.md).
 *
 * One member answers without a store call: `countImageModalityMismatches` counts image-asset chunks that hold an image
 * vector, and the store keeps no `embedding_image` vector at all (no writer), so there are none to count (0).
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listOversizedPages: Member<'listOversizedPages'> = async (brain, minBytes) =>
  storeCall({ member: 'listOversizedPages' }, () => brain.listOversizedPages(minBytes));

export const countPagesWithMentionLinks: Member<'countPagesWithMentionLinks'> = async (brain) =>
  Number(await storeCall({ member: 'countPagesWithMentionLinks' }, () => brain.countPagesWithMentionLinks()));
