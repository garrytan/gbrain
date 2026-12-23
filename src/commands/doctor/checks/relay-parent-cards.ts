/**
 * `relay_parent_cards`: a card from a child's device that `gbrain relay listen`
 * could not hand to the parent. Nothing else tells the parent: the child's
 * device only sees the message expire. Reads the standalone relay SQLite file,
 * never the brain database, and reports counts only (no child, no content).
 * Hosts that never ran a relay get no row.
 */
import { existsSync } from 'node:fs';
import type { Check } from '../../doctor.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';
import { checkError, doctorVerify } from '../check-fix.ts';

const NAME = 'relay_parent_cards';

export async function buildRelayParentCardsCheck(dbPath?: string, nowMs?: number): Promise<Check | null> {
  const { resolveDefaultRelayDbPath } = await import('../../../relay/store-sqlite-open.ts');
  const path = dbPath ?? resolveDefaultRelayDbPath();
  if (!existsSync(path)) return null;
  try {
    const { countUndeliveredParentCards } = await import('../../../relay/undelivered-cards.ts');
    const counts = countUndeliveredParentCards(path, nowMs);
    const details = { ...counts };
    const parts = [
      counts.alerts_lost ? `${counts.alerts_lost} safety alert(s) never reached the parent in the last 7 days` : '',
      counts.alerts_waiting ? `${counts.alerts_waiting} safety alert(s) have waited more than 5 minutes and are still being tried` : '',
      counts.cards_lost ? `${counts.cards_lost} other request(s) or note(s) never reached the parent in the last 7 days` : '',
    ].filter(Boolean);
    if (parts.length === 0) return { name: NAME, status: 'ok', message: 'Every card from a child device reached the parent, or is still being handed over.', details };
    const message = `Relay: ${parts.join('; ')}.`;
    return {
      name: NAME,
      status: counts.alerts_lost || counts.alerts_waiting ? 'fail' : 'warn',
      message: `${message} Check on the child, then check that \`gbrain relay listen\` is running and that the parent program it calls works.`,
      details,
      fix: {
        argv: ['gbrain', 'relay', 'status', '--json'],
        consent: [],
        actor: 'user',
        requires_exclusive: false,
        why: 'Only a person can check on the child and repair the parent program that refused or never answered.',
        user_message: `${message} Check on the child first. Then make sure \`gbrain relay listen\` is running and its parent program works; waiting cards are handed over by themselves.`,
        verify: doctorVerify(NAME),
      },
    };
  } catch (err) {
    return checkError(NAME, 'read the relay store', err);
  }
}

async function runRelayParentCards(ctx: DoctorContext): Promise<Check[]> {
  if (ctx.remote) return [];
  const checks: Check[] = [];
  const check = await buildRelayParentCardsCheck();
  if (check) checks.push({ ...check, name: 'relay_parent_cards' });
  return checks;
}

export const relayParentCardsEntry: DoctorEntry = {
  name: 'relay_parent_cards',
  emits: ['relay_parent_cards'],
  run: runRelayParentCards,
};
