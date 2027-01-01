/** Text somebody wrote into a page's file while gbrain replaced it, and that could not go back by itself (core/replace-file.ts). Read-only; says nothing when there is none. For the owner on this machine only, and not recorded in the brain: it names files. */
import type { Check } from '../../doctor.ts';
import { isOwnerHere, keptFilesNotice } from '../../../core/kept-files.ts';
import { keptFiles } from '../../../core/replace-file.ts';
import { checkError } from '../check-fix.ts';
import type { DoctorContext, DoctorEntry } from '../context.ts';

const forOwner = (ctx: DoctorContext): boolean => isOwnerHere(ctx.remote === true);

async function runLateText(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (!forOwner(ctx)) return checks;
  try {
    const kept = keptFiles(), notice = keptFilesNotice(kept);
    if (notice) checks.push({ name: 'late_text_kept', status: 'warn', message: notice.why, fix: notice.fix, details: { count: kept.length, files: kept } });
  } catch (error) {
    checks.push(checkError('late_text_kept', 'check for text kept while a page file was replaced', error, {}));
  }
  return checks;
}

export const lateTextEntry: DoctorEntry = { name: 'late_text_kept', emits: ['late_text_kept'], tier: 'quick', unrecorded: true, ownerOnly: true, appliesTo: forOwner, run: runLateText };
