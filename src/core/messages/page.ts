/**
 * How waiting messages read on a page: one page per chat per day at `<app>/<chat-key>/<yyyy-mm-dd>`, in the inline-date
 * chat layout the conversation parser reads (`**Speaker** (YYYY-MM-DD H:MM AM): text`), as iMessage and Slack day pages
 * use. The chat key is a hash, so no phone number appears in a slug, a path or a log line. Text is only ever added: an
 * edit or a deletion is a line of its own and the first text stays. Outside text can't forge a speaker, a timeline line
 * or a gbrain marker (outside-content.ts).
 */
import { createHash } from 'node:crypto';
import { isValidTimeZone } from '../cycle/cycle-date.ts';
import { dumpFrontmatterYaml } from '../data-frontmatter.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { BUILTIN_PATTERNS } from '../conversation-parser/builtins.ts';
import { looksLikeBlockConversation } from '../conversation-parser/normalize-block.ts';
import { timelineSentinelKind } from '../markdown.ts';
import { slackDayKey } from '../slack/render.ts';
import type { ChatMessage, MessageApp } from './types.ts';

export const OWNER_SPEAKER = 'Me';

/** The stable key of a chat, free of its phone number or group ID. */
export function chatKey(app: MessageApp, chat: string): string {
  return createHash('sha256').update(`${app}:${chat}`).digest('hex').slice(0, 16);
}

export const pageSlug = (app: MessageApp, key: string, day: string): string => `${app}/${key}/${day}`;
export const messageDay = (message: Pick<ChatMessage, 'sentAt'>, timezone: string): string => slackDayKey(Date.parse(message.sentAt), timezone);

const inline = (text: string) => neutralizeOutsideText(text.replace(/\s+/g, ' ').trim());
/** A name inside the line's own anchor: no emphasis, colon, bracket or parenthesis can break out of it. */
const speakerName = (text: string) => inline(text.replace(/[*:()[\]]/g, ' '));

function wallClock(iso: string, zone: string): string {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(iso)).filter(p => p.type !== 'literal').map(p => [p.type, p.value]));
  const hour = Number(parts.hour);
  return `${parts.year}-${parts.month}-${parts.day} ${hour % 12 || 12}:${parts.minute} ${hour < 12 ? 'AM' : 'PM'}`;
}

/** A name as the conversation parser reads it: `👋 Me` and `Me` are one speaker there, so they count as one here. */
export const parsedName = (label: string): string => label.normalize('NFKD').replace(/[\p{Cf}\p{M}]/gu, '').replace(/^[^\p{L}\p{N}]+/u, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** The end of a sender's ID that tells two people of one name apart. */
const senderTail = (sender: string) => (sender.split(/[@:]/)[0] || sender).slice(-4);
/** A name with the end of its ID: for everyone the owner hasn't saved, since anyone can call himself anything. */
export const nameWithTail = (name: string, id: string): string => `${name} ·${senderTail(id)}`;

/**
 * The speaker of a message. Only a name the owner saved stands alone. What a person calls himself gets the end of his ID,
 * as do the names more than one person of the chat uses (`ambiguous`, by `speakerLabelOf`) and a contact saved as `Me`, so
 * no two people ever share a label.
 */
export function speakerOf(message: Pick<ChatMessage, 'direction' | 'sender' | 'senderName' | 'senderSaved'>, ambiguous: ReadonlySet<string> = new Set()): string {
  if (message.direction === 'out') return OWNER_SPEAKER;
  const name = message.senderName ? speakerName(message.senderName) : '';
  const tail = message.sender ? speakerName(senderTail(message.sender)) || 'other' : '';
  if (!name) return tail ? `Unknown ·${tail}` : 'Unknown';
  const parsed = parsedName(name);
  return tail && (!message.senderSaved || ambiguous.has(parsed) || parsed === OWNER_SPEAKER.toLowerCase()) ? `${name} ·${tail}` : name;
}

/** What a name counts as, for finding the names two people of a chat share. */
export const speakerLabelOf = (name: string): string => parsedName(speakerName(name));

function changeNote(message: ChatMessage, timezone: string): string {
  if (!message.change) return '';
  const when = message.change.sentAt ? ` the message of ${wallClock(message.change.sentAt, timezone)}` : ' an earlier message';
  return message.change.kind === 'edited' ? `_(changed${when} to)_ ` : `_(deleted${when} in the app; its text stays here)_`;
}

/** Which message a reply or a reaction is about; its text isn't repeated. */
function answerNote({ answers }: ChatMessage, timezone: string, ambiguous: ReadonlySet<string> | undefined, sentAt: (key: string) => string | null): string {
  if (!answers) return '';
  const at = answers.keys.reduce<string | null>((found, key) => found ?? sentAt(key), null);
  const by = answers.by ? speakerOf({ direction: 'in', ...answers.by }, ambiguous) : OWNER_SPEAKER;
  return `_(to ${at ? `the message of ${by}, ${wallClock(at, timezone)}` : `an earlier message of ${by}`})_ `;
}

/** Whether the conversation parser would take this line for the start of somebody's message. */
const startsMessage = (line: string): boolean => looksLikeBlockConversation(line) || BUILTIN_PATTERNS.some(p => [line, line.trimStart(), line.trim()].some(l => p.regex.test(l)));
/** Keeps the spaces a message ends with: a page's own end is trimmed when it is saved. */
const KEEP_END = '\u200b';

export function messageLines(message: ChatMessage, timezone: string, ambiguous?: ReadonlySet<string>, sentAt: (key: string) => string | null = () => null): string {
  // Every space and blank line stays: after 30 days the page is the only copy, and code or a poem lives by them.
  const body = neutralizeOutsideText(message.text ?? '');
  const lines = body ? body.split('\n') : [];
  for (const attachment of message.attachments) lines.push(neutralizeOutsideText(`[${inline(attachment)}]`));
  if (!lines.length && message.change?.kind !== 'deleted') lines.push('_(no text)_');
  for (let i = 1; i < lines.length; i++) if (startsMessage(lines[i]!)) lines[i] = lines[i]!.replace(/^\s*/, space => `${space}\\`);
  const text = lines.join('\n');
  return `**${speakerOf(message, ambiguous)}** (${wallClock(message.sentAt, timezone)}): ${changeNote(message, timezone)}${answerNote(message, timezone, ambiguous, sentAt)}${text}${/\s$/.test(text) ? KEEP_END : ''}`;
}

/** The start of a message as `messageLines` writes it; no line inside a message reads like one. */
const MESSAGE_START = /^\*\*(.+?)\*\* \((\d{4}-\d\d-\d\d \d{1,2}:\d\d [AP]M)\): /;

/** The messages on a page, each from its start to the next one's. */
export function messageBlocks(page: string): string[] {
  const blocks: string[] = [];
  let block: string[] | null = null;
  for (const line of page.split('\n')) {
    if (MESSAGE_START.test(line)) { if (block) blocks.push(block.join('\n')); block = [line]; } else if (!block) continue; else if (timelineSentinelKind(line.trim())) break; else block.push(line);
  }
  if (block) blocks.push(block.join('\n'));
  return blocks;
}

/** Whether a page has a message of that minute, in this time zone or in the one the page began with. */
export function hasMessageOf(page: string, at: number, timezone: string): boolean {
  const began = /^timezone: ['"]?([^\s'"]+)/m.exec(page)?.[1];
  const minutes = [timezone, ...(began && isValidTimeZone(began) ? [began] : [])].map(zone => wallClock(new Date(at).toISOString(), zone));
  return messageBlocks(page).some(block => minutes.includes(MESSAGE_START.exec(block)![2]!));
}

/**
 * What is the same for one message on two renderings of it. In a chat of two it is the side it comes from, for the other
 * one's name changes once the owner saves it; in a group a person goes by the end of his ID, or by his name without one.
 * The note on what it answers has names too, so it doesn't count. With `sender`, a group's message reads as it did before
 * the owner saved that person, when it had the end of his ID.
 */
export function sameMessage(block: string, group: boolean, sender: string | null = null): string {
  const [start, speaker, time] = MESSAGE_START.exec(block)!;
  const who = speaker === OWNER_SPEAKER ? OWNER_SPEAKER : group ? / ·([^·]+)$/.exec(sender ? nameWithTail('', sender) : speaker!)?.[1] ?? speaker! : '';
  return `${who}\u0000${time}\u0000${block.slice(start.length).replace(/^_\(to (?:the|an earlier) message of [^()\n]*\)_ /, '').replace(/[\s\u200b]+$/, '')}`;
}

export interface PageHead { app: MessageApp; key: string; day: string; timezone: string; name: string | null; group: boolean }

/** The page of a chat's first message that day, up to where the messages start. */
export function pageHead(head: PageHead): string {
  const title = [...inline(head.name ?? '')].slice(0, 120).join('') || 'Unnamed chat';
  const frontmatter = {
    type: head.app,
    title: `${title} ${head.day}`,
    date: head.day,
    timezone: head.timezone,
    connector: head.app,
    source_kind: head.app,
    trust_tier: 'external_untrusted',
    chat: head.key,
    group: head.group,
    facts_backstop: false,
  };
  return `---\n${dumpFrontmatterYaml(frontmatter, { lineWidth: 1000 })}---\n\n# ${title} ${head.day}\n\n**Chat:** ${title} · **Day:** ${head.day} (${head.timezone})\n\n`;
}
