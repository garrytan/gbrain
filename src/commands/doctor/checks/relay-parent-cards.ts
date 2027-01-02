/**
 * `relay_parent_cards`: a card from a child's device that `gbrain relay listen`
 * could not hand to the parent, or a device whose token has expired, so that
 * the relay takes nothing but a safety alert from it. Nothing else tells the
 * parent: the child's device only sees the message expire, or a 401. Reads the
 * standalone relay SQLite file, never the brain database, and reports counts
 * only (no child, no content).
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
      counts.devices_expired ? `the token of ${counts.devices_expired} child device(s) has expired, so the relay refuses everything they send except a safety alert` : '',
      counts.devices_expiring ? `the token of ${counts.devices_expiring} child device(s) expires within 7 days` : '',
    ].filter(Boolean);
    if (parts.length === 0) return { name: NAME, status: 'ok', message: 'Every card from a child device reached the parent, or is still being handed over.', details };
    const message = `Relay: ${parts.join('; ')}.`;
    const cards = counts.alerts_lost + counts.alerts_waiting + counts.cards_lost > 0;
    const pairAgain = counts.devices_expired + counts.devices_expiring > 0
      ? ' `gbrain relay token list` shows which device. Mint a new token with the same --device and --child (`gbrain relay token mint`) and put it on the device; this clears once the device has used it. Then revoke the old token, or only that if the device is no longer in use.' : '';
    return {
      name: NAME,
      status: counts.alerts_lost || counts.alerts_waiting || counts.devices_expired ? 'fail' : 'warn',
      message: `${message}${cards ? ' Check on the child, then check that `gbrain relay listen` is running and that the parent program it calls works.' : ''}${pairAgain}`,
      details,
      fix: {
        argv: cards ? ['gbrain', 'relay', 'status', '--json'] : ['gbrain', 'relay', 'token', 'list', '--json'],
        consent: [],
        actor: 'user',
        requires_exclusive: false,
        why: cards ? 'Only a person can check on the child and repair the parent program that refused or never answered.' : 'Only a person can put a new token on the device.',
        user_message: `${message}${cards ? ' Check on the child first. Then make sure `gbrain relay listen` is running and its parent program works; waiting cards are handed over by themselves.' : ''}${pairAgain}`,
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
