import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { SCHEMA_SQL } from '../../schema-embedded.generated.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listCapacityCounters: Member<'listCapacityCounters'> = async brain =>
  await storeCall({ member: 'listCapacityCounters' }, () => brain.listCapacityCounters()) as Awaited<ReturnType<BrainEngine['listCapacityCounters']>>;

const schemaIndexes = new Set([...SCHEMA_SQL.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][a-z0-9_]*)/gi)].map(match => match[1]));
export const readRequestIndexStates: Member<'readRequestIndexStates'> = async (brain, names) => {
  await storeCall({ member: 'readRequestIndexStates' }, () => brain.readDatabaseClock());
  return names.map(name => ({ name, valid: schemaIndexes.has(name) ? true : null, phase: null, blocks_done: null, blocks_total: null }));
};
