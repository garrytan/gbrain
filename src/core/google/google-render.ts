/**
 * google-render — pure render functions for the google source kind.
 *
 * No I/O, no engine: raw normalized data in, { relPath, markdown } out.
 * Deterministic by construction — Gmail deep links are code-generated via
 * the typed emailCitation scaffold, never composed by an LLM.
 *
 * The noise/signature rules were SPECIFIED as prose in
 * recipes/email-to-brain.md for agent-authored collectors; this is their
 * first real implementation. Keep the two in sync.
 */

import { createHash } from 'node:crypto';
import { renderAttachmentInspection, threadAttachmentReceipts } from './attachment-receipts.ts';

import { normalizeReaders } from '../access/principals.ts';
import { emailCitation } from '../output/scaffold.ts';
import { neutralizeOutsideText } from '../outside-content.ts';
import { speakerOwnerFromTurns, type SpeakerOwnerStamp } from '../identity/speaker-owner.ts';
import { BUILTIN_PATTERNS, cleanSpeaker, EMAIL_THREAD_SPEAKER_CLEAN } from '../conversation-parser/builtins.ts';
import { DEFAULT_CONTACTS_DIR, GMAIL_NO_LINK_LINE, isExcludedGmailMessage, isUnsentGmailDraft, type CalendarEventData, type ContactData, type GmailMessageMeta, type GmailThreadData } from './types.ts';

// ── Noise + signature rules (recipes/email-to-brain.md, now code) ───────────

const NOISE_SENDER_SUBSTRINGS = [
  'noreply',
  'no-reply',
  'notifications@',
  'notification@',
  'calendar-notification',
  'mailer-daemon',
  'postmaster',
  'donotreply',
  'do-not-reply',
];

/**
 * #7856: separator and localized no-reply spellings, matched against the
 * local part only (from its start or after a separator), so a person whose
 * name or domain merely contains a fragment stays a person.
 */
const NOISE_LOCAL_PART = /(?:^|[-._+])(?:no[._]reply|do[-._]not[-._]reply|no[-._]?responder|ne[-._]?pas[-._]?repondre|keine[-._]?antwort)|notifica(?:ciones|coes)$/;

/**
 * Fixed Google system addresses that carry no human obligation (#5103: the
 * Meet notes digest). Matched by EQUALITY, never as a substring, so a
 * lookalike address on another domain is still treated as a person.
 */
const GOOGLE_SYSTEM_SENDERS: ReadonlySet<string> = new Set(['gemini-notes@google.com']);

export function isNoiseSender(fromAddress: string): boolean {
  const f = fromAddress.toLowerCase();
  return GOOGLE_SYSTEM_SENDERS.has(f) || NOISE_SENDER_SUBSTRINGS.some((p) => f.includes(p))
    || NOISE_LOCAL_PART.test(f.replace(/@[^@]*$/, ''));
}

const BULK_PRECEDENCE = new Set(['bulk', 'list', 'junk']);

/**
 * #5012: mail that positively declares itself automated: `Precedence:
 * bulk|list|junk`, a `List-Id` header, or a no-reply `From` or `Reply-To`.
 * Category labels and sender guesses are deliberately not signals, so a cold
 * introduction from a real person still owes a reply.
 */
export function isPositivelyAutomated(m: GmailMessageMeta): boolean {
  return BULK_PRECEDENCE.has(m.precedence ?? '') || m.listId === true || isNoiseSender(m.fromAddress)
    || (m.replyTo ?? []).some((a) => isNoiseSender(a));
}

/**
 * Google Calendar system mail — the invitation/response/cancellation notices
 * Calendar sends ON BEHALF OF a human organiser or attendee.
 *
 * Why this needs its own predicate: the mail arrives FROM the colleague's real
 * address, so neither isNoiseSender nor `loops mute sender` can exclude it —
 * muting the address would also silence that person's genuine email. In a
 * measured audit these notices were a large fraction of all open loops, every
 * one of them a "reply owed" that no human ever expected an answer to.
 *
 * PRIMARY signal is structural: a `calendarMethod` that is one of the
 * iCalendar METHOD values (RFC 5546 — REQUEST/REPLY/CANCEL/…), which Calendar
 * stamps on all of these and which ordinary human mail never has. Only the
 * allowlisted values count: an EMPTY method ('' — an .ics-ish part was seen
 * but no iCalendar METHOD was found, e.g. a human attaching an invite file)
 * and an unrecognised value are both deliberately NOT trusted as a stamp —
 * classifying them as system silenced genuine human questions, which could
 * then neither open nor close loops.
 *
 * The subject prefix is a deliberate FALLBACK, reached when no usable MIME
 * method was captured for the message. It is anchored to the start of the
 * subject and refuses anything carrying a Re:/Fwd: prefix, so a human forward
 * that happens to begin "Invitation: ..." still opens a loop. The prefixes
 * are Calendar's OWN localised headers only — a generic word like
 * "Notification:" is a human/vendor subject and must never match.
 */
const CALENDAR_METHODS = new Set([
  'REQUEST', 'REPLY', 'CANCEL', 'PUBLISH', 'COUNTER', 'DECLINECOUNTER', 'REFRESH', 'ADD',
]);

const CALENDAR_SUBJECT_PREFIXES = [
  // en
  'invitation:', 'updated invitation:', 'invitation with note:',
  'updated invitation with note:', 'accepted:', 'declined:', 'tentative:',
  'canceled event:', 'cancelled event:',
  // ru
  'приглашение:', 'обновлённое приглашение:', 'обновленное приглашение:',
  'принято:', 'отклонено:', 'под вопросом:', 'отменено:', 'отмена мероприятия:',
  // es / fr / de — the locales Calendar localises these headers into
  'invitación:', 'invitación actualizada:', 'aceptada:', 'rechazada:',
  'invitation mise à jour:', 'acceptée:', 'refusée:',
  'einladung:', 'aktualisierte einladung:', 'zugesagt:', 'abgesagt:',
];

const REPLY_OR_FORWARD_PREFIX = /^\s*((re|fwd?|aw|sv|vs)\s*:\s*)+/i;

export function isCalendarSystemMail(
  msg: { calendarMethod?: string | null; subject?: string },
): boolean {
  // Allowlisted iCalendar METHOD only; '' and unknown values fall through.
  if (msg.calendarMethod && CALENDAR_METHODS.has(msg.calendarMethod.trim().toUpperCase())) return true;
  const subject = (msg.subject ?? '').trim();
  // A human reply/forward is never Calendar system mail, whatever it is titled.
  if (REPLY_OR_FORWARD_PREFIX.test(subject)) return false;
  const lowered = subject.toLowerCase();
  return CALENDAR_SUBJECT_PREFIXES.some((p) => lowered.startsWith(p));
}

const SIGNATURE_PATTERNS = [
  /docusign/i,
  /dropbox sign/i,
  /hellosign/i,
  /pandadoc/i,
  /please sign/i,
  /signature needed/i,
  /ready for your signature/i,
  /everyone has signed/i,
  /you just signed/i,
];

/** Signature requests stay rendered (they're often real loops) but tagged. */
export function isSignatureRequest(subject: string, from: string): boolean {
  return SIGNATURE_PATTERNS.some((p) => p.test(subject) || p.test(from));
}

// ── HTML → text (hand-rolled; no dependency) ─────────────────────────────────

const ENTITIES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
  '&apos;': "'",
  '&nbsp;': ' ',
  '&mdash;': '—',
  '&ndash;': '–',
  '&hellip;': '…',
};

export function htmlToText(html: string): string {
  let t = html;
  t = t.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, '');
  t = t.replace(/<!--[\s\S]*?-->/g, '');
  t = t.replace(/<br\s*\/?>/gi, '\n');
  t = t.replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n');
  t = t.replace(/<li[^>]*>/gi, '- ');
  t = t.replace(/<[^>]+>/g, '');
  for (const [k, v] of Object.entries(ENTITIES)) t = t.replaceAll(k, v);
  t = t.replace(/&#(\d+);/g, (_m, d: string) => {
    const n = Number(d);
    return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
  });
  // Collapse whitespace: runs of blank lines → one; trailing spaces gone.
  t = t
    .split('\n')
    .map((l) => l.replace(/[ \t]+$/g, '').replace(/^[ \t]+/g, ''))
    .join('\n');
  t = t.replace(/\n{3,}/g, '\n\n');
  return t.trim();
}

function isForwardSeparator(trimmedLine: string): boolean {
  return /^-{2,}\s*Forwarded message\s*-{2,}$/i.test(trimmedLine) || /^Begin forwarded message:$/i.test(trimmedLine);
}

/**
 * The sender's own words in a stored message body: the text above the first
 * forward separator. `trimQuotedReply` keeps what follows it (#8719), and
 * that part was written by someone else.
 */
export function textAboveForward(text: string): string {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => isForwardSeparator(l.trim()));
  return at < 0 ? text : lines.slice(0, at).join('\n');
}

/**
 * Trim quoted-reply tails: trailing '>'-quoted runs and the "On ... wrote:"
 * marker line and everything after it. Conservative — only the TAIL is cut,
 * inline quotes mid-message survive. A forward separator (Gmail, Apple Mail)
 * before any reply marker keeps the whole body (#8719): forwarded content is
 * new to the brain, while a reply's quoted tail repeats a message of the thread.
 */
export function trimQuotedReply(text: string): string {
  const lines = text.split('\n');
  // Find the "On <date>, <name> wrote:" or Original Message marker.
  let cut = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (isForwardSeparator(l)) return text.trim();
    if (/^On .{4,80} wrote:$/.test(l) || /^-{2,}\s*Original Message\s*-{2,}$/i.test(l)) {
      cut = i;
      break;
    }
  }
  let trimmed = lines.slice(0, cut);
  // Drop a trailing run of quoted lines (and blanks between them).
  let end = trimmed.length;
  while (end > 0) {
    const l = trimmed[end - 1].trim();
    if (l === '' || l.startsWith('>')) end--;
    else break;
  }
  trimmed = trimmed.slice(0, end);
  return trimmed.join('\n').trim();
}

// ── Thread page ──────────────────────────────────────────────────────────────

export function sha8(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 8);
}

export function subjectSlug(subject: string): string {
  const s = subject
    .replace(/^((re|fwd?|aw):\s*)+/i, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return s || 'no-subject';
}

function yamlStr(v: string): string {
  return JSON.stringify(v);
}

function yamlList(v: string[]): string {
  if (v.length === 0) return '[]';
  return `\n${v.map((s) => `  - ${yamlStr(s)}`).join('\n')}`;
}

/**
 * Stable path per thread: keyed on the FIRST message's date + de-prefixed
 * subject + sha8(threadId), so re-renders upsert the same page forever.
 */
export function threadRelPath(thread: GmailThreadData): string {
  const anchor = thread.pathAnchor ?? thread.messages[0];
  const d = new Date(anchor?.internalDateMs ?? 0);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `emails/${yyyy}/${mm}/${yyyy}-${mm}-${day}-${subjectSlug(anchor?.subject ?? '')}-${sha8(thread.threadId)}.md`;
}

export interface RenderedPage {
  relPath: string;
  markdown: string;
}

function threadSender(m: GmailMessageMeta): string {
  const from = (m.from || m.fromAddress).replace(/[\r\n\u2028\u2029]+/g, ' ');
  return m.labelIds.includes('SENT') ? from : from.replace(/^[\s→]+/u, '');
}

/** A message id Gmail can link to; another id renders `GMAIL_NO_LINK_LINE` in place of the citation. */
export const LINKABLE_MESSAGE_ID = /^[A-Za-z0-9]{10,60}$/;

export function messageHeading(m: GmailMessageMeta): string {
  return neutralizeOutsideText(`## ${m.labelIds.includes('SENT') ? '→ ' : ''}${threadSender(m)} · ${m.dateIso.slice(0, 16).replace('T', ' ')}`);
}

/**
 * Render one Gmail thread as a page. Returns null for pure noise (every
 * message from a noise sender) — those threads never materialize.
 */
/**
 * GST-3216: the account's own messages are the ones Gmail filed as SENT. A From line is set by the sender, so a
 * message that only shows one of the account's addresses is not one.
 */
export function renderThreadPage(thread: GmailThreadData, owner?: SpeakerOwnerStamp, opts: { keepNoise?: boolean; savedSections?: ReadonlyMap<string, string> } = {}): RenderedPage | null {
  const visible = thread.messages.filter((m) => !isExcludedGmailMessage(m.labelIds));
  if (visible.length === 0) return null;
  const nonNoise = visible.filter((m) => !isNoiseSender(m.fromAddress));
  if (nonNoise.length === 0 && !opts.keepNoise) return null;
  let pathAnchor = thread.pathAnchor;
  if (!pathAnchor && visible.length < thread.messages.length) {
    let earliest: GmailMessageMeta | undefined;
    for (const m of thread.messages) {
      if (isUnsentGmailDraft(m.labelIds)) continue;
      if (!earliest || m.internalDateMs < earliest.internalDateMs) earliest = m;
    }
    if (earliest) pathAnchor = { internalDateMs: earliest.internalDateMs, subject: earliest.subject };
  }
  const visibleThread: GmailThreadData = visible.length === thread.messages.length
    ? thread
    : { ...thread, messages: visible, ...(pathAnchor ? { pathAnchor } : {}) };

  const first = visible[0];
  const last = visible[visible.length - 1];
  const subject = first.subject || '(no subject)';
  const signature = visible.some((m) => isSignatureRequest(m.subject, m.from));
  const participants = new Set<string>();
  // Message AUTHORS only — `loops mute sender` gates on these, never on
  // recipients, so muting one person cannot silence a whole group thread.
  const senders = new Set<string>();
  for (const m of visible) {
    participants.add(m.fromAddress);
    if (m.fromAddress) senders.add(m.fromAddress);
    for (const a of [...m.to, ...m.cc]) participants.add(a);
  }

  const fm: string[] = [
    '---',
    `type: email`,
    `title: ${yamlStr(subject)}`,
    `thread_id: ${yamlStr(visibleThread.threadId)}`,
    `message_id: ${yamlStr(last.id)}`,
    `message_ids: ${yamlList(visible.map((m) => m.id))}`,
    `account: ${yamlStr(visibleThread.account)}`,
    `from: ${yamlStr(last.from)}`,
    `to: ${yamlList(last.to)}`,
    `cc: ${yamlList(last.cc)}`,
    `date: ${yamlStr(last.dateIso)}`,
    `first_message_date: ${yamlStr(first.dateIso)}`,
    `message_count: ${visible.length}`,
    `gmail_attachment_receipts: ${JSON.stringify(threadAttachmentReceipts(visibleThread))}`,
    `participants: ${yamlList([...participants].sort())}`,
    `senders: ${yamlList([...senders].sort())}`,
    `labels: ${yamlList([...new Set(visible.flatMap((m) => m.labelIds))].sort())}`,
    ...(visible.some((m) => m.bodyTruncated || m.omitted) ? ['thread_incomplete: true'] : []),
    ...(signature ? [`noise: signature-request`] : []),
  ];
  if (owner) {
    const turns = visible.map((m) => ({ label: cleanSpeaker(threadSender(m), EMAIL_THREAD_SPEAKER_CLEAN), owner: m.labelIds.includes('SENT') }));
    const marker = speakerOwnerFromTurns(turns, 'gmail_sent', owner.member);
    if (marker) fm.push(`speaker_owner: ${JSON.stringify(marker)}`);
  }
  fm.push('---');

  const body: string[] = ['', neutralizeOutsideText(`# ${subject}`), ''];
  for (const m of visible) {
    const saved = m.omitted ? opts.savedSections?.get(m.id) : undefined;
    if (saved) { body.push(saved, ''); continue; }
    const cite = LINKABLE_MESSAGE_ID.test(m.id) ? emailCitation({
      account: visibleThread.account,
      messageId: m.id,
      subject: m.subject || subject,
      dateISO: m.dateIso.slice(0, 10),
    }) : GMAIL_NO_LINK_LINE;
    body.push(
      messageHeading(m),
      '',
      cite,
      '',
    );
    if (m.to.length > 0) body.push(neutralizeOutsideText(`To: ${m.to.join(', ')}${m.cc.length > 0 ? ` · Cc: ${m.cc.join(', ')}` : ''}`), '');
    const text = neutralizeOutsideText(m.bodyText || '_empty message_').split('\n')
      .map((line) => (BUILTIN_PATTERNS.some((p) => p.regex.test(line)) ? `\\${line}` : line)).join('\n');
    body.push(text, '', renderAttachmentInspection(m.attachmentInspection), '');
  }

  return { relPath: threadRelPath(visibleThread), markdown: fm.join('\n') + body.join('\n') + '\n' };
}

/**
 * The rendered page with `visibility: private` in its frontmatter (any other
 * `visibility` line replaced). A re-render of a page that is private today
 * keeps it private: tighten-only, whoever set the label.
 */
export function withPrivateVisibility(markdown: string): string {
  return withFrontmatterLine(markdown, 'visibility', 'private');
}

/** The rendered page naming only the readers every restricted page among `pages` lists; none in common leaves it readable by no remote caller. */
export function withStoredReaders(markdown: string, pages: ReadonlyArray<{ frontmatter: unknown }>): string {
  const lists = pages.map((p) => normalizeReaders(p.frontmatter)).filter((l) => l !== null);
  if (lists.length === 0) return markdown;
  return withFrontmatterLine(markdown, 'readable_by', JSON.stringify(lists.reduce((all, l) => all.filter((r) => l.includes(r)))));
}

function withFrontmatterLine(markdown: string, key: string, value: string): string {
  const match = /^---\n([\s\S]*?)\n---(\n|$)/.exec(markdown);
  if (!match) return `---\n${key}: ${value}\n---\n${markdown}`;
  const lines = match[1]!.split('\n').filter((line) => !(line.startsWith(key) && /^\s*:/.test(line.slice(key.length))));
  return `---\n${[...lines, `${key}: ${value}`].join('\n')}\n---${markdown.slice(match[0].length - match[2]!.length)}`;
}

// ── Calendar event page ──────────────────────────────────────────────────────

export function calendarRelPath(ev: CalendarEventData): string {
  const d = new Date(ev.startIso || 0);
  const yyyy = String(d.getUTCFullYear());
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `calendar/${yyyy}/${mm}/${yyyy}-${mm}-${day}-${subjectSlug(ev.summary)}-${sha8(ev.id)}.md`;
}

/** Cancelled instances return null (and the caller reconciles deletions). */
export function renderCalendarEventPage(ev: CalendarEventData, opts?: { includeEventDate?: boolean }): RenderedPage | null {
  if (ev.status === 'cancelled') return null;
  const attendees = ev.attendees.filter((a) => a.email.length > 0);
  const fm: string[] = [
    '---',
    `type: meeting`,
    `title: ${yamlStr(ev.summary)}`,
    `event_id: ${yamlStr(ev.id)}`,
    `account: ${yamlStr(ev.account)}`,
    `start: ${yamlStr(ev.startIso)}`,
    `end: ${yamlStr(ev.endIso)}`,
    ...(opts?.includeEventDate !== false && /^\d{4}-\d{2}-\d{2}/.test(ev.startIso) ? [`event_date: ${yamlStr(ev.startIso.slice(0, 10))}`] : []),
    `all_day: ${ev.allDay}`,
    `organizer: ${yamlStr(ev.organizer ?? '')}`,
    `attendees: ${yamlList(attendees.map((a) => a.email))}`,
    ...(ev.location ? [`location: ${yamlStr(ev.location)}`] : []),
    ...(ev.htmlLink ? [`url: ${yamlStr(ev.htmlLink)}`] : []),
    ...(ev.private ? ['visibility: private'] : []),
    '---',
  ];
  const body: string[] = [
    '',
    `# ${ev.summary}`,
    '',
    `${ev.startIso.slice(0, 16).replace('T', ' ')} → ${ev.endIso.slice(11, 16) || ev.endIso.slice(0, 10)}${ev.location ? ` · ${ev.location}` : ''}`,
    '',
  ];
  if (attendees.length > 0) {
    body.push('## Attendees', '');
    for (const a of attendees) {
      body.push(`- ${a.displayName ? `${a.displayName} <${a.email}>` : a.email}${a.responseStatus ? ` · ${a.responseStatus}` : ''}`);
    }
    body.push('');
  }
  if (ev.description) body.push('## Description', '', htmlToText(ev.description), '');
  if (ev.hangoutLink) body.push(`Meet: ${ev.hangoutLink}`, '');
  return { relPath: calendarRelPath(ev), markdown: fm.join('\n') + neutralizeOutsideText(body.join('\n')) + '\n' };
}

// ── Person page (contacts) ───────────────────────────────────────────────────

/**
 * #6324: the page a contact with neither a name nor an email lives at, keyed
 * on its id (never on phone digits). The tombstone path lists it as a delete
 * candidate because the tombstone itself carries no phones.
 */
export function contactIdSlug(resourceName: string, dir: string = DEFAULT_CONTACTS_DIR): string {
  return `${dir}/contact-${sha8(resourceName)}`;
}

export function personSlugFromContact(c: ContactData, disambiguate = false, dir: string = DEFAULT_CONTACTS_DIR): string | null {
  const base = c.displayName ?? c.emails[0]?.split('@')[0] ?? '';
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  // #10450: a contact with no name, or one with no ASCII letters or digits (张三), keeps the stable id path whenever it
  // has an email or phone; the page still carries its own display name.
  if (!slug) return c.emails.length > 0 || c.phones.length > 0 ? contactIdSlug(c.resourceName, dir) : null;
  // Two different contacts named "John Smith" must not fight over one page —
  // the caller requests disambiguation when the base slug is already owned
  // by a DIFFERENT google_contact_id.
  return disambiguate ? `${dir}/${slug}-${sha8(c.resourceName)}` : `${dir}/${slug}`;
}

/**
 * How another contacts source renders the same page shape (apple-contacts): its own ownership key and source line,
 * groups as `tags`, the name parts and nickname, and each value's label in the contact line. Empty for Google.
 */
export interface PersonPageOptions {
  idKey?: string;
  sourceLabel?: string;
  groupsKey?: 'groups' | 'tags';
  names?: { given: string | null; family: string | null; nickname: string | null };
  /** value → label ("mobile", "work") shown beside the value. */
  valueLabels?: ReadonlyMap<string, string>;
  /** `visibility: private`: the page stays database-only, never in a Git checkout. */
  private?: boolean;
}

/**
 * Render a person page for a contact. Ownership rule (enforced in
 * google-source.ts:sweepContacts): pages carrying the google_contact_id
 * marker are connector-owned and fully re-rendered; hand-authored pages at
 * the same path are skipped entirely — body AND frontmatter untouched.
 */
export function renderPersonPage(c: ContactData, disambiguate = false, dir: string = DEFAULT_CONTACTS_DIR, opts: PersonPageOptions = {}): RenderedPage | null {
  const slug = personSlugFromContact(c, disambiguate, dir);
  if (!slug || (c.emails.length === 0 && c.phones.length === 0)) return null;
  const name = c.displayName ?? c.emails[0] ?? c.phones[0];
  // Phones are exact identifiers (`phones:`), not aliases: a digit string as
  // an alias would pollute mention matching.
  const aliases = [...new Set([...c.emails, ...(c.displayName ? [c.displayName] : [])])];
  const groups = c.groups.map((g) => g.name ?? g.id);
  const fm: string[] = [
    '---',
    `type: person`,
    `title: ${yamlStr(name)}`,
    `aliases: ${yamlList(aliases)}`,
    `emails: ${yamlList(c.emails)}`,
    ...(c.phones.length > 0 ? [`phones: ${yamlList(c.phones)}`] : []),
    `${opts.idKey ?? 'google_contact_id'}: ${yamlStr(c.resourceName)}`,
    ...(opts.names?.given ? [`given_name: ${yamlStr(opts.names.given)}`] : []),
    ...(opts.names?.family ? [`family_name: ${yamlStr(opts.names.family)}`] : []),
    ...(opts.names?.nickname ? [`nickname: ${yamlStr(opts.names.nickname)}`] : []),
    ...(c.organization ? [`company: ${yamlStr(c.organization)}`] : []),
    ...(c.title ? [`role: ${yamlStr(c.title)}`] : []),
    ...(groups.length > 0 ? [`${opts.groupsKey ?? 'groups'}: ${yamlList(groups)}`] : []),
    ...(opts.private ? ['visibility: private'] : []),
    '---',
  ];
  const body = [
    '',
    neutralizeOutsideText(`# ${name}`),
    '',
    [
      c.title && c.organization ? neutralizeOutsideText(`${c.title} at ${c.organization}.`) : c.organization ? neutralizeOutsideText(`Works at ${c.organization}.`) : null,
      neutralizeOutsideText(`Contact: ${[...c.emails, ...c.phones].map((v) => opts.valueLabels?.get(v) ? `${v} (${opts.valueLabels.get(v)})` : v).join(', ')}.`),
      `[Source: ${opts.sourceLabel ?? 'Google Contacts'}]`,
    ]
      .filter(Boolean)
      .join(' '),
    '',
    '## Open Threads',
    '',
    '_none yet_',
    '',
  ];
  return { relPath: `${slug}.md`, markdown: fm.join('\n') + body.join('\n') };
}
