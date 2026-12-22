import { PACK_GAPS_PREFIX } from './pack-headings.ts';

/** What a pack left out: saved facts, this many entity cards, newer mentions, and entities the session holds that could not be read. */
export interface PackGaps { facts: boolean; cards: number; mentions: boolean; someEntities?: true }

/**
 * One line naming what a pack left out and the call that gets each part; '' when nothing was. Cards are counted, never
 * named: a name can be a page this reader may not see, and the pack never looked at it.
 */
export function packGapLine(unread: PackGaps): string {
  const parts = [
    ...(unread.facts ? ['saved facts (call `recall`)'] : []),
    ...(unread.cards ? [`${unread.cards} entity card${unread.cards === 1 ? '' : 's'} (call \`entity\` with a name)`] : []),
    ...(unread.someEntities ? ['cards of the people and companies in this session (call `entity` with a name)'] : []),
    ...(unread.mentions ? ['newer mentions (call `entity` with a name)'] : []),
  ];
  return parts.length ? `${PACK_GAPS_PREFIX}${parts.join('; ')}. GBrain may still hold them.` : '';
}
