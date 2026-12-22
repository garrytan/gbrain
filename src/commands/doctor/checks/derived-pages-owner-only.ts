/**
 * GST-7149: derived_pages_owner_only. Counts the pages only the owner reads because of a page they were derived from, and
 * those of them that joined with migration v360's wider rule (countDerivedHidden, src/commands/access-derived.ts), so an
 * owner whose agents stop reading a page after the upgrade learns why. Information only: the pages are hidden by design
 * and `gbrain access derived` lists them. A remote caller (run_doctor) gets no count.
 */
import type { Check } from '../../doctor.ts';
import { agentFix, checkError, infoCheck } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { countDerivedHidden } from '../../access-derived.ts';

const NAME = 'derived_pages_owner_only';
const STATEMENT_MS = 15_000;

async function runDerivedPagesOwnerOnly(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (ctx.remote) {
    checks.push(infoCheck('derived_pages_owner_only', 'Counted on the brain host only: gbrain doctor --only derived_pages_owner_only.', 'not_applicable'));
    return checks;
  }
  try {
    const { total, newly_hidden } = await countDerivedHidden(connectedEngine(ctx), undefined, STATEMENT_MS);
    if (!total) checks.push({ name: 'derived_pages_owner_only', status: 'ok', message: 'No page is kept to the owner because of a page it was derived from.', details: { total, newly_hidden } });
    else checks.push(infoCheck('derived_pages_owner_only', `${total} page(s) are read only by the owner because of a page they were derived from. `
      + `${newly_hidden} of them are new since gbrain follows a page's origins the whole way; gbrain access derived lists them (marked new) with the page that keeps each one private.`,
    'ok', agentFix(['gbrain', 'access', 'derived', '--json'], 'Read-only: lists each page, the way to the private page behind it, and why that one is private.', NAME), { total, newly_hidden }));
  } catch (error) {
    checks.push(checkError('derived_pages_owner_only', 'count the pages kept to the owner because of a page they were derived from', error));
  }
  return checks;
}

export const derivedPagesOwnerOnlyEntry: DoctorEntry = {
  name: 'derived_pages_owner_only',
  emits: ['derived_pages_owner_only'],
  run: runDerivedPagesOwnerOnly,
};
