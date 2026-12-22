/**
 * saved-page-check: whether a saved email page may stay when its thread gets no page any more (all automated senders, or
 * ingest tier none). It stays exactly as it is while every message on it is still in Gmail.
 */
import { neutralizeOutsideText } from '../outside-content.ts';
import { wholeBodySnapshot } from '../persistence/segmented-apply.ts';
import type { GoogleSyncDeps } from './sweep-shared.ts';
import { redactMailSecrets } from './gmail-redact.ts';
import { isPrivateAddress, type PrivateSenders } from './ingest-tiers.ts';
import { pageLabelIds } from './loops-exclusion.ts';
import { hasExcludedGmailPageLabel, isExcludedGmailMessage, type GmailThreadData } from './types.ts';

/**
 * Whether a saved page holds a message its thread no longer shows: deleted, or now a draft, trash or spam message. Its
 * ids are `message_ids`, or on a page saved before those were recorded the ids its citations link to; when those do not
 * add up to its message count, any excluded message in the thread counts, and so does a thread that got shorter. A
 * thread gbrain.io cut to fit may leave out a message that is still in Gmail, so there only a message it reports as
 * excluded counts. A page saved with a draft, trash or spam label always counts.
 */
function holdsRemovedMessage(fm: Record<string, unknown>, body: string, thread: GmailThreadData): boolean {
  if (hasExcludedGmailPageLabel(pageLabelIds(fm))) return true;
  let ids = Array.isArray(fm.message_ids) ? fm.message_ids.map(String) : [];
  let count = ids.length;
  if (count === 0) {
    ids = [...body.matchAll(/^\[Source: email "[^\n]*#inbox\/([A-Za-z0-9]+)\)$/gm)].map((m) => m[1]!);
    count = Number(fm.message_count);
    if (ids.length === 0 && count === 1 && typeof fm.message_id === 'string') ids = [fm.message_id];
  }
  const complete = ids.length > 0 && ids.length === count;
  if (thread.messages.some((m) => m.omitted)) return (thread.excludedMessageIds ?? []).some((id) => !complete || ids.includes(id));
  const visible = new Set(thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds)).map((m) => m.id));
  return ids.some((id) => !visible.has(id))
    || (!complete && ((thread.excludedMessageCount ?? 0) > 0 || visible.size < thread.messages.length || count > visible.size));
}

/** Whether a page names someone on the private-senders list and is not yet stored the way a private thread is. */
function namesPrivateSender(list: PrivateSenders | null | undefined, fm: Record<string, unknown>): boolean {
  const { participants } = fm;
  return list != null && Array.isArray(participants) && participants.some((a) => isPrivateAddress(String(a), list))
    && !(fm.visibility === 'private' && String(fm.extract_atoms) === 'false' && String(fm.facts_backstop) === 'false');
}

/** Whether a page holds text the redaction setting replaces: it was saved before the setting was on. A line the redacted thread still shows as it is does not count. */
function holdsUnredactedText(body: string, thread: GmailThreadData): boolean {
  const redacted = new Set(redactMailSecrets(body, thread.messages.map((m) => m.subject).join('\n')).split('\n'));
  const shown = new Set(thread.messages.flatMap((m) => neutralizeOutsideText(m.bodyText).split('\n')));
  return body.split('\n').some((line) => !redacted.has(line) && !shown.has(line));
}

/** Whether the page leaves: a message on it was removed, it names a listed sender and is not private, or it shows text the redaction setting replaces. */
export async function savedPageIsStale(deps: GoogleSyncDeps, page: { slug: string; frontmatter: unknown }, thread: GmailThreadData): Promise<boolean> {
  const fm = (typeof page.frontmatter === 'string' ? JSON.parse(page.frontmatter) : page.frontmatter ?? {}) as Record<string, unknown>;
  const saved = await wholeBodySnapshot(deps.engine, await deps.engine.readPageSnapshot(page.slug, { sourceId: deps.sourceId }), 'Gmail saved page');
  const body = saved?.page.compiled_truth ?? '';
  return holdsRemovedMessage(fm, body, thread) || namesPrivateSender(deps.privateSenders, fm)
    || (deps.redactCredentials === true && holdsUnredactedText(body, thread));
}
