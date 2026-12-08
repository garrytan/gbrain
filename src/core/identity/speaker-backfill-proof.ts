import type { Page } from '../types.ts';
import { BUILTIN_PATTERNS, cleanSpeaker, EMAIL_THREAD_SPEAKER_CLEAN } from '../conversation-parser/builtins.ts';
import { loadBoundedYaml, FRONTMATTER_CLOSE_RE } from '../data-frontmatter.ts';
import { stableJson } from '../persistence/digest.ts';
import { speakerOwnerFromTurns, type SpeakerOwnerMarker, type SpeakerOwnerStamp } from './speaker-owner.ts';

export type ProofPage = Pick<Page, 'slug' | 'title' | 'type' | 'compiled_truth' | 'frontmatter' | 'source_path' | 'body_storage'> & {
  content_hash: string | null; content_author: string | null; content_author_hash: string | null;
};

const imessage = BUILTIN_PATTERNS.find(p => p.id === 'imessage-slack')!.regex;
const email = BUILTIN_PATTERNS.find(p => p.id === 'email-thread-heading')!.regex;
export const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
/** Matches imessage/render.ts speakerName punctuation stripping so colliding titles like "Me:" are caught. */
const imessageSpeaker = (text: string) => cleanSpeaker(text.replace(/[*:()[\]]/g, ' '));

export function proveStoredSpeakerOwner(page: ProofPage, sourceKind: string, stamp: SpeakerOwnerStamp | null,
  gAccount?: string | null): { marker: SpeakerOwnerMarker } | { reason: string } {
  const fm = page.frontmatter;
  if (sourceKind !== 'imessage' && sourceKind !== 'google') return { reason: 'unsupported_source' };
  if (!stamp) return { reason: 'shared_source_unowned' };
  if (Object.hasOwn(fm, 'speaker_owner')) return { reason: 'already_marked' };
  if (page.body_storage === 'segmented') return { reason: 'segmented_unsupported' };
  if (fm.core) return { reason: 'core_page' };
  if (fm.raw_transcript) return { reason: 'sidecar_unsupported' };
  if (page.content_author !== 'connector:' + sourceKind || !page.content_hash || page.content_author_hash !== page.content_hash) return { reason: 'untrusted_writer' };
  const turns: { label: string; owner: boolean }[] = [];
  if (sourceKind === 'imessage') {
    if (page.type !== 'imessage' || fm.connector !== 'imessage' || fm.source_kind !== 'imessage') return { reason: 'unsupported_page' };
    if (fm.group !== false) return { reason: 'group_unproven' };
    const title = (page.title || String(fm.title ?? '')).replace(/ \d{4}-\d{2}-\d{2}$/, '');
    if (imessageSpeaker(title).toLowerCase() === 'me') return { reason: 'label_collision' };
    for (const line of page.compiled_truth.split(/\r?\n/)) {
      const match = imessage.exec(line);
      if (!match) continue;
      const raw = match[1]!.trim();
      const label = imessageSpeaker(raw);
      if (raw !== 'Me' && label.toLowerCase() === 'me') return { reason: 'label_collision' };
      turns.push({ label, owner: raw === 'Me' });
    }
    if (!positive(fm.messages) || turns.length !== fm.messages) return { reason: 'turn_count_mismatch' };
  } else {
    if (page.type !== 'email' || !(page.source_path?.startsWith('emails/') || page.slug.startsWith('emails/'))) return { reason: 'unsupported_page' };
    const account = gAccount?.trim().toLowerCase();
    if (!account || typeof fm.account !== 'string' || fm.account.trim().toLowerCase() !== account) return { reason: 'account_mismatch' };
    if (!Array.isArray(fm.labels) || !fm.labels.includes('SENT')) return { reason: 'no_sent_label' };
    if (!positive(fm.message_count) || (Array.isArray(fm.message_ids) && fm.message_ids.length !== fm.message_count)) return { reason: 'heading_count_mismatch' };
    let arrowCount = 0;
    for (const line of page.compiled_truth.split(/\r?\n/)) {
      const match = email.exec(line);
      if (!match) continue;
      const raw = match[1]!.trim();
      if (raw.startsWith('→')) return { reason: 'sent_unproven' };
      const owner = /^##\s+→\s+/u.test(line);
      if (owner) arrowCount++;
      const address = (/^[^<>]*<([^<>\s@]+@[^<>\s@]+)>$/.exec(raw)?.[1] ?? (/^[^<>\s@]+@[^<>\s@]+$/.test(raw) ? raw : '')).toLowerCase();
      if (owner && address !== account) return { reason: 'sent_unproven' };
      if (!owner && address === account) return { reason: 'label_collision' };
      turns.push({ label: cleanSpeaker(raw, EMAIL_THREAD_SPEAKER_CLEAN), owner });
    }
    if (turns.length !== fm.message_count) return { reason: 'heading_count_mismatch' };
    // Pigeonhole proof: SENT is thread-level, every SENT message renders with '## → ', and headings match message_count 1:1.
    // Exactly one arrow heading guarantees it is Gmail SENT and no incoming message spoofed a leading arrow.
    if (arrowCount !== 1) return { reason: 'sent_unproven' };
  }
  if (!turns.some(t => t.owner)) return { reason: 'no_owner_turns' };
  const marker = speakerOwnerFromTurns(turns, sourceKind === 'imessage' ? 'is_from_me' : 'gmail_sent', stamp.member);
  return marker ? { marker } : { reason: 'label_collision' };
}

export function spliceSpeakerOwnerFrontmatter(markdown: string, marker: SpeakerOwnerMarker): string | null {
  const open = /^\uFEFF?---[ \t]*(\r?\n)/.exec(markdown);
  if (!open) return null;
  const close = FRONTMATTER_CLOSE_RE.exec(markdown.slice(open[0].length));
  if (!close) return null;
  const at = open[0].length + close.index;
  const block = markdown.slice(open[0].length, at);
  const line = 'speaker_owner: ' + JSON.stringify({ label: marker.label, basis: marker.basis, turns: marker.turns, ...(marker.member && { member: marker.member }) }) + open[1];
  try {
    const before = loadBoundedYaml(block);
    if (before != null && (typeof before !== 'object' || Array.isArray(before) || Object.hasOwn(before, 'speaker_owner'))) return null;
    const after = loadBoundedYaml(block + line) as Record<string, unknown> | null;
    if (!after || stableJson(after.speaker_owner ?? null) !== stableJson(marker)) return null;
  } catch { // silent-read-ok: malformed frontmatter fails closed to null (drift/skip in callers)
    return null;
  }
  return markdown.slice(0, at) + line + markdown.slice(at);
}
