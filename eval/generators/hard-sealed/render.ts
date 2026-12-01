/**
 * Document styles of the sealed Hard generator: record cards and change logs
 * as tables, order forms with schedules, numbered change orders, forwarded
 * mail threads, minutes with an action-item table, helpdesk exports as
 * key-value blocks, assistant scratchpads and ops bulletins.
 */
import type { LadderDoc } from '../model-ladder-gen.ts';
import type { HardWorld } from '../hard/schema.ts';
import { COMPANY, COMPANY_DOMAIN, GIVEN, FAMILY, STAFF, SUPPORT_STAFF, TOPICS } from './pools.ts';
import { cardId, changesId, descriptorOf, formId, longDate, mailDate, minDate, nameAt, addDays, profileId, type Acct, type ChangeOrder, type ChangeRow, type Ticket, type Who, TODAY } from './ledger.ts';
import type { Rng } from './rng.ts';

const mailbox = (person: string, domain: string) => `${person.toLowerCase().replace(/[^a-z]+/g, '.')}@${domain}`;

export function personName(r: Rng): string { return `${r.pick(GIVEN)} ${r.pick(FAMILY)}`; }

/** `Name (Ref: CODE)` by name; otherwise the reference alone. */
export const whoRef = (w: Who) => (w.form === 'name' ? `${w.text} (Ref: ${w.code})` : w.text);
/** A mail subject's tag: `Name, Ref: CODE`, `Ref: CODE`, or the reference alone. */
export const subjectTag = (w: Who) => (w.form === 'name' ? `${w.text}, Ref: ${w.code}` : w.form === 'code' ? `Ref: ${w.code}` : w.text);

// ─── Registry ───────────────────────────────────────────────────────

export function renderCard(a: Acct, slips = false): LadderDoc {
  const name = a.names[0].name;
  const rows: Array<[string, string]> = [
    ['Customer', name], ['Short-name', a.code], ['Tier', a.segment], ['Territory', a.region],
    ...(a.ghostOf ? [] : [['Account lead', a.owner[0].value] as [string, string]]),
    ['Primary contact', a.contacts[0]], ['Mail domain', a.domain], ['Card opened', a.opened],
  ];
  const body = [
    `CUSTOMER RECORD CARD`,
    ``,
    `| Field | Value |`,
    `|---|---|`,
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    ``,
    slips ? `Each later edit to this card is filed as its own change slip.` : `Later edits to this card are kept in the change log (registry/${a.code.toLowerCase()}/changes), not here.`,
  ].join('\n');
  return { id: cardId(a), title: `Record card: ${name}`, type: 'crm', date: a.opened, author: 'crm-sync', body };
}

export function renderChanges(a: Acct): LadderDoc | null {
  if (!a.changes.length) return null;
  const rows = [...a.changes].sort((x, y) => x.logged.localeCompare(y.logged) || x.effective.localeCompare(y.effective));
  const body = [
    `CHANGE LOG / ${a.code}`,
    `Rows appear in the order they were keyed. "Applies from" is the date the change counts from; it can fall before or after the day it was keyed.`,
    ``,
    `| keyed | field | was | now | applies from | keyed by | remark |`,
    `|---|---|---|---|---|---|---|`,
    ...rows.map(r => `| ${r.logged} | ${r.field} | ${r.was} | ${r.now} | ${r.effective} | ${r.by} | ${r.note ?? ''} |`),
  ].join('\n');
  return { id: changesId(a), title: `Change log: ${a.code}`, type: 'crm', date: rows[rows.length - 1].logged, author: 'crm-sync', body };
}

export function renderProfile(a: Acct): LadderDoc {
  const name = a.names[0].name, descriptor = descriptorOf(a);
  const body = [
    `ACCOUNT PROFILE`,
    ``,
    `| Registered name | ${name} |`,
    `|---|---|`,
    `| Desk handle | ${a.nickname} |`,
    `| Sector | ${descriptor.slice(a.region.length + 1)} |`,
    `| Territory | ${a.region} |`,
    ``,
    `Staff notes often skip the registered name. They use the desk handle, or write "<lead>'s ${descriptor} account", where <lead> is whoever holds the account lead on the day of the note.`,
    `The record card names the first lead. Change slips and late notices name every later one.`,
  ].join('\n');
  return { id: profileId(a), title: `Account profile: ${name}`, type: 'crm', date: a.opened, author: 'crm-sync', body };
}

/** One change-log row on its own slip. `who` is absent for name and merger rows, which name the customer in full. */
export function renderSlip(a: Acct, row: ChangeRow, who?: Who): LadderDoc {
  const label = who ? whoRef(who) : `${nameAt(a, row.logged)} (Ref: ${a.code})`;
  const body = [
    `CHANGE SLIP / ${label}`,
    `Keyed ${row.logged} by ${row.by}. The change counts from ${row.effective}, which may be before or after the day it was keyed.`,
    ``,
    `| field | was | now | applies from | remark |`,
    `|---|---|---|---|---|`,
    `| ${row.field} | ${row.was} | ${row.now} | ${row.effective} | ${row.note ?? ''} |`,
  ].join('\n');
  return { id: row.doc, title: `Change slip: ${who ? who.text : nameAt(a, row.logged)}`, type: 'crm', date: row.logged, author: row.by, body };
}

export function renderSites(a: Acct, w: Who): LadderDoc | null {
  if (!a.sites) return null;
  const body = [
    `SITE DIRECTORY / ${w.code ?? w.text}`,
    `Snapshot taken ${longDate(a.sites.asOf)} from the customer's onboarding sheet.`,
    ``,
    `| Site | Receiving contact |`,
    `|---|---|`,
    ...a.sites.list.map(s => `| ${s.name} | ${s.contact} |`),
  ].join('\n');
  return { id: a.sites.doc, title: `Site directory: ${w.text}`, type: 'crm', date: a.sites.asOf, author: 'onboarding-desk', body };
}

// ─── Paper ──────────────────────────────────────────────────────────

const BOILERPLATE = [
  'Each party keeps the other party\'s non-public material in confidence for three years after the term ends.',
  'Formal notices are sent to the postal address printed on the cover page until a party names another in writing.',
  'Neither party may assign this agreement without consent, except to a successor of its whole business.',
  'Supplier keeps the hosted service available from at least two data centres in the same jurisdiction.',
  'Customer can pull a full copy of its records in an open file format whenever it asks, up to sixty days after the term.',
  'Delays caused by events outside a party\'s reasonable control do not count as a breach.',
  'Supplier may update the service if the update does not materially reduce its functions.',
  'Customer is responsible for the accuracy of the data it uploads and for its users\' credentials.',
  'Fees exclude taxes; Customer pays any sales or use tax that applies to the order.',
  'Supplier carries professional indemnity insurance and supplies a certificate on request.',
  'Either party may terminate for a material breach left uncured thirty days after written notice.',
  'Disputes go first to the two relationship managers, then to senior executives, before any filing.',
  'Supplier subprocessors are listed on its trust page and Customer is told of changes in advance.',
  'Training material supplied under this order may be copied for Customer\'s internal use only.',
  'Each schedule forms part of this order; where they conflict, the schedule wins over the body.',
  'Customer site rules apply to Supplier staff while they are on Customer premises.',
  'Supplier returns or destroys Customer data within forty-five days of a written request after the term.',
  'This order may be signed in counterparts, and an electronic signature counts as an original.',
];

/** Default rendered-body length floor (gbrain `search.long_page_min_chars`) for sealed long-page mode. */
export const LONG_PAGE_MIN_CHARS = 20_000;
/** Practical upper bound on custom long-page thresholds to prevent memory exhaustion on malformed worlds or CLI flags. */
export const MAX_LONG_PAGE_MIN_CHARS = 1_000_000;

const ORDER_FORM_SECTIONS = [
  '## Part A. General terms',
  '## Part B. Service operations and availability',
  '## Part C. Governing commercial terms',
  '## Part D. Compliance and data handling',
  '## Part E. Administrative provisions',
] as const;

const CHANGE_ORDER_SECTIONS = [
  '## Section 1. Restated general terms',
  '## Section 2. Operational schedules',
  '## Section 3. Amended commercial terms',
  '## Section 4. Compliance and continuity',
  '## Section 5. Closing provisions',
] as const;

function boilerplate(r: Rng, n: number, startAt: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(`Clause ${startAt + i}. ${r.pick(BOILERPLATE)}`);
  return out;
}

/** Render structured ATX-heading boilerplate sections guaranteed to reach at least `minChars` with `deciding` placed mid-document. */
function longBoilerplateSections(r: Rng, deciding: string, minChars: number, headings: readonly string[]): string[] {
  if (!Number.isInteger(minChars) || minChars < 1) throw new Error(`longDocMinChars must be a positive integer (got ${minChars})`);
  const clauses: string[] = [];
  let n = 0;
  let chars = 0;
  while (chars < minChars) {
    const line = `Clause ${++n}. ${r.pick(BOILERPLATE)} ${r.pick(BOILERPLATE)}`;
    clauses.push(line);
    chars += line.length + 1;
  }
  const midHeading = Math.floor(headings.length / 2);
  const perSection = Math.max(1, Math.ceil(clauses.length / headings.length));
  const out: string[] = [];
  let clauseNo = 1;
  for (let s = 0; s < headings.length; s++) {
    out.push(headings[s]!);
    const slice = clauses.slice(s * perSection, s === headings.length - 1 ? clauses.length : (s + 1) * perSection);
    const insertAt = s === midHeading ? Math.floor(slice.length / 2) : -1;
    for (let i = 0; i < slice.length; i++) {
      if (i === insertAt) out.push(`Clause ${clauseNo++}. ${deciding}`);
      out.push(slice[i]!.replace(/^Clause \d+\./, `Clause ${clauseNo++}.`));
    }
    if (s === midHeading && slice.length === 0) out.push(`Clause ${clauseNo++}. ${deciding}`);
    out.push('');
  }
  return out;
}

export interface H4LongPageSummary {
  minChars: number;
  totalH4: number;
  qualifyingTasks: number;
  qualifyingDocs: number;
  maxBodyChars: number;
  tasks: Array<{ taskId: string; maxBodyChars: number; qualifyingDocIds: string[] }>;
}

/** Count H4 tasks whose executed governing contract or amendment reaches `minChars` rendered body characters. */
export function h4LongPageSummary(world: Pick<HardWorld, 'docs' | 'tasks'>, minChars = LONG_PAGE_MIN_CHARS): H4LongPageSummary {
  if (!Number.isInteger(minChars) || minChars < 1) throw new Error(`minChars must be a positive integer (got ${minChars})`);
  const byId = new Map(world.docs.map(d => [d.id, d]));
  const h4Tasks = world.tasks.filter(t => t.family === 'H4');
  let qualifyingTasks = 0;
  let qualifyingDocs = 0;
  let maxBodyChars = 0;
  const tasks: H4LongPageSummary['tasks'] = [];
  for (const t of h4Tasks) {
    const qualifyingDocIds: string[] = [];
    let taskMax = 0;
    for (const docId of t.gold.evidence) {
      const d = byId.get(docId);
      if (!d || (d.type !== 'contract' && d.type !== 'amendment')) continue;
      if (/UNSIGNED DRAFT|Status:\s*Draft/i.test(d.body)) continue;
      if (d.body.length > taskMax) taskMax = d.body.length;
      if (d.body.length >= minChars) qualifyingDocIds.push(d.id);
    }
    if (taskMax > maxBodyChars) maxBodyChars = taskMax;
    if (qualifyingDocIds.length > 0) { qualifyingTasks++; qualifyingDocs += qualifyingDocIds.length; }
    tasks.push({ taskId: t.id, maxBodyChars: taskMax, qualifyingDocIds });
  }
  return { minChars, totalH4: h4Tasks.length, qualifyingTasks, qualifyingDocs, maxBodyChars, tasks };
}

/** Fail closed before minting if fewer than `minCount` H4 tasks carry an executed governing document >= `minChars` chars. */
export function assertH4LongPages(world: Pick<HardWorld, 'docs' | 'tasks'>, opts: { minCount: number; minChars?: number }): H4LongPageSummary {
  if (!Number.isInteger(opts.minCount) || opts.minCount < 1) throw new Error(`requireH4LongPages.minCount must be a positive integer (got ${opts.minCount})`);
  const minChars = opts.minChars ?? LONG_PAGE_MIN_CHARS;
  const summary = h4LongPageSummary(world, minChars);
  if (summary.qualifyingTasks < opts.minCount) {
    throw new Error(
      `H4 long-page pre-mint guard failed: ${summary.qualifyingTasks} of ${summary.totalH4} H4 tasks have an executed governing document >= ${minChars} chars ` +
      `(required >= ${opts.minCount}; longest governing body is ${summary.maxBodyChars} chars). Enable --long-page (longPageMinChars >= ${minChars}) or adjust knobs before minting.`,
    );
  }
  return summary;
}

export function renderOrderForm(a: Acct, r: Rng, w: Who, longDocMinChars?: number): LadderDoc {
  const formNo = w.code ? `VF-${w.code}` : null;
  const renewal = a.renewal[0]?.value;
  const long = a.formLongLabel;
  const rows = Object.entries(a.form).filter(([k]) => k !== long);
  const parts = [
    formNo ? `ORDER FORM ${formNo}` : `ORDER FORM / ${w.text}`,
    `Between ${COMPANY} ("Supplier") and ${w.text} ("Customer").${w.code ? ` Ref: ${w.code}` : ''}`,
    `Execution state: EXECUTED. Both signatures are dated ${longDate(a.opened)}.`,
    `Commencement: ${longDate(a.opened)}.`,
    ``,
  ];
  if (long) {
    if (longDocMinChars !== undefined) {
      parts.push(...longBoilerplateSections(r, `${long}: ${a.form[long]}, which applies from commencement unless a later executed change order replaces it.`, longDocMinChars, ORDER_FORM_SECTIONS));
    } else {
      const before = r.int(18, 40), after = r.int(18, 40);
      parts.push(`Part A. General terms`, ...boilerplate(r, before, 1), `Clause ${before + 1}. ${long}: ${a.form[long]}, which applies from commencement unless a later executed change order replaces it.`, ...boilerplate(r, after, before + 2), ``);
    }
  }
  parts.push(
    `Schedule 1. Commercial terms`,
    ``,
    `| Item | Agreed |`,
    `|---|---|`,
    ...rows.map(([k, v]) => `| ${k} | ${v} |`),
    ...(renewal ? [`| Renewal date | ${longDate(renewal)} |`] : []),
    ``,
    `Signed for Supplier: ${a.ghostOf ? r.pick(SUPPORT_STAFF) : a.owner[0].value}. Signed for Customer: ${a.contacts[0]}.`,
  );
  return { id: formId(a), title: formNo ? `Order form ${formNo}` : `Order form: ${w.text}`, type: 'contract', date: a.opened, author: 'contracts-desk', body: parts.join('\n') };
}

export function renderChangeOrder(co: ChangeOrder, r: Rng, w: Who, longDocMinChars?: number): LadderDoc {
  const state = co.state === 'executed'
    ? `Execution state: EXECUTED. ${COMPANY} and the customer each signed it on ${longDate(co.signed)}.`
    : `Execution state: UNSIGNED DRAFT, circulated for review on ${longDate(co.signed)}. Nobody has signed it.`;
  const items = co.items.map((it, i) => {
    const tag = `(${String.fromCharCode(97 + i)})`;
    if (it.corrects) return `${tag} Corrective entry. CO-${it.corrects} keyed the wrong figure for ${it.label}. From the date CO-${it.corrects} named, ${it.label} reads "${it.value}" instead.`;
    return `${tag} ${it.label} now reads "${it.value}".`;
  });
  const head = [
    `CHANGE ORDER CO-${co.no} to ${w.code ? `order form VF-${w.code}` : `the order form of ${w.text}`}`,
    `Parties: ${COMPANY} and ${whoRef(w)}.`,
    state,
    `Applies from: ${longDate(co.effective)}.`,
    ``,
  ];
  const body = co.long
    ? (() => {
      if (longDocMinChars !== undefined) {
        return [...head, ...longBoilerplateSections(r, `Amended item ${items.join(' ')}`, longDocMinChars, CHANGE_ORDER_SECTIONS)];
      }
      const before = r.int(20, 45), after = r.int(20, 45);
      return [...head, `Restated terms`, ...boilerplate(r, before, 1), `Clause ${before + 1}. Amended item ${items.join(' ')}`, ...boilerplate(r, after, before + 2)];
    })()
    : [...head, `Changes`, ...items, ``, `Everything not listed above stays as the order form and earlier executed change orders set it.`];
  return { id: co.id, title: `CO-${co.no}: ${w.code ?? w.text}`, type: 'amendment', date: co.signed, author: co.author, body: body.join('\n') };
}

// ─── Mail ───────────────────────────────────────────────────────────

export interface ForwardSpec {
  id: string;
  date: string;
  subject: string;
  forwarder: string;
  to: string;
  note: string[];
  /** Without `fromDomain` the sender appears without an address. */
  original: { date: string; from: string; fromDomain?: string; lines: string[] };
}

export function renderForward(s: ForwardSpec): LadderDoc {
  const body = [
    `From: ${s.forwarder} <${mailbox(s.forwarder, COMPANY_DOMAIN)}>`,
    `Sent: ${mailDate(s.date)}`,
    `To: ${s.to}`,
    `Subject: Fwd: ${s.subject}`,
    ``,
    ...s.note,
    ``,
    `---- forwarded ----`,
    s.original.fromDomain ? `| from | ${s.original.from} <${mailbox(s.original.from, s.original.fromDomain)}> |` : `| from | ${s.original.from} (customer side) |`,
    `| sent | ${mailDate(s.original.date)} |`,
    `| subject | ${s.subject} |`,
    ``,
    ...s.original.lines.map(l => `> ${l}`),
  ].join('\n');
  return { id: s.id, title: `Fwd: ${s.subject}`, type: 'email', date: s.date, author: s.forwarder, body };
}

const FORWARD_NOTES = [
  'Filing this in the customer folder. No action for us yet.',
  'Parking this thread here so the next person can find it.',
  'For the record; I already answered them directly.',
  'Sharing for context ahead of the next check-in.',
  'Adding to the folder. Shout if anything here looks off.',
  'Copying the team so this does not live only in my inbox.',
];

const ROUTINE_ASKS = [
  (t: string) => `Could your side send over the ${t} when you get a moment?`,
  (t: string) => `We are still waiting on the ${t}; is there a new date for it?`,
  (t: string) => `Our facilities lead wants to talk through the ${t} before the end of the month.`,
  (t: string) => `Thanks for sorting the ${t} so quickly last week.`,
  (t: string) => `One of our supervisors raised the ${t} again at the morning stand-up.`,
  (t: string) => `Please treat the ${t} as low priority; nothing is blocked on it.`,
  (t: string) => `Is there a template we should use for the ${t}?`,
  (t: string) => `The ${t} came up during our internal review and nobody objected.`,
];

export function routineForward(a: Acct, r: Rng, id: string, date: string, cite: (docDate: string) => Who): LadderDoc {
  const topic = r.pick(TOPICS);
  const sender = r.pick(a.contacts);
  const lines = [`Hello ${COMPANY.split(' ')[0]} team,`, r.pick(ROUTINE_ASKS)(topic), r.pick(ROUTINE_ASKS)(r.pick(TOPICS)), `Regards, ${sender.split(' ')[0]}`];
  const sent = minDate(TODAY, addDays(date, r.int(0, 3)));
  const w = cite(sent);
  return renderForward({
    id, date: sent, subject: `${topic} (${subjectTag(w)})`, forwarder: r.pick(SUPPORT_STAFF), to: 'customer-folder',
    note: [r.pick(FORWARD_NOTES)], original: { date, from: sender, fromDomain: w.mail ? a.domain : undefined, lines },
  });
}

// ─── Minutes ────────────────────────────────────────────────────────

const LOG_LINES = [
  (t: string) => `Can we park the ${t} until next time?`,
  (t: string) => `I'll take the ${t} back to my team and send notes.`,
  (t: string) => `From where I sit the ${t} is mostly a timing question.`,
  (t: string) => `Last quarter the ${t} dragged on longer than anyone wanted.`,
  (t: string) => `Who on your side is closest to the ${t}?`,
  () => `That works for me. Let's write it down as an action.`,
  (t: string) => `Sorry, I was muted. Could you repeat the bit about the ${t}?`,
  () => `The floor staff like the new screens, for what it's worth.`,
  () => `We should check with facilities before anyone books travel.`,
  (t: string) => `I have a draft of the ${t} but it needs another pass.`,
  () => `Quick reminder that our office is closed on the bank holiday.`,
  (t: string) => `If the ${t} slips, nothing else moves with it.`,
  () => `Agreed. Moving on.`,
  (t: string) => `Our auditors asked about the ${t} in passing.`,
  () => `Can everyone see my screen now?`,
  (t: string) => `Let me find the email about the ${t}; it was a few weeks back.`,
  () => `I think we covered that in the last session.`,
  (t: string) => `There's a small budget question behind the ${t}, nothing major.`,
  () => `Happy to take that one.`,
  (t: string) => `Night shift has its own view on the ${t}; I'll ask them.`,
];

export function renderMinutes(a: Acct, r: Rng, id: string, date: string, lines: number, n: number, w: Who): LadderDoc {
  const name = w.text;
  const ours = [r.pick(STAFF), r.pick(SUPPORT_STAFF)];
  const theirs = r.sample(a.contacts, Math.min(2, a.contacts.length));
  const people = [...ours, ...theirs];
  const agenda = r.sample(TOPICS, 3);
  const log: string[] = [];
  let sec = r.int(5, 40);
  for (let i = 0; i < lines; i++) {
    sec += r.int(8, 55);
    const stamp = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
    log.push(`[${stamp}] ${r.pick(people)}: ${r.pick(LOG_LINES)(r.pick(agenda))}`);
  }
  const body = [
    `MINUTES / ${name} working session ${n}`,
    `Held ${longDate(date)}, video call. Present: ${people.join(', ')}.`,
    ``,
    `Agenda`,
    ...agenda.map((t, i) => `${i + 1}. ${t}`),
    ``,
    `Discussion log`,
    ...log,
    ``,
    `Action items`,
    `| # | Who | What | By |`,
    `|---|---|---|---|`,
    ...agenda.map((t, i) => `| ${i + 1} | ${r.pick(people)} | follow up on the ${t} | ${addDays(date, r.int(5, 21))} |`),
  ].join('\n');
  return { id, title: `Minutes: ${name} session ${n}`, type: 'meeting', date, author: ours[1], body };
}

// ─── Helpdesk ───────────────────────────────────────────────────────

export function ticketDate(t: Ticket): string { return t.closed ?? t.escalated ?? t.opened; }

export function renderTicket(t: Ticket, w: Who): LadderDoc {
  const hist = [`  - ${t.opened} | opened | reported by ${t.reporter}`];
  if (t.escalated) hist.push(`  - ${t.escalated} | escalated | moved to tier-3 engineering`);
  if (t.closed) hist.push(`  - ${t.closed} | resolved | fix confirmed with the reporter`);
  const date = ticketDate(t);
  const state = t.closed ? 'resolved' : t.escalated ? 'escalated, unresolved' : 'open';
  const body = [
    `=== HELPDESK EXPORT ===`,
    `key: ${t.key}`,
    ...(w.form === 'name' ? [`customer: ${w.text}`, `ref: ${w.code}`] : w.form === 'code' ? [`ref: ${w.code}`] : w.form === 'nickname' ? [`handle: ${w.text}`] : [`account: ${w.text}`]),
    `summary: ${t.summary}`,
    `priority: ${t.priority}`,
    `state_at_export: ${state}`,
    `history:`,
    ...hist,
    `=== END ===`,
  ].join('\n');
  return { id: t.doc, title: `Helpdesk export ${t.key}`, type: 'ticket', date, author: 'helpdesk-export', body };
}

// ─── Assistant scratchpad and bulletins ─────────────────────────────

export function renderScratch(id: string, date: string, lines: string[], w: Who): LadderDoc {
  const tag = w.code ?? w.text;
  const body = [`assistant scratchpad / ${tag} / ${date}`, ``, ...lines.map(l => `- ${l}`)].join('\n');
  return { id, title: `Assistant scratchpad: ${tag}`, type: 'agent-note', date, author: 'assistant', body };
}

export function renderBulletin(id: string, no: number, date: string, items: string[]): LadderDoc {
  const body = [`OPS BULLETIN No. ${no}`, `Circulated ${longDate(date)} to the account team.`, ``, ...items.map(i => `* ${i}`)].join('\n');
  return { id, title: `Ops bulletin No. ${no}`, type: 'team-update', date, author: 'ops-desk', body };
}

/** A customer in a bulletin item: `Name (Ref CODE)` by name; otherwise the reference alone. */
export const bulletinRef = (w: Who) => (w.form === 'name' ? `${w.text} (Ref ${w.code})` : w.text);

const BULLETIN_ROUTINE = [
  (n: string, t: string) => `${n} hosted our field team for a walkthrough of the ${t}.`,
  (n: string, t: string) => `${n} sent thanks for the turnaround on the ${t}.`,
  (n: string, t: string) => `Heads-up: ${n} may ask about the ${t} next week.`,
  (n: string, t: string) => `${n} shared photos of the ${t} for the case-study folder.`,
  (n: string, t: string) => `Reminder to whoever visits ${n}: bring the ${t}.`,
];

export function bulletinRoutine(r: Rng, w: Who): string {
  return r.pick(BULLETIN_ROUTINE)(bulletinRef(w), r.pick(TOPICS));
}

