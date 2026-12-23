import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { nextReadAt, readFullReads } from '../../../core/apple-contacts/full-read.ts';
import { agentFix } from '../check-fix.ts';

/**
 * #13336: Apple Contacts sources whose last read of every contact was slow, so the next ones are spaced out and the
 * facts on person pages follow Contacts later (apple-contacts/full-read.ts). Zero-network: it reads the stored time.
 */
export async function appleContactsFullReadCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const name = 'apple_contacts_full_read', docs = 'docs/guides/apple-contacts.md#a-slow-mac';
  try {
    const reads = (await readFullReads(engine, sourceIds)).map(r => ({ source_id: r.source_id, seconds: Math.round(r.ms / 100) / 10, at: r.at, next_after: nextReadAt(r) ? new Date(nextReadAt(r)).toISOString() : null }));
    const slow = reads.filter(r => r.next_after);
    const details = { count: slow.length, sources: reads, docs };
    if (!slow.length) {
      return { name, status: 'ok', details, message: reads.length ? reads.map(r => `Apple Contacts source ${r.source_id} read every contact in ${r.seconds.toFixed(1)} s at its last run.`).join(' ') : 'No Apple Contacts source has read its contacts yet.' };
    }
    return { name, status: 'warn', details,
      message: slow.map(r => `Apple Contacts source ${r.source_id} needed ${r.seconds.toFixed(1)} s to read every contact, so company, job title and group changes reach person pages only after ${r.next_after}. Contact pages still follow every run.`).join(' '),
      fix: agentFix(['gbrain', 'sync', '--source', slow[0]!.source_id, '--full'], 'Reads every contact now and updates the person pages.', name, { docs }) };
  } catch (error) {
    return { name, status: 'warn', fix_unavailable_reason: 'check_errored', details: { count: 'unknown' },
      message: `The last read of Apple Contacts could not be read from source state: ${error instanceof Error ? error.message : String(error)}.` };
  }
}
