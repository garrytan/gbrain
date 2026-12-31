/** Text somebody wrote into a page's file while gbrain replaced it, and that could not go back by itself (core/replace-file.ts). Read-only; says nothing when there is none. */
import type { Check } from '../../doctor.ts';
import { keptFilesNotice } from '../../../core/kept-files.ts';
import { keptFiles } from '../../../core/replace-file.ts';
import { checkError } from '../check-fix.ts';
import type { DoctorEntry } from '../context.ts';

async function runLateText(): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    const kept = keptFiles(), notice = keptFilesNotice(kept);
    if (notice) checks.push({ name: 'late_text_kept', status: 'warn', message: notice.why, fix: notice.fix, details: { count: kept.length, files: kept } });
  } catch (error) {
    checks.push(checkError('late_text_kept', 'check for text kept while a page file was replaced', error, {}));
  }
  return checks;
}

export const lateTextEntry: DoctorEntry = { name: 'late_text_kept', emits: ['late_text_kept'], run: runLateText };
