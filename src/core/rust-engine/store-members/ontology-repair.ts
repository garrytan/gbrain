import { REKEY_WHERE_SHAPES,REKEY_ENTITY_SHAPES,REKEY_SMS_SHAPES,type RekeyMove } from '../../engine-sql/ontology-repair.ts';
import type { BrainEngine } from '../../engine.ts';
import { refuseMember,storeCall,type StoreMember } from './common.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
function wholeIds(member: string, ...lists: readonly (readonly number[])[]): void {
  for (const ids of lists) for (const id of ids) if (!Number.isSafeInteger(id)) refuseMember(member, 'a fact id that is not an integer');
}

export const repointSupersededToKept: Member<'repointSupersededToKept'> = async (brain, ids, keeps) => {
  wholeIds('repointSupersededToKept', ids, keeps);
  await storeCall({ member: 'repointSupersededToKept' }, () => brain.repointSupersededToKept({ ids, keeps }));
};

export const clearOntologySlots: Member<'clearOntologySlots'> = async (brain, ids) => {
  wholeIds('clearOntologySlots', ids);
  await storeCall({ member: 'clearOntologySlots' }, () => brain.clearOntologySlots({ ids }));
};

export const deleteRekeyLosers: Member<'deleteRekeyLosers'> = async (brain, ids) => {
  wholeIds('deleteRekeyLosers', ids);
  await storeCall({ member: 'deleteRekeyLosers' }, () => brain.deleteRekeyLosers({ ids }));
};

const WHERE_NAMES = ['entity_unfenced', 'unbacked_id', 'entity_off_page', 'entity', 'page', 'page_live', 'ids'] as const;

const ENTITY_NAMES = ['param3', 'own', 'param2'] as const;

const SMS_NAMES = ['own', 'param3', 'param2'] as const;

function shapeName<N extends string>(text: string, shapes: readonly string[], names: readonly N[]): N {
  const at = shapes.indexOf(text);
  if (at < 0) throw new Error(`rekey move is not one of the supported shapes: ${text}`);
  return names[at]!;
}

function paramText(member: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return refuseMember(member, 'a re-key parameter that is not text, a number or null');
}

function idsText(where: string, value: unknown): string | null {
  if (where !== 'f.id = ANY($2::bigint[])') return null;
  if (!Array.isArray(value)) return refuseMember('listRekeyLosers', 'an id list that is not an array');
  wholeIds('listRekeyLosers', value as readonly number[]);
  return JSON.stringify(value);
}

export const listRekeyLosers: Member<'listRekeyLosers'> = (brain, sourceId, move: RekeyMove) => {
  const args = {
    sourceId,
    where: shapeName(move.where, REKEY_WHERE_SHAPES, WHERE_NAMES),
    entity: shapeName(move.entity, REKEY_ENTITY_SHAPES, ENTITY_NAMES),
    sms: shapeName(move.sms, REKEY_SMS_SHAPES, SMS_NAMES),
    params: [idsText(move.where, move.params[0]) ?? paramText('listRekeyLosers', move.params[0]), paramText('listRekeyLosers', move.params[1])],
  };
  return storeCall({ member: 'listRekeyLosers' }, () => brain.listRekeyLosers(args));
};
