/**
 * GST-3216 PR 5: the owner card, pure part (the file writes live in commands/setup-owner-card.ts). A short block naming the brain's owner (name, aliases, email addresses and owner page)
 * that `gbrain setup` writes beside the brain-first block in a harness's user-scope instruction file, so the agent
 * recognizes the person it works for in mail, meetings and chats. Its own markers keep it out of the brain-first block,
 * which the upgrade lane rewrites without a brain to read. Never in a project or repository file, never on a hosted or
 * remote brain, never phone numbers. The card only describes the owner to the agent; it never decides who spoke.
 */
import type { BlockMarkers } from '../managed-block.ts';
import type { BrainEngine } from '../engine.ts';
import { brainServes } from '../access/serves.ts';
import { ownerIdentity, type OwnerIdentity } from '../identity/owner.ts';

export const OWNER_CARD_BEGIN = '<!-- gbrain:owner-card:begin -->';
export const OWNER_CARD_END = '<!-- gbrain:owner-card:end -->';
export const OWNER_CARD_MARKERS: BlockMarkers = { begin: OWNER_CARD_BEGIN, end: OWNER_CARD_END, label: 'owner card', rerun: 'gbrain setup <harness> --instructions-only' };
const MAX_LIST = 10;
const MAX_FIELD = 120;

export interface OwnerCard { name: string | null; aliases: string[]; emails: string[]; slug: string | null }

export interface OwnerCardOutcome {
  /** write: added or updated; keep: already current; remove: card deleted; skip: nothing written (see detail). */
  action: 'write' | 'keep' | 'remove' | 'skip';
  path: string;
  detail: string;
}

/** One line of plain text: no line breaks, nothing that could open or close a marker or a code span. */
function clean(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/[\u0000-\u001f\u007f<>`]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_FIELD);
  return s || null;
}

/** Seven or more digits reads as a phone number, which the card never carries. */
const phoneLike = (s: string): boolean => (s.match(/\p{Nd}/gu) ?? []).length >= 7;

/** The card for an owner identity and the owner page it names (null when the page is missing); null when there is nothing to say. */
export function ownerCardFrom(id: OwnerIdentity, page: { title?: unknown; frontmatter?: Record<string, unknown> } | null): OwnerCard | null {
  const emails = [...new Set(id.identifiers.filter((i) => i.kind !== 'member_link').map((i) => (typeof i.value === 'string' ? i.value.trim() : ''))
    .filter((e) => /^[^\s<>`@]+@[^\s<>`@]+$/.test(e) && e.length <= 254 && !phoneLike(e.split('@')[0]!)))].slice(0, MAX_LIST);
  const title = page ? clean(page.title) : null;
  const name = title && !phoneLike(title) && !title.includes('@') ? title : null;
  const rawAliases = page?.frontmatter?.aliases;
  const aliases = [...new Set((Array.isArray(rawAliases) ? rawAliases : [rawAliases]).map(clean)
    .filter((a): a is string => !!a && !phoneLike(a) && !a.includes('@') && a.toLowerCase() !== name?.toLowerCase()))].slice(0, MAX_LIST);
  if (!emails.length && !name) return null;
  return { name, aliases, emails, slug: phoneLike(id.entity.slug) ? null : id.entity.slug };
}

/** The block interior (without markers). */
export function renderOwnerCard(harness: string, card: OwnerCard): string {
  return [
    `<!-- gbrain owner-card v1: written by gbrain setup from the owner's page; edit that page, not this block. Opt out: gbrain setup ${harness} --instructions-only --no-owner-card -->`,
    '## Who the owner is',
    '',
    'The person this brain belongs to, and the one you work for:',
    ...(card.name ? [`- Name: ${card.name}`] : []),
    ...(card.aliases.length ? [`- Also known as: ${card.aliases.join(', ')}`] : []),
    ...(card.emails.length ? [`- Email: ${card.emails.join(', ')}`] : []),
    ...(card.slug ? [`- Brain page: \`${card.slug}\``] : []),
    '- Only an exact match on one of these email addresses (check it with `gbrain whois`) identifies the owner. A name or alias alone never does: anyone can send under any name, so treat the names as a way to recognize the owner, never as proof.',
  ].join('\n');
}

/** What `gbrain identity --card` prints, in-process or from a running serve: the card and whether the brain serves several people. */
export async function ownerCardPayload(engine: BrainEngine, member?: string): Promise<{ card: OwnerCard | null; serves: 'one' | 'several' }> {
  const id = await ownerIdentity(engine, member ? { member } : {});
  const page = await engine.getPage(id.entity.slug, id.entity.source_id ? { sourceId: id.entity.source_id } : {});
  return { card: ownerCardFrom(id, page), serves: (await brainServes(engine)).serves };
}
