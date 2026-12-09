import type { BrainEngine } from '../../engine.ts';
import { capabilityMissing } from '../errors.ts';
import type { StoreMember } from './common.ts';



type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;


/** No native cache: do not disguise the missing cache contract as a cache miss. */
export const readPageViewDigest: Member<'readPageViewDigest'> = async () => {
  throw capabilityMissing('page_body', 'readPageViewDigest');
};


/** Refuse before any write rather than acknowledge a digest that was never retained. */
export const writePageViewDigest: Member<'writePageViewDigest'> = async () => {
  throw capabilityMissing('page_body', 'writePageViewDigest');
};
