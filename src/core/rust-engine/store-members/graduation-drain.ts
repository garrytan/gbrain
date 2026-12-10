import type { BrainEngine } from '../../engine.ts';
import type { DanglingOAuthClient } from '../../engine-sql/graduation-drain.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const hasOAuthBoundSourceColumn: Member<'hasOAuthBoundSourceColumn'> = async () => true;

export const listDanglingOAuthClients: Member<'listDanglingOAuthClients'> = async (brain) =>
  storeCall({ member: 'listDanglingOAuthClients' }, () => brain.listDanglingOauthClients()) as Promise<DanglingOAuthClient[]>;
