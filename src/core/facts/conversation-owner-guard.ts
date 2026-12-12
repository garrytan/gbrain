/**
 * GST-3216 PR 3: a conversation fact lands on the brain's owner only when the page proves who the owner is.
 *
 * The extractor names subjects from speaker labels and text, and a label is not identity: a meeting recorder puts its
 * owner's name on every line it captured, and an agent's brief sits in the user's seat. So a fact whose subject is the
 * owner entity (`ownerIdentity`, for the member the page's source belongs to) keeps it only when the page carries a
 * trusted `speaker_owner` marker (speaker-owner.ts) and:
 *   - the owner asserted it (`attributed_to` user, or no attribution): a turn by the marker's label is in the window,
 *     as the page's own parser read it;
 *   - someone else asserted it about the owner (`assistant`, `other`): the marker alone, since it proves which speaker
 *     the owner is.
 * Otherwise the fact keeps no subject and is stored on the page with the note `speaker unknown`, so it stays visible.
 * A subject that mention inference found (a name in the text) never makes the owner. Nothing reads less: the guard
 * only withholds a subject, never the fact.
 */
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { ownerIdentity, RESERVED_OWNER_SLUG, type OwnerIdentity } from '../identity/owner.ts';
import { MEMBER_PAGE_PREFIX } from '../access/principals.ts';
import { readSpeakerOwners, sourceSpeakerOwnerStamp, speakerOwnerLabel, type SpeakerOwnerBasis } from '../identity/speaker-owner.ts';
import type { ConversationSegment } from './conversation-types.ts';
import type { FactAttribution } from '../engine.ts';
import { appendContextNote } from './subject-infer.ts';
import { getMember } from '../access/members.ts';
import { checkBackgroundChatSource, type BackgroundChatSourceRef } from '../background-chat-policy.ts';

export const SPEAKER_UNKNOWN_NOTE = 'speaker unknown';
export const OWNER_MENTION_UNVERIFIED_NOTE = 'owner mention unverified';
export const OWNER_RELINK_NOTE = 'owner relinked from speaker_owner';
export const OWNER_FALLBACK_NOTE = 'owner bound from speaker_owner';
export const OWNER_MOVE_NOTE = 'owner entity moved';

/**
 * The owner entity a page's facts may land on, the other pages that also count as the owner (each person page carrying
 * an owner identifier, such as a directory entry; never edited), and the owner's speaker label when the page proves it.
 * `names` is the owner card the extractor gets on such a page: the owner's name, aliases and email addresses, so it
 * knows the owner when other speakers name them. It never proves who spoke; only the label does.
 */
export interface ConversationOwner { entity: string; also: string[]; label: string | null; basis?: SpeakerOwnerBasis | null; names?: string[]; contributingRefs?: BackgroundChatSourceRef[] }

/** Names on the owner card at most: a page's aliases list can be long, and the line rides every window. */
export const OWNER_CARD_NAMES_CAP = 8;

export async function sourceIdentity(engine: BrainEngine, sourceId: string): Promise<OwnerIdentity> {
  const stamp = await sourceSpeakerOwnerStamp(engine, sourceId);
  return ownerIdentity(engine, stamp?.member ? { member: stamp.member } : {});
}

/**
 * The owner entity and every other page that counts as the owner, in the conversation's source: a fact names a page of
 * its own source, so a page at the owner page's slug in another source is someone else. The entity is the owner page when
 * it lives in this source, else the one person page here carrying an owner identifier, else the owner member's page (or
 * memory/owner). The other homes are each person page here carrying an owner identifier, the reserved memory/owner page
 * and the owner member's page, so a fact the extractor files on any owner home is guarded.
 */
export const ownerOf = (identity: OwnerIdentity, sourceId: string): Omit<ConversationOwner, 'label'> => {
  const pages = identity.pages.filter(p => p.source_id === sourceId).map(p => p.slug);
  const fallback = identity.member ? `${MEMBER_PAGE_PREFIX}${identity.member}` : RESERVED_OWNER_SLUG;
  const entity = identity.entity.source_id === null || identity.entity.source_id === sourceId ? identity.entity.slug
    : pages.length === 1 ? pages[0]! : fallback;
  const homes = [...pages, RESERVED_OWNER_SLUG, fallback];
  return { entity, also: [...new Set(homes)].filter(slug => slug !== entity) };
};

/** The owner for a source's pages: the identity of the member the source belongs to, else of the brain's owner. */
export async function sourceOwner(engine: BrainEngine, sourceId: string): Promise<Omit<ConversationOwner, 'label'>> {
  return ownerOf(await sourceIdentity(engine, sourceId), sourceId);
}

const listed = (value: unknown): unknown[] => {
  const parsed = typeof value === 'string' && value.startsWith('[') ? (() => { try { return JSON.parse(value); } catch { return value; } })() : value;
  return Array.isArray(parsed) ? parsed : [parsed];
};

/**
 * The owner card: the owner member's display name, the owner page's title and frontmatter aliases (the page in the
 * conversation's source when the owner page has none of its own), and the owner's email identifiers, each a short
 * single-line name, without the speaker label itself, at most OWNER_CARD_NAMES_CAP.
 */
export async function ownerCardWithRefs(
  engine: BrainEngine,
  sourceId: string,
  identity: OwnerIdentity,
  label: string,
  opts: { requireBackgroundChatPermitted?: boolean } = {},
): Promise<{ names: string[]; contributingRefs: BackgroundChatSourceRef[] }> {
  const raw: unknown[] = [];
  const contributingRefs: BackgroundChatSourceRef[] = [];
  const bgOnly = opts.requireBackgroundChatPermitted === true;
  if (identity.member) raw.push((await getMember(engine, identity.member))?.display_name);
  const entitySourceId = identity.entity.source_id ?? sourceId;
  let entityAllowed = true;
  if (bgOnly) {
    const v = await checkBackgroundChatSource(engine, entitySourceId);
    entityAllowed = v.permitted;
    if (v.permitted) contributingRefs.push({ sourceId: entitySourceId, expectedIncarnation: v.incarnation });
  }
  if (entityAllowed) {
    const page = await engine.getPage(identity.entity.slug, { sourceId: entitySourceId });
    if (page) raw.push(page.title, ...listed(page.frontmatter?.aliases));
  }
  for (const id of identity.identifiers) {
    if (id.kind === 'member_link') continue;
    if (bgOnly && id.source_id) {
      const v = await checkBackgroundChatSource(engine, id.source_id);
      if (!v.permitted) continue;
      contributingRefs.push({ sourceId: id.source_id, expectedIncarnation: v.incarnation });
    }
    raw.push(id.value);
  }
  const seen = new Set([label.toLowerCase()]);
  const names: string[] = [];
  for (const value of raw) {
    const name = speakerOwnerLabel(value);
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    names.push(name);
    if (names.length === OWNER_CARD_NAMES_CAP) break;
  }
  return { names, contributingRefs };
}

export async function ownerCardNames(
  engine: BrainEngine,
  sourceId: string,
  identity: OwnerIdentity,
  label: string,
  opts: { requireBackgroundChatPermitted?: boolean } = {},
): Promise<string[]> {
  return (await ownerCardWithRefs(engine, sourceId, identity, label, opts)).names;
}

const GENERIC_OWNER_SELF_REFS = new Set(['user', 'owner', 'self', 'me', 'the user', 'the owner']);
const ASSISTANT_SPEAKER_LABELS = new Set(['assistant', 'ai', 'system', 'claude', 'codex', 'chatgpt', 'gemini', 'model', 'bot']);

/** True when a speaker label is a known 1-on-1 AI assistant display label (only admitted on session_user/export_user pages). */
export function isAssistantSpeakerLabel(speaker: string): boolean {
  return ASSISTANT_SPEAKER_LABELS.has(speaker.trim().toLowerCase());
}

/** Whether a subject is the owner: the owner entity or another page that counts as the owner. */
export const isOwnerSubject = (owner: Omit<ConversationOwner, 'label'>, slug: string | null | undefined): boolean =>
  !!slug && (slug === owner.entity || owner.also.includes(slug));

/** Whether the page's trusted speaker_owner label spoke in this conversation segment. */
export const ownerSpokeInSegment = (owner: Pick<ConversationOwner, 'label'>, seg: Pick<ConversationSegment, 'messages'>): boolean =>
  owner.label !== null && seg.messages.some(m => m.speaker === owner.label);

/**
 * Whether the page's trusted speaker_owner label spoke in this segment and no other human speaker appeared.
 * Assistant display-name labels are admitted only on 1-on-1 AI transcript pages (`session_user` and `export_user`);
 * on multi-sender sources (Gmail, iMessage) every distinct non-owner sender counts as another human.
 */
export function ownerIsSoleNonAssistantSpeaker(owner: Pick<ConversationOwner, 'label' | 'basis'>, seg: Pick<ConversationSegment, 'messages'>): boolean {
  if (!ownerSpokeInSegment(owner, seg)) return false;
  const allowAssistantLabels = owner.basis === 'session_user' || owner.basis === 'export_user';
  return seg.messages.every(m => m.speaker === owner.label
    || (allowAssistantLabels && ASSISTANT_SPEAKER_LABELS.has(m.speaker.trim().toLowerCase())));
}

/** Whether an extractor-emitted entity_slug is a generic owner self-reference ("user", "owner", "self", "me"). */
export function isGenericOwnerSelfRef(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return GENERIC_OWNER_SELF_REFS.has(raw.trim().toLowerCase());
}

/** Whether an extractor-emitted entity_slug explicitly names the page's non-generic trusted speaker_owner label. */
export function isOwnerLabelRef(owner: Pick<ConversationOwner, 'label'>, raw: string | null | undefined): boolean {
  if (!raw || owner.label === null || isGenericOwnerSelfRef(owner.label)) return false;
  const trimmed = raw.trim().toLowerCase();
  return trimmed !== '' && trimmed === owner.label.trim().toLowerCase();
}

export async function conversationOwner(
  engine: BrainEngine,
  sourceId: string,
  page: Pick<Page, 'slug'>,
  opts: { requireBackgroundChatPermitted?: boolean } = {},
): Promise<ConversationOwner> {
  const [read] = await readSpeakerOwners(engine, [{ source_id: sourceId, slug: page.slug }]);
  const identity = await sourceIdentity(engine, sourceId);
  if (read?.status !== 'trusted') return { ...ownerOf(identity, sourceId), label: null, basis: null };
  const label = read.marker!.label;
  const basis = read.marker!.basis;
  const { names, contributingRefs } = await ownerCardWithRefs(engine, sourceId, identity, label, opts);
  return {
    ...ownerOf(identity, sourceId),
    label,
    basis,
    ...(names.length ? { names } : {}),
    ...(contributingRefs.length ? { contributingRefs } : {}),
  };
}

/** One fact row after the guard; `inferred` marks a subject mention inference supplied. A kept owner fact goes to the owner entity. */
export function guardOwnerFact<T extends { entity_slug?: string | null; attributed_to?: FactAttribution | null; context?: string | null }>(
  row: T, owner: ConversationOwner, seg: Pick<ConversationSegment, 'messages'>, inferred: boolean, opts?: { ownerSpoke?: boolean }): T {
  if (!isOwnerSubject(owner, row.entity_slug)) return row;
  const spoke = opts?.ownerSpoke ?? ownerSpokeInSegment(owner, seg);
  const thirdParty = row.attributed_to === 'assistant' || row.attributed_to === 'other';
  if (!inferred && owner.label !== null && (thirdParty || spoke)) return { ...row, entity_slug: owner.entity };
  const context = appendContextNote(row.context, SPEAKER_UNKNOWN_NOTE);
  return { ...row, entity_slug: null, context: inferred ? appendContextNote(context, OWNER_MENTION_UNVERIFIED_NOTE) : context };
}
