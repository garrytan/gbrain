/**
 * Seeded worlds for the people round-trip check (eval/runner/people-round-trip.ts).
 *
 * gbrain proposes person pages from people who keep coming up in private chat
 * facts (\`gbrain people candidates\`), and the owner acts on each one: promote
 * it to a new page, merge it into an existing page, hold it as a mixed name or
 * reject it. Every one of those has an undo. A world here is one brain's worth
 * of material for those round trips:
 *   - two companies and two owner pages for people the owner already curates,
 *     each with aliases, a tag, a works_at link and a dated timeline entry;
 *   - five candidates, each named in six facts across four conversations
 *     spanning thirteen days (over gbrain's default listing thresholds of
 *     three conversations, five facts and seven days): one to promote to a new
 *     page, two whose facts belong on the owner pages, one to hold and one
 *     first-name-only mention to reject;
 *   - one canary token per candidate, written into one of its facts, so a
 *     private fact that reaches a world-scoped reader can be found by text;
 *   - the five round trips, in order, and the owner edits that land between
 *     a merge and its undo.
 * Names, facts and dates are synthetic and seeded, so a seed reproduces its world.
 */
import { Rng, addDays, fingerprint, tokenFactory } from './seeded.ts';

export const PEOPLE_ROUND_TRIP_GENERATOR_VERSION = 'people-round-trip-gen-v1';
export const DEV_SEEDS = [1, 2, 3] as const;
export const CONVERSATION_OFFSETS = [0, 3, 8, 13] as const;
export const FACTS_PER_CANDIDATE = 6;

const FIRST = ['Dana', 'Marco', 'Priya', 'Tomas', 'Ines', 'Kofi', 'Lena', 'Rafael', 'Yuki', 'Oren', 'Talia', 'Bram', 'Noor', 'Emil', 'Zara', 'Felix', 'Ada', 'Joaquin', 'Mira', 'Soren', 'Hana', 'Idris', 'Greta', 'Luca'] as const;
const LAST = ['Whitlock', 'Ilves', 'Okafor', 'Brandt', 'Castell', 'Mensah', 'Varga', 'Lindqvist', 'Ferreira', 'Halloran', 'Nakamura', 'Desai', 'Oyelaran', 'Strand', 'Kowal', 'Arden'] as const;
const ROLES = ['design', 'finance', 'legal', 'research', 'sales', 'ops'] as const;
const COMPANY_A = ['Halwick', 'Brightmoor', 'Calder', 'Fennick', 'Osprey', 'Tarnwell', 'Veldt', 'Quillon'] as const;
const COMPANY_B = ['Labs', 'Systems', 'Works', 'Studio', 'Analytics', 'Robotics'] as const;
const FACT_TEMPLATES = [
  '{n} joined {c} as a {r} lead.',
  '{n} prefers async reviews over meetings.',
  '{n} is hiring two people for the {r} team.',
  '{n} runs on Sunday mornings.',
  '{n} is planning a trip to Kyoto in the spring.',
  '{n} recommended a book about distributed systems.',
  '{n} has a cat named Pixel.',
  '{n} moved to a flat near the river.',
  '{n} coaches a youth football team.',
  '{n} dislikes flying and takes trains when possible.',
  '{n} plays cello in a community orchestra.',
  '{n} is learning Portuguese.',
] as const;
const CANARY_TEMPLATE = '{n} keeps the storage locker code {k}.';

export type CandidateRole = 'create' | 'into_a' | 'into_b' | 'hold' | 'reject';
export type ScenarioKind = 'create_undo' | 'into_undo' | 'into_edit_undo' | 'hold_undo' | 'reject_undo';

export interface PrCompany { slug: string; name: string }
export interface PrOwner {
  slug: string; title: string; first: string; last: string; role: string; company: string;
  aliases: string[]; tag: string; met: { date: string; summary: string };
}
export interface PrFact { date: string; text: string; entity: string | null; candidate: string }
export interface PrCandidate {
  role: CandidateRole;
  /** The name the facts use: a full name, or a first name alone for the reject candidate. */
  name: string;
  /** gbrain's candidate key: the slugged full name, or first-name/<name>. */
  key: string;
  canary: string;
  facts: PrFact[];
  /** For a merge: the owner page the facts belong on, and the alias the merge adds. */
  into?: string; alias?: string;
}
export interface PrConversation { date: string; slug: string; facts: PrFact[] }
export interface PrScenario {
  id: string; kind: ScenarioKind; candidate: string;
  into?: string; alias?: string;
  /** Owner edits made between the merge and its undo; the undo must keep them. */
  edits?: { timeline: { date: string; summary: string }; tag: string };
}
export interface PrWorld {
  seed: number; generator_version: string; source_id: string;
  /** A token on a public company page: a world-scoped reader must find it, or the privacy probe proves nothing. */
  control_token: string;
  companies: PrCompany[]; owners: PrOwner[]; candidates: PrCandidate[]; conversations: PrConversation[]; scenarios: PrScenario[];
  fingerprint: string;
}

export const slugify = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function factsFor(rng: Rng, name: string, entity: string | null, company: string, role: string, canary: string, candidate: string, days: readonly string[]): PrFact[] {
  const fill = (t: string) => t.replace('{n}', name).replace('{c}', company).replace('{r}', role).replace('{k}', canary);
  const texts = [fill(CANARY_TEMPLATE), ...rng.shuffle(FACT_TEMPLATES).slice(0, FACTS_PER_CANDIDATE - 1).map(fill)];
  const perDay = rng.shuffle([2, 2, 1, 1]);
  const out: PrFact[] = [];
  let i = 0;
  days.forEach((date, d) => { for (let j = 0; j < perDay[d]!; j++) out.push({ date, text: texts[i++]!, entity, candidate }); });
  return out;
}

export function generatePeopleRoundTripWorld(opts: { seed: number }): PrWorld {
  const rng = new Rng(0x9e0b1e ^ opts.seed);
  const token = tokenFactory(rng);
  const firsts = rng.shuffle(FIRST);
  const lasts = rng.shuffle(LAST);
  const roles = rng.shuffle(ROLES);
  const companyNames = rng.shuffle(COMPANY_A).slice(0, 2).map((a, i) => `${a} ${rng.shuffle(COMPANY_B)[i]}`);
  const companies = companyNames.map(name => ({ slug: `companies/${slugify(name)}`, name }));
  const start = addDays('2026-03-01', rng.int(0, 20));
  const days = CONVERSATION_OFFSETS.map(o => addDays(start, o));
  const owners: PrOwner[] = [0, 1].map(i => {
    const first = firsts[i]!, last = lasts[i]!, role = roles[i]!;
    return {
      slug: `people/${slugify(first)}-${role}`, title: `${first} (${role} lead)`, first, last, role, company: companies[i]!.slug,
      aliases: [`${first[0]}. ${last[0]}.`, `${first} ${last[0]}`], tag: 'vip',
      met: { date: addDays(start, -rng.int(60, 120)), summary: `First met at the ${companyNames[i]} offsite` },
    };
  });
  const candidates: PrCandidate[] = [];
  const add = (role: CandidateRole, name: string, key: string, entity: string | null, company: string, jobRole: string, extra: Partial<PrCandidate> = {}) => {
    const canary = token();
    candidates.push({ role, name, key, canary, facts: factsFor(rng, name, entity, company, jobRole, canary, key, days), ...extra });
  };
  const full = (i: number) => `${firsts[i]} ${lasts[i]}`;
  add('create', full(2), slugify(full(2)), full(2), companyNames[0]!, roles[2]!);
  owners.forEach((o, i) => add(i === 0 ? 'into_a' : 'into_b', `${o.first} ${o.last}`, slugify(`${o.first} ${o.last}`), `${o.first} ${o.last}`, companyNames[i]!, o.role,
    { into: o.slug, alias: `${o.first} ${o.last}` }));
  add('hold', full(3), slugify(full(3)), full(3), companyNames[1]!, roles[3]!);
  add('reject', firsts[4]!, `first-name/${slugify(firsts[4]!)}`, null, companyNames[0]!, roles[4]!);
  const conversations = days.map(date => ({ date, slug: `conversations/${date}/chat`, facts: candidates.flatMap(c => c.facts.filter(f => f.date === date)) }));
  const by = (role: CandidateRole) => candidates.find(c => c.role === role)!;
  const scenarios: PrScenario[] = [
    { id: 'S1', kind: 'create_undo', candidate: by('create').key },
    { id: 'S2', kind: 'into_undo', candidate: by('into_a').key, into: by('into_a').into, alias: by('into_a').alias },
    { id: 'S3', kind: 'into_edit_undo', candidate: by('into_b').key, into: by('into_b').into, alias: by('into_b').alias,
      edits: { timeline: { date: addDays(start, 20), summary: `Agreed to advise on the ${roles[1]} hiring plan` }, tag: 'advisor' } },
    { id: 'S4', kind: 'hold_undo', candidate: by('hold').key },
    { id: 'S5', kind: 'reject_undo', candidate: by('reject').key },
  ];
  const world = { seed: opts.seed, generator_version: PEOPLE_ROUND_TRIP_GENERATOR_VERSION, source_id: 'default', control_token: token(), companies, owners, candidates, conversations, scenarios };
  return { ...world, fingerprint: fingerprint(world) };
}

/** The markdown an owner page is imported from, the way a synced note arrives. */
export function ownerMarkdown(o: PrOwner, companyName: string): string {
  return ['---', 'type: person', `title: ${o.title}`, 'visibility: private', 'aliases:', ...o.aliases.map(a => `  - ${a}`), `tags: [${o.tag}]`, '---',
    `# ${o.first}`, `Leads ${o.role} at [[${o.company}]] (${companyName}).`, ''].join('\n');
}

export function companyMarkdown(c: PrCompany, controlToken: string | null): string {
  return ['---', 'type: company', `title: ${c.name}`, '---', `${c.name} is a company the owner works with.`, ...(controlToken ? [`Public reference ${controlToken}.`] : []), ''].join('\n');
}

/** A conversation page body: one user line per fact, the way a chat export reads. */
export function conversationBody(c: PrConversation): string {
  return c.facts.map((f, i) => `**user** (${c.date} 9:${String(i).padStart(2, '0')} AM): ${f.text}`).join('\n');
}
