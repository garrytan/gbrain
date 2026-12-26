/**
 * #13161: a conversation fact without a slot can end an older slot value when it states a change of that same attribute.
 * An everyday sentence that merely shares its verb ("left Monday for Porto", "named Employee of the Year",
 * "moved to Google Workspace") must leave the saved value in recall, the entity card and search's saved facts, because
 * no other fact says that value. The slot tagger is right to give such a sentence no slot, so it always reaches this rule.
 * PGLite (no git), and Postgres through test/e2e/facts-unslotted-transition-precision-13161-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { deriveSlotEnds } from '../src/core/facts/slots.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { operationsByName } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { matchingSavedFacts } from '../src/core/search/saved-facts-match.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

interface Saved { entity: string; dimension: string; value: string; fact: string }
const PERSON = 'people/alice-example';
const COMPANY = 'companies/acme-example';
const WORKS: Saved = { entity: PERSON, dimension: 'employer', value: 'Acme Example', fact: 'Alice Example works at Acme Example.' };
const ROLE: Saved = { entity: PERSON, dimension: 'role', value: 'VP of Sales', fact: 'Alice Example is VP of Sales.' };
const LIVES: Saved = { entity: PERSON, dimension: 'location', value: 'Berlin', fact: 'Alice Example lives in Berlin.' };
const BASED: Saved = { entity: COMPANY, dimension: 'location', value: 'Berlin', fact: 'Acme Example is headquartered in Berlin.' };
const PLAN: Saved = { entity: COMPANY, dimension: 'plan', value: 'Enterprise', fact: 'Acme Example is on the Enterprise plan.' };
const STATUS: Saved = { entity: COMPANY, dimension: 'status', value: 'Seed', fact: 'Acme Example is at the Seed stage.' };
const BOSS: Saved = { entity: PERSON, dimension: 'manager', value: 'Bob Example', fact: 'Alice Example reports to Bob Example.' };
const TEAM: Saved = { entity: PERSON, dimension: 'team', value: 'Growth', fact: 'Alice Example is on the Growth team.' };
const VENDOR: Saved = { entity: COMPANY, dimension: 'vendor', value: 'Stripe', fact: 'Stripe is the main vendor of Acme Example.' };
const CLOUD: Saved = { entity: COMPANY, dimension: 'vendor:cloud', value: 'Azure', fact: 'Azure is the cloud vendor of Acme Example.' };
const OPS_LEAD: Saved = { entity: COMPANY, dimension: 'lead:ops', value: 'Dana Example', fact: 'Dana Example is the operations lead of Acme Example.' };
const NAMED_LIKE_A_DAY: Saved = { entity: PERSON, dimension: 'employer', value: 'Monday.com', fact: 'Alice Example works at Monday.com.' };
const NAMED_LIKE_A_COMPASS: Saved = { entity: COMPANY, dimension: 'location', value: 'South San Francisco', fact: 'Acme Example is based in South San Francisco.' };
const LEAD: Saved = { entity: COMPANY, dimension: 'lead', value: 'Bob Example', fact: 'Bob Example leads Acme Example.' };

const UNRELATED: Array<[Saved, string[]]> = [
  [WORKS, [
    'Alice Example left Monday for Porto.',
    'Alice Example left Berlin for Lisbon on Friday.',
    'Alice Example left Berlin to join Carol Example.',
    'Alice Example left Acme HQ for Porto.',
    'Alice Example left Acme for Christmas.',
    'Alice Example joined Carol Example for dinner.',
    'Alice Example joined Carol Example on stage at the launch.',
    'Alice Example joined Carol Example ten minutes late.',
    'Alice Example joined Carol Example on Friday for a hike.',
    'Alice Example joined Carol and Bob for dinner.',
    'Alice Example joined Carol and her family at the lake.',
    'Alice Example joined Carol while visiting Porto.',
    'Alice Example joined Carol in Lisbon.',
    'Alice Example joined Dr. Example for a walk.',
    'Alice Example joined LinkedIn in January.',
    'Alice Example joined Zoom to lead the standup.',
    'Alice Example joined Slack to lead design reviews.',
    'Alice Example joined Microsoft Teams.',
    'Alice Example joined Globex as an advisor.',
    "Alice Example joined Globex's Slack.",
    'Alice Example now works at home on Fridays.',
    'Alice Example now works for ten hours a day.',
    "Alice Example's nephew's band joined Globex.",
    'Alice Example said Bob Example joined Globex.',
    'A friend of Alice Example joined Globex.',
    "Alice Example's brother said he joined Globex.",
    'Bob Example said he joined Globex.',
    'Bob Example told Alice Example that he joined Globex.',
    'Alice Example left Monday and Tuesday for Porto.',
    'Alice Example left Paris and stayed for Christmas.',
    'Alice Example now works at 5pm on Fridays.',
    'Alice Example now works at 2x speed.',
    'Alice Example now works for 30mins every morning.',
    'Bob Example now works at Globex. He joined Initech.',
    'Bob Example quit his job and he joined Globex.',
    'Bob Example quit his job and then joined Globex.',
    "The user's brother said he joined Globex.",
    'Bob Example mentioned the user and joined Globex.',
    'The team lead said he joined Globex.',
    'The project manager quit and joined Globex.',
    'Alice Example said Bob Example joined Globex and stayed in Berlin.',
    'Alice Example joined Carol Example after lunch.',
    'Alice Example joined Carol Example to run a marathon.',
    'Alice Example joined Slack because Bob Example invited her.',
    'Alice Example joined Globex, as a volunteer.',
  ]],
  [ROLE, [
    'Alice Example was named Employee of the Year.',
    'Alice Example was named Manager of the Year.',
    'Alice Example was named Best Speaker at the offsite.',
    'Alice Example was named President of the book club.',
    'Alice Example was named Captain at Chess Club for the evening.',
    'Alice Example took on the role of host for the evening.',
    'Alice Example took on the lead and manager role for the evening.',
    'Alice Example took on the role of director in the school play.',
    'Alice Example became a senior member of the chess club.',
    'Alice Example became a partner in crime for the weekend.',
    'Alice Example now works as part of a remote crew.',
    'Bob Example quit the gym and was promoted to CFO.',
    'Alice Example now works as fast as before.',
    'Alice Example now works as one of the crew.',
  ]],
  [LIVES, [
    'Alice Example moved to Thursday for the review.',
    'Alice Example moved to March for her vacation.',
    'Alice Example moved to Signal for private chats.',
    'Alice Example moved to Product.',
    'Alice Example moved to Engineering last week.',
    'Alice Example moved to Globex as head of design.',
    'Alice Example moved from Slack to Teams.',
    'Alice Example moved from Sales to Marketing.',
    'Alice Example moved to First Class on the flight.',
    'Alice Example moved her desk to Building 4.',
    'Alice Example moved to Lisbon for the weekend.',
    "Alice Example's standup moved to Zoom.",
    "Alice Example's cousin's shop moved to Lisbon.",
    'Alice Example said Bob Example moved to Lisbon.',
    'The dinner with Alice Example moved to Lisbon.',
    'Bob Example said he moved to Lisbon.',
    'Alice Example reported that the server moved to Virginia.',
    'Her flight moved to Lisbon.',
    "Alice Example's brother moved to Lisbon and he moved to Porto.",
    'Bob Example moved to Lisbon. He moved to Porto.',
    "The user's sister sold her house and moved to Lisbon.",
    'Bob Example wrote the company and moved to Lisbon.',
    'The team lead resigned and moved to Lisbon.',
  ]],
  [BASED, [
    'Acme Example moved to Google Workspace.',
    'Acme Example moved to Kubernetes in March.',
    'Acme Example moved to Series B.',
    'Acme Example moved to Thursday releases.',
    'Acme Example moved from Slack to Teams.',
    'Acme Example moved from Postgres to Snowflake.',
    "Acme Example's wiki now lives in Notion.",
    'Acme Example moved from Jira and Confluence to Google Workspace.',
    'Acme Example moved from Seed and Series A to Series B.',
    'Globex said it relocated to Lisbon.',
  ]],
  [PLAN, [
    'Acme Example switched to free shipping.',
    'Acme Example switched to team-based planning.',
    'Acme Example switched to business casual on Fridays.',
    'Acme Example switched to pro bono work.',
    'Acme Example switched to a custom payment plan.',
    'Acme Example switched to free shipping because of costs.',
    'Acme Example upgraded to business on the flight to Porto.',
    'Acme Example switched to a new payment plan.',
    'Acme Example switched to the backup plan.',
    'Acme Example migrated to the pnpm package manager.',
    "Acme Example's Slack workspace upgraded to Pro.",
    'Bob Example mentioned the company and upgraded to Pro.',
    'The company blog crashed and upgraded to Pro.',
  ]],
  [STATUS, [
    'Acme Example moved to active recruiting.',
    'Acme Example moved to closed captions for its videos.',
    'Acme Example moved to beta blockers.',
    'Acme Example moved to active listening after the workshop.',
  ]],
  [BOSS, [
    'Alice Example said the new manager is great.',
    'Alice Example said the new manager is starting on Monday.',
    'Alice Example now reports to work at nine.',
    "Alice Example said Bob Example's new manager is Carol Example.",
  ]],
  [TEAM, [
    'Alice Example joined the Platform team for lunch.',
    'Alice Example joined the Platform team offsite.',
    'Alice Example joined the debate team at the community center.',
  ]],
  [VENDOR, [
    'Acme Example now uses Slack.',
    'Acme Example now uses Notion for its wiki.',
    'Acme Example moved its contracts to Google Drive.',
    'Acme Example moved its contracts to paper.',
    'Globex switched its vendor to Adyen. It switched its vendor to Checkout.',
  ]],
  [LEAD, [
    'Acme Example now runs on Kubernetes.',
    'Acme Example now leads the market.',
    "Acme Example's app now runs offline.",
  ]],
  [OPS_LEAD, ['Acme Example now leads operations software.', "Acme Example's server now runs operations software."]],
  [NAMED_LIKE_A_DAY, ['Alice Example left Monday for Porto.']],
  [NAMED_LIKE_A_COMPASS, ['Acme Example moved from South to North.']],
];

const CHANGES: Array<[Saved, string[]]> = [
  [WORKS, [
    'Alice Example joined Globex.',
    'Alice Example joined Globex last week.',
    'Alice Example joined Globex in January 2026.',
    'Alice Example joined Globex on March 3.',
    'Alice Example joined Globex as head of design.',
    'Alice Example joined Globex to lead design.',
    'Alice Example joined Globex in Berlin as CTO.',
    'Alice Example joined Globex Labs in Berlin.',
    'Alice Example joined Globex remotely.',
    'Alice Example joined Globex, a fintech startup.',
    'Alice Example joined Globex from Initech.',
    'Alice Example joined Goldman Sachs for a two-year stint.',
    'Alice Example joined Bank of America full-time.',
    'Alice Example joined Globex and moved to Lisbon.',
    'Alice Example joined LinkedIn as a staff engineer.',
    'Alice Example joined LinkedIn to lead design.',
    'Alice Example joined Slack full-time.',
    'Alice Example joined Microsoft.',
    'Alice Example joined Microsoft full-time.',
    'Alice Example joined Globex as a member of technical staff.',
    'Alice Example left Acme Example for Globex.',
    'Alice Example left Acme to join Globex.',
    'Alice Example left Monday for Porto and left Acme for Globex.',
    'Alice Example was hired by Globex.',
    'Alice Example started a new job at Globex.',
    'Alice Example started a new job at a hospital.',
    'Alice Example took a new job with Globex.',
    'Alice Example now works at Globex.',
    'Alice Example now works at 3M.',
    'Alice Example said she joined Globex.',
    'User said that she joined Globex.',
    'It was announced that she joined Globex.',
    'The user joined Globex.',
    'Alice Example confirmed the offer and joined Globex.',
    'Alice Example joined Globex while living in Berlin.',
    'Alice Example joined Globex and Bob Example joined Initech.',
    'Alice Example joined Globex because of the pay.',
    'Alice Example joined Globex, which was a surprise.',
    'Alice Example joined Globex - big news.',
    'Alice Example joined Globex in March after a long search.',
    'Alice Example joined Globex at the start of the year.',
    'Alice Example joined Globex right out of college.',
    'Alice Example joined Globex to run sales.',
    'Alice Example joined Globex with three colleagues.',
    'Alice Example joined Globex in a sales role instead of staying.',
    'Alice Example joined Globex for the mission.',
    'Alice Example joined Globex, a robotics startup, after a long search.',
    'Alice Example now works for herself.',
    'Alice Example now works for a hedge fund.',
    'Alice Example now works for a startup.',
    'Alice Example is now working at Globex.',
    'Alice Example switched jobs to Globex.',
    'Bob Example said Alice Example joined Globex.',
    'Alice Example joined Globex a month ago as a software engineer.',
    'Alice Example joined Globex a month ago as CTO.',
    'Alice Example joined Globex on a full-time basis as CTO.',
    'Alice Example now works at eBay as an engineer.',
    'Alice Example joined Globex to serve as CEO.',
    'Alice Example joined Globex to take over as CEO.',
    'Alice Example now works for another company.',
    'Alice Example joined Globex 2 months ago.',
    'Alice Example joined Globex 2 years ago as VP.',
    'Alice Example joined Globex a month ago.',
    'Alice Example joined Globex a year ago as CTO.',
    'Alice Example joined Globex 1 year ago.',
    'Alice Example joined Globex six months ago.',
    'Alice Example now works at Globex building AI tools.',
    'Alice Example is now working at Stripe building payments infrastructure.',
    'Alice Example started a new job with Globex building search.',
    'Alice Example joined Johnson and Johnson.',
    'Alice Example joined Bain and Company.',
    'Alice Example joined Globex and the company went public.',
    'Alice Example joined Globex while on leave.',
    'Alice Example joined Globex to help scale the business.',
    "Alice Example joined McDonald's Corp.",
    "Alice Example joined Children's Hospital.",
    "Alice Example joined Moody's Analytics.",
    'Alice Example joined Globex and the team loves her.',
    'Alice Example joined Globex and her role is CTO.',
    'Alice Example joined Google Cloud.',
    'Alice Example joined Netflix.',
    'Alice Example joined Dropbox.',
    'Alice Example joined Figma.',
    'Confirmed that she joined Globex.',
    'Alice Example told Bob and joined Globex.',
    'Alice Example joined Globex to run an engineering team.',
    'Alice Example joined Globex after a long interview process.',
    'Alice Example now works at Weekend Health.',
    'Alice Example joined Slack to serve as CTO.',
    'Alice Example joined Slack to become CTO.',
    'Alice Example joined LinkedIn to lead engineering in Berlin.',
    'Alice Example joined Globex as CTO and met Carol for dinner.',
    'Alice Example joined Globex and Bob joined Carol for lunch.',
    'Alice Example joined Globex and went on vacation.',
  ]],
  [ROLE, [
    'Alice Example was promoted to CRO.',
    'Alice Example was promoted to Director at Best Labs.',
    'Alice Example was promoted to CTO after winning an award.',
    'Alice Example was promoted to Principal Architect.',
    'Alice Example was named Chief Revenue Officer.',
    'Alice Example was named Head of Partnerships.',
    'Alice Example was appointed Managing Director last week.',
    'Alice Example became director.',
    'Alice Example became a staff engineer.',
    'Alice Example became a partner at Globex.',
    'Alice Example took on the role of CFO.',
    'Alice Example took over the CTO role.',
    'Alice Example stepped into a new role in March.',
    'Alice Example now works as a nurse.',
    'Alice Example now works as a part-time nurse.',
    'Alice Example now works as a part time nurse.',
    'Alice Example now works as a long-haul trucker.',
    'Alice Example took on a new leadership role at Globex.',
    'Alice Example was named Product Owner.',
    'Alice Example took on a new role as a sales representative.',
    'Alice Example took on a new role with Globex.',
    'Alice Example was promoted to CTO at a trade association.',
    'Alice Example stepped into a leadership role.',
    'Alice Example stepped into a new leadership role.',
    'Alice Example took on a management role.',
    'Alice Example took on a new role in Engineering.',
    'Alice Example stepped into a new role in engineering.',
    'Alice Example stepped into a new role on the platform team.',
    'HR confirmed that she was promoted to VP.',
    'Alice Example was named CEO of a prize platform.',
    'Alice Example became manager of the gym.',
    'Alice Example now works as a band teacher.',
    'Alice Example was promoted to CEO for the event division.',
    'Alice Example was named CEO of Best Buy.',
  ]],
  [LIVES, [
    'Alice Example moved to Lisbon.',
    'Alice Example moved to Lisbon last month.',
    'Alice Example moved to Lisbon with her family.',
    'Alice Example moved to Mar del Plata.',
    'Alice Example moved to City B.',
    'Alice Example moved to New York City for good.',
    'She moved to New York for the new job.',
    'Alice Example moved to Boston for grad school.',
    'Alice Example moved from Germany to Portugal.',
    'Alice Example moved from Berlin to Lisbon.',
    'Alice Example relocated to Porto.',
    'Alice Example now lives in Porto.',
    'Alice Example is now based in Porto.',
    'Alice Example moved her family to Porto.',
    "Alice Example's family moved to Porto.",
    'Alice Example announced she moved to Porto.',
    'Bob Example said that Alice Example said she moved to Lisbon.',
    'After that she moved to Lisbon.',
    'Alice Example wrote a book and moved to Lisbon.',
    'I learned that she moved to Lisbon.',
    'She noted that she moved to Lisbon.',
    'She sold the house and she moved to Lisbon.',
    'She sold the house and then moved to Lisbon.',
    'Alice Example sold the house and moved to Lisbon.',
    "Alice Example's school moved to London and Alice Example moved to Lisbon.",
    'Alice Example moved to Lisbon for the long term.',
    'Alice Example moved to Lisbon for personal reasons.',
    'Alice Example moved to Lisbon for her career.',
    'Alice Example moved to Austin for tax reasons.',
    'Bob Example said that Alice Example said that she moved to Lisbon.',
    'Remember that she moved to Lisbon.',
    'Please note that she moved to Lisbon.',
    'Before that she moved to Lisbon.',
    'Alice Example moved to Lisbon as planned.',
    "Alice Example moved to Lisbon for next week's start.",
  ]],
  [BASED, [
    'The team at Acme Example moved its headquarters to Lisbon.',
    "Acme Example's team relocated to Lisbon.",
    'Acme Example moved its headquarters to Lisbon.',
    'Acme Example moved from Berlin to Lisbon.',
    'Acme Example relocated to Lisbon.',
    'The company relocated to Lisbon.',
    'Acme Example is now based in Lisbon.',
    'Acme Example is now headquartered in Lisbon.',
    "Acme Example's headquarters moved to Lisbon.",
    "Acme Example's office moved to Lisbon.",
    "Acme Example's main office moved to Lisbon.",
    "Acme Example's offices moved to Lisbon.",
    'The office moved to Lisbon.',
  ]],
  [PLAN, [
    'Acme Example downgraded to Pro.',
    'Acme Example downgraded to Pro last month.',
    'Acme Example upgraded to Business in March 2026.',
    'Acme Example switched to the Pro plan.',
    'Acme Example moved to the Scale tier.',
    'Acme Example switched to a cheaper plan.',
    'Acme Example downgraded to the Starter tier.',
    "Acme Example's subscription was downgraded to Basic.",
    'Acme Example upgraded to Pro, which was overdue.',
    'Acme Example upgraded to Pro for the whole team.',
    'Acme Example switched to a custom plan.',
    'The team at Acme Example upgraded to Pro.',
    "Acme Example's team switched to the Pro plan.",
    'Acme Example downgraded to Pro to reduce costs.',
    'Acme Example downgraded to Pro a month ago.',
    'Acme Example upgraded to Pro a month ago.',
    'Acme Example upgraded to Pro for SSO.',
    'Acme Example upgraded to Pro for unlimited seats.',
    'Acme Example downgraded to Basic to lower costs.',
    'Acme Example switched to a new plan.',
    'Acme Example upgraded to Business for our sales team.',
    'Acme Example downgraded to Free to reduce costs.',
    'Acme Example upgraded to Pro on Stripe.',
    'Acme Example switched to a yearly plan.',
    'Acme Example switched to the Teams plan.',
    'Acme Example upgraded to Pro seats.',
    'Acme Example downgraded to Pro two weeks later.',
    'Acme Example upgraded to Pro last billing cycle.',
  ]],
  [STATUS, [
    'Acme Example moved to Series B.',
    'Acme Example entered Series A funding.',
    'Acme Example moved to Beta in March.',
    'Acme Example transitioned to Paused status.',
    'Acme Example moved to paused, which surprised everyone.',
    'Acme Example entered Series A financing.',
    'Acme Example entered Series B financing.',
    'Acme Example moved to Series B a month ago.',
    'Acme Example entered Series B led by Sequoia.',
    'Acme Example transitioned to GA for all customers.',
    'Acme Example moved to Series B led by Sequoia.',
    'Acme Example moved to GA for all customers.',
    'Acme Example changed status to paused pending review.',
    'Acme Example changed status to active for Q2.',
    'Acme Example entered beta testing.',
    'Acme Example moved to active use.',
  ]],
  [BOSS, [
    'Alice Example now reports to Carol Example.',
    'Alice Example now reports to the CFO.',
    'Her new manager is Carol Example.',
    'Alice Example said her new manager is Carol Example.',
    "Alice Example's new manager is the head of engineering.",
    'Alice Example now reports to her new boss Carol.',
    'Alice Example now reports to her new boss, Carol Example.',
    'Her new manager is the director of sales.',
    'Her new manager is our VP of product.',
    'Alice Example now reports to the board.',
    'Alice Example now reports to someone new.',
  ]],
  [TEAM, [
    'Alice Example joined the Platform team.',
    'Alice Example joined the Platform team, which was a surprise.',
    'Alice Example joined the Platform team after a long search.',
    'Alice Example switched to the Platform team in March.',
    'Alice Example joined the Data Platform team as a lead.',
    'Alice Example transferred to the Security team at Acme Example.',
    'Alice Example transferred to the Platform team in London.',
    'Alice Example transferred to the Finance department in London.',
    'Alice Example switched to the Platform team a week ago.',
    'Alice Example moved to the Platform team in Berlin.',
    'Alice Example moved to the Platform team reporting to Bob.',
    'Alice Example transferred to the Engineering department at the New York office.',
    'Alice Example joined the Platform team a month ago.',
    'Alice Example was reassigned to the Security team in Berlin.',
    'Alice Example transferred to the Core team reporting to Carol.',
    'Alice Example joined the Platform team part-time.',
    'Alice Example joined the Conference team.',
    'Alice Example transferred to the Platform team and met Carol for lunch.',
  ]],
  [VENDOR, [
    'Acme Example switched its main provider to Adyen.',
    'Acme Example now contracts with Adyen.',
    'Acme Example now uses Adyen as its main vendor.',
    'Acme Example moved its contract to Adyen.',
    'Acme Example now uses Adyen as its new primary vendor.',
    'Acme Example now uses Adyen instead of its previous vendor.',
    'Acme Example moved its contracts to a new supplier.',
  ]],
  [CLOUD, ['Acme Example now uses AWS for cloud hosting.']],
  [LEAD, [
    'Carol Example now leads Acme Example.',
    'Carol Example took over as lead of Acme Example.',
  ]],
  [OPS_LEAD, [
    'Carol Example took over as operations lead.',
    'Carol Example said she now leads operations.',
    'Carol Example from Acme Example took over as operations lead.',
    'Carol Example at Acme Example now leads operations.',
    "Acme Example's VP took over as operations lead.",
  ]],
];

/** Known limits: a real change in words that an unrelated sentence shares ("Acme moved to Rippling", "joined Carol in Lisbon"), so both facts stay. */
/** More of the sentence follows the change (reported on #13161 by @DaCal90). The value ended before that fix, stayed after it, and ends again. */
const CHANGES_WITH_MORE_WORDS: Array<[Saved, string[]]> = [
  [BASED, [
    'Acme Example moved its headquarters to Lisbon in Q2.',
    'Acme Example moved its headquarters to Lisbon in March.',
    'Acme Example moved its headquarters to Lisbon last quarter.',
    'Acme Example relocated to Lisbon last quarter.',
    'Acme Example moved from Berlin to Lisbon in Q3.',
    'Acme Example moved its office to Lisbon for the new team.',
  ]],
  [LIVES, [
    'Alice Example relocated to Lisbon for a new role.',
    'Alice Example moved from Berlin to Lisbon for a new role.',
    'Alice Example moved her family to Lisbon for a new position.',
    'Alice Example relocated to Lisbon with her company.',
  ]],
  [PLAN, [
    'Acme Example switched to the Pro plan this morning.',
    'Acme Example switched to the Pro plan last week.',
    'Acme Example switched to the Pro plan later that year.',
    'Acme Example switched to the Pro plan billed annually.',
    'Acme Example upgraded to Pro this morning.',
  ]],
  [STATUS, ['Acme Example entered beta this morning.', 'Acme Example moved to closed won.']],
  [TEAM, [
    'Alice Example joined the Platform team working on search.',
    'Alice Example joined the Platform team focused on billing.',
    'Alice Example joined the Platform team last month working on search.',
  ]],
  [WORKS, [
    'Alice Example joined Globex as a financial advisor.',
    'Alice Example joined Globex as a member of the sales team.',
  ]],
  [ROLE, ['Alice Example became manager for the night shift.']],
  [BOSS, ['Alice Example now reports to the office manager.', 'Alice Example now reports to the site lead.']],
];
/** The same words around something that is no change. */
const UNRELATED_WITH_MORE_WORDS: Array<[Saved, string[]]> = [
  [BASED, [
    'Acme Example moved its headquarters to Slack last quarter.',
    'Acme Example moved from Berlin to Google Workspace in Q2.',
    'Acme Example relocated to Lisbon for the quarter.',
  ]],
  [LIVES, [
    'Alice Example moved to Lisbon for a new role.',
    'Alice Example relocated to Building 4 with her team.',
    'Alice Example relocated to the Platform team.',
    'Alice Example relocated to Lisbon for a three month project.',
    'Alice Example moved from Sales to Platform team.',
    'Alice Example moved from Berlin to Marketing for a new role.',
    'Alice Example moved from Acme to Globex for a new role.',
    'Alice Example moved from Berlin to Lisbon for the night.',
  ]],
  [PLAN, [
    'Acme Example switched to free shipping this morning.',
    'Acme Example switched to free shipping later that year.',
    'Acme Example switched to the marathon training plan this morning.',
  ]],
  [STATUS, ['Acme Example moved to closed doors this morning.', 'Acme Example moved to closed captions.']],
  [TEAM, [
    'Alice Example joined the Platform team working lunch.',
    'Alice Example joined the Platform team working at the beach.',
    'Alice Example joined the Platform team leading a hike.',
    'Alice Example joined the Platform team meeting this morning.',
    'Alice Example joined the Platform team at dinner later that evening.',
    'Alice Example joined the soccer team working on drills.',
  ]],
  [WORKS, [
    'Alice Example joined Globex as an advisor.',
    'Alice Example joined Globex as a technical advisor.',
    'Alice Example joined Globex as a member.',
    'Alice Example joined Globex as a member of the advisory board.',
    'Alice Example joined Carol for dinner that night.',
  ]],
  [ROLE, ['Alice Example became manager for the night.']],
  [BOSS, [
    'Alice Example now reports to the office at nine.',
    'Alice Example now reports to the office before the director arrives.',
    'Alice Example now reports to the office, not the manager.',
  ]],
];
const CHANGES_KEPT: Array<[Saved, string[]]> = [
  [BASED, [
    'Acme Example moved to Lisbon.',
    'Acme Example moved its headquarters to Lisbon for the summer.',
  ]],
  [VENDOR, [
    'Acme Example now uses Adyen.',
    'Acme Example now uses Adyen for all payments.',
  ]],
  [WORKS, [
    'Alice Example joined Globex in Berlin.',
    'Alice Example joined Dr. Pepper.',
    'Alice Example joined Monday.com.',
    'Initech shut down, and she joined Globex.',
    'Alice Example joined LinkedIn after five years at Hooli.',
    'Alice Example joined Spotify in Stockholm.',
    'Alice Example joined Zoom last year.',
    'Alice Example now works at home for Globex.',
    'Alice Example now works at 10x Genomics.',
  ]],
  [LEAD, [
    'Acme Example took over as project lead.',
  ]],
  [OPS_LEAD, [
    'Acme Example announced Bob Example now leads operations.',
  ]],
  [LIVES, [
    'Alice Example moved to Lisbon for the summer.',
    'Alice Example moved to Lisbon for the season.',
    'Alice Example moved to Zoom Town.',
    'Alice Example moved to Table Mountain.',
    'Alice Example moved to Linear Park.',
    'Alice Example moved to March.',
    'Alice Example moved from Berlin to Lisbon for the winter.',
    'Alice Example moved to Lisbon as CTO.',
  ]],
  [PLAN, [
    'Acme Example switched to the Slack Pro plan.',
    'Acme Example switched to the Notion Business plan.',
    'Acme Example switched to the Family Health plan.',
  ]],
  [STATUS, [
    'Acme Example transitioned to retired hardware.',
  ]],
  [TEAM, [
    'Alice Example moved to the Platform team lead role.',
  ]],
  [BOSS, [
    'Alice Example now reports to April.',
    'Alice Example now reports to May.',
  ]],
];

/** Known limits, the same before #13161: unrelated, but nothing on the exception lists says so, so the saved value ends. */
const UNRELATED_ENDED: Array<[Saved, string[]]> = [
  [WORKS, [
    'Alice Example joined Carol at the airport.',
    'Alice Example joined Carol for karaoke.',
    'Alice Example joined Carol to talk pricing.',
    'Alice Example joined Carol in the garden.',
    'Alice Example joined Costco to save on groceries.',
    'Alice Example joined Peloton.',
    'Alice Example now works at a co-working space.',
    'Alice Example now works for exposure.',
    'Alice Example joined Carol with her kids.',
    "Alice Example joined Carol's birthday.",
    'Alice Example joined Carol on the train.',
  ]],
  [ROLE, [
    'Alice Example was named Godmother to her niece.',
    'Alice Example took on the role of peacemaker.',
    'Alice Example now works as a team with Bob.',
    'Alice Example was named Time 100 honoree.',
    'Alice Example took on a role in the community garden.',
    'Alice Example was named Volunteer Captain.',
  ]],
  [LIVES, [
    'Alice Example moved to Todoist.',
    "Alice Example moved to Carol's place for a bit.",
    'Alice Example moved to Page Two.',
    'Alice Example moved to Spanish lessons.',
  ]],
  [PLAN, [
    'Acme Example switched to the summer plan for deliveries.',
    'Acme Example switched to a remote-first plan.',
    'Acme Example switched to a four-day plan.',
  ]],
  [STATUS, [
    'Acme Example entered beta with its new app.',
  ]],
  [TEAM, [
    'Alice Example joined the Platform team at the pub.',
    'Alice Example joined the Platform team for karaoke.',
  ]],
];

const endOf = (saved: Saved, later: string): string | undefined => deriveSlotEnds(
  [{ id: 1, source_id: 'default', entity_slug: saved.entity, dimension: saved.dimension, value: saved.value, value_hash: valueHash(saved.value),
    valid_from: '2026-01-10', source_markdown_slug: 'conversations/2026-01-10/chat', fact: saved.fact, attributed_to: 'user', kind: 'fact' }],
  [{ id: 2, source_id: 'default', entity_slug: saved.entity, valid_from: '2026-03-10', source_markdown_slug: 'conversations/2026-03-10/chat',
    fact: later, attributed_to: 'user', kind: 'event' }],
).get(1)?.toISOString().slice(0, 10);

describe('#13161 deriveSlotEnds: a later sentence without a slot', () => {
  for (const [saved, sentences] of [...UNRELATED, ...UNRELATED_WITH_MORE_WORDS]) for (const later of sentences) {
    test('about something else leaves ' + saved.dimension + ' open: ' + later, () => { expect(endOf(saved, later)).toBeUndefined(); });
  }
  for (const [saved, sentences] of [...CHANGES, ...CHANGES_WITH_MORE_WORDS]) for (const later of sentences) {
    test('that states the change ends ' + saved.dimension + ': ' + later, () => { expect(endOf(saved, later)).toBe('2026-03-10'); });
  }
  for (const [saved, sentences] of CHANGES_KEPT) for (const later of sentences) {
    test('known limit, keeps ' + saved.dimension + ' beside the change: ' + later, () => { expect(endOf(saved, later)).toBeUndefined(); });
  }
  for (const [saved, sentences] of UNRELATED_ENDED) for (const later of sentences) {
    test('known limit, still ends ' + saved.dimension + ': ' + later, () => { expect(endOf(saved, later)).toBe('2026-03-10'); });
  }

  test('with a return to the same employer, a kept sentence leaves both facts to the next employer on record', () => {
    const works = (id: number, on: string, page: string, value: string, fact: string) => ({
      id, source_id: 'default', entity_slug: PERSON, dimension: 'employer', value, value_hash: valueHash(value), valid_from: on,
      source_markdown_slug: 'conversations/' + page, fact, attributed_to: 'user', kind: 'fact',
    });
    const ends = (between: string) => [...deriveSlotEnds([
      works(1, '2026-01-10', 'work', 'Acme Example', 'Alice Example works at Acme Example.'),
      works(3, '2026-03-10', 'other', 'Acme Example', 'Alice Example rejoined Acme Example.'),
      works(4, '2026-04-10', 'work', 'Initech', 'Alice Example works at Initech.'),
    ], [{ id: 2, source_id: 'default', entity_slug: PERSON, valid_from: '2026-02-10', source_markdown_slug: 'conversations/trip', fact: between, attributed_to: 'user', kind: 'event' }])]
      .map(([id, end]) => id + ' ' + end.toISOString().slice(0, 10));
    expect(ends('Alice Example left Monday for Porto.')).toEqual(['1 2026-04-10', '3 2026-04-10']);
    expect(ends('Alice Example joined Globex to take over as CEO.')).toEqual(['1 2026-02-10']);
  });
});

/**
 * No sentence ends a value on its own that the rule before #13161 kept. A fixed generator builds
 * GENERATED_CASES sentences, and ENDED_BEFORE lists the ones that rule ended (recorded from slots.ts at 84db8309).
 */
const GENERATED_CASES = 3_000;
const ENDED_BEFORE: ReadonlySet<number> = new Set([
  33, 48, 74, 98, 109, 159, 179, 189, 191, 194, 219, 257, 278, 318, 319, 326, 329, 337, 360, 384, 415, 452, 490, 545, 549, 552, 566, 567, 593, 637,
  642, 658, 671, 676, 702, 725, 742, 767, 770, 788, 789, 796, 798, 809, 837, 838, 841, 854, 868, 880, 886, 891, 906, 913, 941, 943, 947, 954, 974,
  1044, 1052, 1054, 1103, 1108, 1123, 1132, 1137, 1144, 1145, 1149, 1164, 1184, 1186, 1190, 1195, 1217, 1238, 1250, 1271, 1282, 1310, 1317, 1321,
  1351, 1372, 1388, 1426, 1449, 1453, 1473, 1510, 1522, 1549, 1550, 1552, 1573, 1575, 1602, 1603, 1607, 1618, 1626, 1638, 1651, 1662, 1663, 1678,
  1683, 1697, 1699, 1706, 1720, 1729, 1732, 1733, 1755, 1770, 1772, 1797, 1824, 1828, 1847, 1866, 1872, 1885, 1889, 1897, 1901, 1993, 1995, 1998,
  2004, 2014, 2049, 2058, 2062, 2067, 2069, 2082, 2093, 2101, 2104, 2109, 2129, 2135, 2140, 2160, 2164, 2203, 2215, 2254, 2255, 2258, 2271, 2291,
  2307, 2414, 2426, 2442, 2449, 2451, 2452, 2461, 2463, 2475, 2492, 2522, 2533, 2554, 2561, 2585, 2613, 2617, 2618, 2621, 2636, 2641, 2647, 2676,
  2685, 2691, 2692, 2696, 2699, 2701, 2716, 2720, 2721, 2723, 2736, 2739, 2746, 2747, 2804, 2805, 2810, 2826, 2835, 2838, 2841, 2848, 2877, 2894,
  2895, 2915, 2917, 2925, 2926, 2935, 2958, 2963, 2982,
]);

function* generatedCases(): Generator<[Saved, string]> {
  let seed = 13161;
  const pick = <T,>(from: readonly T[]): T => {
    seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return from[((t ^ (t >>> 14)) >>> 0) % from.length]!;
  };
  const subjects = ['Alice Example', 'Bob Example', 'She', 'The user', "Alice Example's brother", "The user's sister", 'The team lead', 'The company', 'Acme Example', "Acme Example's app", 'Globex', 'They', 'A friend of Alice Example', 'The VP at Acme Example'];
  const joins = [' said ', ' said that ', ' mentioned ', ' confirmed the offer and ', ' quit and ', ' told Bob Example that ', ' sold the house and ', ' while ', ' but ', '. ', '; ', ' then '];
  const cues = ['joined Globex', 'joined Carol Example for lunch', 'joined Slack', 'left Acme Example for Globex', 'left Monday for Porto', 'moved to Lisbon', 'moved to Slack', 'moved from Berlin to Porto', 'was promoted to CTO', 'was named Employee of the Year', 'now works at 3M', 'now works as a nurse', 'upgraded to Pro', 'switched to free shipping', 'moved to Series B', 'now reports to Carol Example', 'joined the Data team', 'now uses AWS for cloud hosting', 'switched its vendor to Adyen', 'took over as operations lead', 'now leads operations'];
  const saved = [WORKS, ROLE, LIVES, BASED, PLAN, STATUS, BOSS, TEAM, VENDOR, CLOUD, LEAD, OPS_LEAD];
  for (let i = 0; i < GENERATED_CASES; i++) {
    let text = pick(subjects);
    for (let clauses = pick([1, 2]); clauses > 0; clauses--) text += pick(joins) + pick(['', pick(subjects) + ' ']) + pick(cues);
    yield [pick(saved), text + '.'];
  }
}

test('#13161 no generated sentence ends a value the earlier rule kept', () => {
  const added: string[] = [];
  let stillEnded = 0;
  let index = 0;
  for (const [saved, text] of generatedCases()) {
    const ended = endOf(saved, text) !== undefined;
    if (ended && !ENDED_BEFORE.has(index)) added.push(saved.dimension + ': ' + text);
    if (ended) stillEnded++;
    index++;
  }
  expect(added).toEqual([]);
  expect(stillEnded).toBeGreaterThan(0);
});

describe('#13161 deriveSlotEnds stays cheap on hostile text', () => {
  const hostile: Array<[string, Saved, string]> = [
    ['spaces', WORKS, 'Alice Example joined Slack to lead' + ' '.repeat(20_000) + '1.'],
    ['words', WORKS, 'Alice Example joined Slack to lead ' + 'a '.repeat(10_000) + '1.'],
    ['auxiliaries', LIVES, 'Alice Example ' + 'now '.repeat(4_000) + 'x ' + 'moved to Lisbon for dinner, '.repeat(16)],
    ['short auxiliaries', LIVES, 'Alice Example ' + 'now '.repeat(120) + 'x ' + 'moved to Lisbon for dinner, '.repeat(16)],
    ['possessives', LIVES, "Alice Example's x ".repeat(2_000) + '1 moved to Lisbon'],
    ['teams joined', WORKS, 'Alice Example ' + 'joined Platform team '.repeat(2_000)],
    ['reports', WORKS, 'Alice Example said '.repeat(2_000) + 'she joined Globex'],
  ];
  for (const [name, saved, text] of hostile) test(name, () => {
    const started = performance.now();
    endOf(saved, text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

for (const backend of testBackends()) {
  describe('#13161 fact readers (' + backend + ')', () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const template = await persistencePostgresTemplate(requirePostgresTestDatabase());
        const clone = await template.clone();
        engine = clone.engine; close = clone.close; dispose = template.dispose;
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
    }, 180_000);
    afterAll(async () => { await close?.(); await dispose?.(); }, 60_000);

    async function say(entity: string, day: string, fact: string, slot: Saved | null): Promise<void> {
      const page = 'conversations/' + day + '/' + entity.replace('/', '-');
      await engine.putPage(page, { type: 'conversation' as never, title: 'Chat ' + day, compiled_truth: '**user** (' + day + ' 10:00 AM): ' + fact, timeline: '', frontmatter: { date: day } });
      await engine.executeRaw(
        "INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, confidence, notability, source, source_markdown_slug, valid_from, dimension, value, value_hash, dim_status, attributed_to) " +
        "VALUES ('default', $1, $2, $3, 'world', 1, 'high', 'cli:extract-conversation-facts', $4, $5::timestamptz, $6, $7, $8, $9, 'user')",
        [entity, fact, slot ? 'fact' : 'event', page, day + 'T10:00:00Z', slot?.dimension ?? null, slot?.value ?? null, slot ? valueHash(slot.value) : null, slot ? 'active' : null]);
    }
    const ctx = (remote: boolean): OperationContext => ({
      engine, config: { engine: engine.kind } as never, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, dryRun: false, sourceId: 'default', remote,
      emitResponseMeta() {},
    });

    /** Which of the readers still state the saved fact: recall and the entity card for the owner and a remote agent, then search's saved facts. */
    async function readers(saved: Saved, name: string, words: string): Promise<Record<string, boolean>> {
      const out: Record<string, boolean> = {};
      for (const remote of [false, true]) {
        const who = remote ? 'remote' : 'local';
        out['recall ' + who] = JSON.stringify(await operationsByName.recall!.handler(ctx(remote), { entity: saved.entity })).includes(saved.fact);
        out['entity ' + who] = JSON.stringify(await operationsByName.entity!.handler(ctx(remote), { name })).includes(saved.fact);
        out['search ' + who] = (await matchingSavedFacts(ctx(remote), { sourceId: 'default' }, words)).facts.some(f => f.fact === saved.fact);
      }
      return out;
    }
    const everywhere = (value: boolean) => ({
      'recall local': value, 'entity local': value, 'search local': value, 'recall remote': value, 'entity remote': value, 'search remote': value,
    });

    const cases: Array<[Omit<Saved, 'entity' | 'fact'>, string, string, string, string]> = [
      [{ dimension: 'employer', value: 'Initech Example' }, 'works at Initech Example', 'works Initech', 'left Monday for Porto', 'left Initech for Globex'],
      [{ dimension: 'role', value: 'VP of Sales' }, 'is VP of Sales', 'VP Sales', 'was named Employee of the Year', 'was named Chief Revenue Officer'],
      [{ dimension: 'location', value: 'Berlin' }, 'lives in Berlin', 'lives Berlin', 'moved to Thursday for the review', 'moved to Lisbon'],
      [{ dimension: 'location', value: 'Berlin' }, 'is headquartered in Berlin', 'headquartered Berlin', 'moved to Google Workspace', 'moved its headquarters to Lisbon'],
      [{ dimension: 'plan', value: 'Enterprise' }, 'is on the Enterprise plan', 'Enterprise plan', 'switched to free shipping', 'downgraded to Pro'],
    ];
    for (const [i, [slot, saying, words, unrelated, change]] of cases.entries()) {
      test(slot.dimension + ' survives "' + unrelated + '" and ends at "' + change + '" in recall, entity and search', async () => {
        const company = saying.startsWith('is headquartered') || slot.dimension === 'plan';
        const name = ['Dana', 'Erin', 'Frank', 'Northwind', 'Fabrikam'][i]! + ' Example';
        const entity = (company ? 'companies/' : 'people/') + name.toLowerCase().replace(' ', '-');
        await engine.putPage(entity, { type: (company ? 'company' : 'person') as never, title: name, compiled_truth: '# ' + name, timeline: '', frontmatter: {} });
        const saved: Saved = { ...slot, entity, fact: name + ' ' + saying + '.' };
        const query = name + ' ' + words;
        await say(entity, '2026-01-10', saved.fact, saved);
        expect(await readers(saved, name, query)).toEqual(everywhere(true));
        await say(entity, '2026-03-10', name + ' ' + unrelated + '.', null);
        expect(await readers(saved, name, query)).toEqual(everywhere(true));
        await say(entity, '2026-04-10', name + ' ' + change + '.', null);
        expect(await readers(saved, name, query)).toEqual(everywhere(false));
      }, 120_000);
    }
  });
}
