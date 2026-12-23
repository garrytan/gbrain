import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { readUnsavedMessages, unsavedMessagesText, UNPURGE_HINT } from '../../../core/persistence/purged-messages.ts';
import { checkError } from '../check-fix.ts';

/** How long after the newest unsaved message the check still warns. The count stays in its message after that. */
export const PURGED_NEW_MESSAGES_WARN_DAYS = 30;

/** New messages in a thread, chat or channel day the owner purged are not saved. Says how many, never whose or what. Read-only. */
export async function purgedNewMessagesCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const name = 'purged_new_messages';
  try {
    const found = await readUnsavedMessages(engine, sourceIds);
    const text = unsavedMessagesText(found);
    if (!text) return { name, status: 'ok', message: 'No new message was left out because its conversation was purged.', details: { ...found } };
    return { name, status: found.days! < PURGED_NEW_MESSAGES_WARN_DAYS ? 'warn' : 'ok', details: { ...found, docs: 'docs/guides/memory-boundaries.md#new-messages-in-a-purged-conversation' },
      message: `${text}. This is what the purge asked for. ${UNPURGE_HINT}` };
  } catch (error) {
    return checkError(name, 'count the new messages in purged conversations', error);
  }
}
