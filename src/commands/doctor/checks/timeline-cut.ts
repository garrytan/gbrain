/**
 * `timeline_cut_by_file`: live pages whose file came in without most of its Timeline in the last 30 days and whose
 * Timeline is still that short (`persistence/timeline-cut.ts`). The fix is the first page's `gbrain revert`, behind the
 * user's yes: someone may have cut that Timeline on purpose.
 */
import type { Check } from '../../doctor.ts';
import { agentFix, checkError } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { listTimelineCuts, timelineCutFix, timelineCutText } from '../../../core/persistence/timeline-cut.ts';

const DOCS = 'docs/guides/live-sync.md#a-file-that-lost-most-of-its-timeline';
const SAMPLE = 20;

async function runTimelineCut(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    const cuts = await listTimelineCuts(connectedEngine(ctx), ctx.sourceIds ?? null);
    const details = { count: cuts.length, pages: cuts.slice(0, SAMPLE).map(cut => ({ source_id: cut.source_id, slug: cut.slug, entries_before: cut.before, entries_now: cut.now, version_id: cut.version_id })), docs: DOCS };
    const first = cuts.find(cut => !cut.by_file) ?? cuts[0];
    if (!first) {
      checks.push({ name: 'timeline_cut_by_file', status: 'ok', details, message: 'No file that came in over the last 30 days took most of the Timeline off its page.' });
      return checks;
    }
    const { argv, why, consent } = timelineCutFix(cuts);
    checks.push({ name: 'timeline_cut_by_file', status: 'warn', details, message: timelineCutText(cuts),
      fix: agentFix(argv!, why, 'timeline_cut_by_file', { ask_user: true, consent, docs: DOCS,
        user_message: `The file of ${first.slug} came in with ${first.now} of the page's ${first.before} Timeline entries. Was that on purpose, or should ${first.by_file ? 'the file from before be put back' : 'I bring back the whole page as it was before'}?` }) });
  } catch (error) {
    checks.push(checkError('timeline_cut_by_file', 'look for files that came in without most of their Timeline', error, { details: { count: 'unknown', docs: DOCS } }));
  }
  return checks;
}

export const timelineCutEntry: DoctorEntry = {
  name: 'timeline_cut_by_file',
  emits: ['timeline_cut_by_file'],
  run: runTimelineCut,
};
