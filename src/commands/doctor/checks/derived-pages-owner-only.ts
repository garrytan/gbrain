/**
 * GST-7149: derived_pages_owner_only. Counts the pages only the owner reads because of a page they were derived from, and
 * those of them the rule before migration v360 left readable (countDerivedHidden, src/commands/access-derived.ts), so an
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
  if (ctx.remote) return [infoCheck(NAME, 'Counted on the brain host only: gbrain doctor --only derived_pages_owner_only.', 'not_applicable')];
  try {
    const { total, newly_hidden } = await countDerivedHidden(connectedEngine(ctx), undefined, STATEMENT_MS);
    if (!total) return [{ name: 'derived_pages_owner_only', status: 'ok', message: 'No page is kept to the owner because of a page it was derived from.', details: { total, newly_hidden } }];
    return [infoCheck(NAME, `${total} page(s) are read only by the owner because of a page they were derived from. `
      + `${newly_hidden} of them could be read by other callers before gbrain followed a page's origins the whole way; gbrain access derived lists them (marked new) with the page that keeps each one private.`,
    'ok', agentFix(['gbrain', 'access', 'derived', '--json'], 'Read-only: lists each page, the way to the private page behind it, and why that one is private.', NAME), { total, newly_hidden })];
  } catch (error) {
    return [checkError(NAME, 'count the pages kept to the owner because of a page they were derived from', error)];
  }
}

export const derivedPagesOwnerOnlyEntry: DoctorEntry = {
  name: 'derived_pages_owner_only',
  emits: ['derived_pages_owner_only'],
  run: runDerivedPagesOwnerOnly,
};
