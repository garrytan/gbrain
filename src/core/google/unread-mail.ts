/**
 * Mail that was imported but that no model has read for promises yet (#13281), as `gbrain waiting` reports it: the
 * answer is partial while there is any, because a promise in it is not listed.
 */
import type { BrainEngine } from '../engine.ts';

export interface UnreadMail {
  source_id: string;
  threads: number;
  /** Of these: a job is waiting for them or running. */
  queued: number;
  /** Of these: older mail on a PGLite brain, read only after `gbrain loops read-older`. */
  older: number;
  /** Of these: not tried again by themselves, because every try failed or the user cancelled the job. */
  given_up: number;
  retry_command: string;
}

/** Empty when the user turned reading mail off: then nothing is missing. */
export async function readUnreadMail(engine: BrainEngine, sourceIds: string[]): Promise<{ mail: UnreadMail[]; noModel: boolean }> {
  const { readLoopsExtractionSwitch } = await import('./loops-extract.ts');
  const { readLoopsExtractDailyCap } = await import('./loops-spend.ts');
  if (!await readLoopsExtractionSwitch(engine) || (await readLoopsExtractDailyCap(engine)).capUsd <= 0) return { mail: [], noModel: false };
  const { unreadThreads } = await import('./loop-catchup.ts');
  const mail: UnreadMail[] = [];
  for (const sourceId of sourceIds) {
    const threads = await unreadThreads(engine, sourceId);
    if (threads.length > 0) mail.push({ source_id: sourceId, threads: threads.length, queued: threads.filter(t => t.state === 'queued').length, older: threads.filter(t => t.state === 'set_aside').length,
      given_up: threads.filter(t => t.state === 'idle' && t.dueMs === null).length, retry_command: `gbrain sync --source ${sourceId} --full` });
  }
  const { isAvailable } = await import('../ai/gateway.ts');
  return { mail, noModel: mail.length > 0 && !isAvailable('chat') };
}

export function unreadMailLines(mail: UnreadMail[], noModel: boolean, thinClient = false): string[] {
  const on = thinClient ? ' on the brain host' : '';
  const lines = mail.flatMap(({ source_id, threads, queued, older, given_up, retry_command }) => [
    `  - ${threads} mail thread(s) of ${source_id} were imported but not read for promises yet.`,
    ...(older > 0 ? [`    ${older} of them are older mail, read only after you agree to the cost${on}: gbrain loops read-older`] : []),
    ...(queued > 0 && !noModel ? [`    ${queued} of them wait in the queue.`] : []),
    ...(noModel || threads === older + queued ? [] : [`    ${given_up > 0 ? `${given_up} of them are not tried again by themselves: every try failed, or the job was cancelled` : `The next syncs try ${older + queued > 0 ? 'the others' : 'them'} again`}. To try now${on}: ${retry_command}`]),
  ]);
  return noModel ? [...lines, `  Reading mail for promises needs a chat model key${on}: gbrain providers list`] : lines;
}
