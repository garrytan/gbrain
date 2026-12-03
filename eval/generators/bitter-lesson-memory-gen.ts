/**
 * Deterministic multi-channel corpus generator and whole-corpus verifier for
 * bitter-lesson-memory (Plan v5).
 *
 * Scientific inquiry source: Arjun Kumar, "The Bitter Lesson for Agent Memory"
 * (Hatchery, 2026-12-02, https://hatchery.build/blog/the-bitter-lesson-for-agent-memory).
 *
 * Generates seeded, 100% deterministic multi-channel conversation worlds:
 *   - Default Plan v5 geometry: 300 sessions x ~800 tokens (~240,000 tokens/world,
 *     below OpenAI's 272K long-prompt cliff and 4x the 60K evidence cap).
 *   - 36 questions per world across all 8 strata:
 *       S1=6, S2=8, S3=4, S4=4, S5=2, S6=4, S7=2, S8=6.
 *   - Enforces every Plan v5 invariant programmatically via auditWorldCorpus():
 *       * S2 >= 100 distractor sessions per entity in 300-session worlds
 *       * S2 zero-overlap items return 0 SQLite FTS5 hits on target turn for query content tokens
 *       * S2 scripted entity-enumeration shortcut stays < 75% accuracy at 60K evidence cap
 *       * Non-S3 primary entities are 2-word names; S3 has exact 50/50 1-word vs 2-word split
 *       * S4 has exact 2 changed / 2 unchanged items with cue-free present-state phrasing
 *       * S5 abstentions have verified zero supporting mentions across the whole corpus
 *       * S7 gold turns live strictly in the latest 20% (phase: 'late', T_early..T_final)
 *       * S8 questions carry disjoint 4th-family author provenance (xai:grok-4.7)
 *       * Single-paragraph turn text admissibility, zero inline [ev:...] tags, zero private/banned names.
 */
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { seededRandom } from '../runner/stats/paired.ts';
import { PATTERNS as NAME_GUARD_PATTERNS } from '../runner/name-guard.ts';
import { canonicalStreamSha256, checkTurnTextAdmissibility, normalizeTurnText, renderFullContextArchive } from '../runner/blm/codec.ts';
import { estimateBlmTokens } from '../runner/blm/evidence-meter.ts';
import {
  BLM_ASYNC_CHANNELS,
  BLM_CHANNELS,
  BLM_DEFAULT_SESSIONS_PER_WORLD,
  BLM_MAX_EVIDENCE_TOKENS,
  BLM_QUESTIONS_PER_WORLD,
  BLM_STRATUM_COUNTS,
  BLM_SYNC_MAX_TURN_GAP_MINUTES,
  BLM_WORLD_T_FINAL,
  assertSafeWorldId,
  blmEventId,
  type BlmCanonicalSession,
  type BlmCanonicalTurn,
  type BlmChannel,
  type BlmLedgerEntry,
  type BlmQuestion,
  type BlmRendererReceipt,
  type BlmSplit,
  type BlmWorld,
} from '../runner/blm/types.ts';

export const DEFAULT_RENDERER_MODEL = 'template:blm-gen/1';

/** Cue words forbidden in S4 prompts so S4 questions cannot be distinguished from S1/S2 by wording. */
export const S4_FORBIDDEN_CUE_RE = /\b(changed|still|latest|updated|superseded|retracted|replaced|previously|currently|nowadays|revised|former|original|most recent|anymore|as of now)\b/i;

/** Curated fictional speaker and organization pools stay strictly synthetic and public-safe. */

const SPEAKERS = [
  'Nadia Okafor',
  'Devon Reyes',
  'Priya Subramanian',
  'Caleb Thornton',
  'Tessa Lindholm',
  'Mateo Alvarez',
  'Hana Watanabe',
  'Owen Gallagher',
  'Amira Haddad',
  'Bram Vermeer',
  'Keiko Fujimoto',
  'Soren Lindqvist',
  'Farah Mansoor',
  'Jonas Becker',
  'Elena Petrov',
  'Darius Mensah',
] as const;

const ORG_FIRST = [
  'Harbor', 'Meridian', 'Kestrel', 'Cobalt', 'Redwood', 'Alder', 'Quarry', 'Banyan',
  'Summit', 'Cedar', 'Orchard', 'Vanguard', 'Linden', 'Granite', 'Canyon', 'Beacon',
  'Timber', 'Juniper', 'Solstice', 'Cascadia', 'Copper', 'Birchwood', 'Saffron', 'Silverline',
  'Northstar', 'Sequoia', 'Ironwood', 'Crestview', 'Clearwater', 'Brookfield', 'Highland', 'Pinecrest',
] as const;

const ORG_SECOND = [
  'Freightway', 'Solar', 'Robotics', 'Transit', 'Grid', 'Coldchain', 'Medical', 'Telemetry',
  'Foundry', 'Biotics', 'Rail', 'Marine', 'Avionics', 'Logistics', 'Packaging', 'Photovoltaics',
  'Hydraulics', 'Diagnostics', 'Materials', 'Systems', 'Shipping', 'Optics', 'Ventures', 'Foods',
] as const;

const ONE_WORD_S3_ORGS = [
  'Vespera', 'Kalypso', 'Orvieto', 'Tamarind', 'Caldera', 'Mariposa', 'Aurelia', 'Paloma',
  'Verbena', 'Sirocco', 'Zirconia', 'Trellis',
] as const;

const SEALED_TEMPLATE_FAMILIES = [
  'sealed-field-ops-v5',
  'sealed-clinical-supply-v5',
  'sealed-energy-grid-v5',
  'sealed-marine-freight-v5',
] as const;

const DEV_TEMPLATE_FAMILY = 'dev-logistics-ops-v5';

export interface GenerateWorldOptions {
  worldId: string;
  split?: BlmSplit;
  seed?: number;
  /** Number of sessions in the world (default 300 for ~240K-token Plan v5 geometry). */
  sessionCount?: number;
  /** Target average tokens per session (default 800 -> ~240K total at 300 sessions). */
  targetTokensPerSession?: number;
}

/** Deterministic SHA-256 over the canonical world payload (sessions, questions, gold answers, and ledger). */
export function computeBlmWorldSha256(
  world: Pick<BlmWorld, 'world_id' | 'split' | 'seed' | 'sessions' | 'questions' | 'ledger'>,
): string {
  return createHash('sha256')
    .update(JSON.stringify({
      world_id: world.world_id,
      split: world.split,
      seed: world.seed,
      sessions: world.sessions,
      questions: world.questions,
      ledger: world.ledger,
    }))
    .digest('hex');
}

/** Builds a verifiable offline rendering receipt binding a rendered world back to its template stream digest. */
export function buildRendererReceipt(opts: {
  templateWorld: BlmWorld;
  renderedWorld: BlmWorld;
  renderedAt?: string;
}): BlmRendererReceipt {
  const templateSha = canonicalStreamSha256(opts.templateWorld.sessions);
  const renderedSha = canonicalStreamSha256(opts.renderedWorld.sessions);
  if (opts.templateWorld.world_id !== opts.renderedWorld.world_id) {
    throw new Error(`renderer receipt world_id mismatch: template=${opts.templateWorld.world_id} rendered=${opts.renderedWorld.world_id}`);
  }
  if (renderedSha === templateSha) {
    throw new Error(`rendered world ${opts.renderedWorld.world_id} stream is identical to template stream (refusing unrendered template)`);
  }
  const turnsRendered = opts.renderedWorld.sessions.reduce((sum, s) => sum + s.turns.length, 0);
  return {
    schema_version: 'blm-renderer-receipt/v1',
    renderer_model: 'xai:grok-4.7',
    world_id: opts.renderedWorld.world_id,
    template_stream_sha256: templateSha,
    rendered_stream_sha256: renderedSha,
    rendered_at: opts.renderedAt ?? new Date().toISOString(),
    sessions_rendered: opts.renderedWorld.sessions.length,
    turns_rendered: turnsRendered,
  };
}

/** Verifies offline xai:grok-4.7 rendering provenance and canonical stream transformation for counted worlds. */
export function verifyRendererReceipt(world: BlmWorld): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  if (world.renderer_model !== 'xai:grok-4.7') {
    errors.push(`world ${world.world_id} has renderer_model=${JSON.stringify(world.renderer_model)}; counted waves require 'xai:grok-4.7'`);
  }
  const receipt = world.renderer_receipt;
  if (!receipt) {
    errors.push(`world ${world.world_id} is missing renderer_receipt proving offline xai:grok-4.7 stream transformation`);
    return { ok: false, errors };
  }
  if (receipt.schema_version !== 'blm-renderer-receipt/v1') {
    errors.push(`unsupported renderer_receipt schema_version=${JSON.stringify(receipt.schema_version)}`);
  }
  if (receipt.renderer_model !== 'xai:grok-4.7') {
    errors.push(`renderer_receipt.renderer_model must be 'xai:grok-4.7', got ${JSON.stringify(receipt.renderer_model)}`);
  }
  if (receipt.world_id !== world.world_id) {
    errors.push(`renderer_receipt.world_id (${receipt.world_id}) != world.world_id (${world.world_id})`);
  }
  const hex64 = /^[0-9a-f]{64}$/;
  if (!hex64.test(receipt.template_stream_sha256)) {
    errors.push('renderer_receipt.template_stream_sha256 must be a 64-char hex SHA-256');
  }
  if (!hex64.test(receipt.rendered_stream_sha256)) {
    errors.push('renderer_receipt.rendered_stream_sha256 must be a 64-char hex SHA-256');
  }
  const actualStreamSha = canonicalStreamSha256(world.sessions);
  if (receipt.rendered_stream_sha256 !== actualStreamSha) {
    errors.push(`renderer_receipt.rendered_stream_sha256 (${receipt.rendered_stream_sha256.slice(0, 12)}) != canonicalStreamSha256(world.sessions) (${actualStreamSha.slice(0, 12)})`);
  }
  if (receipt.rendered_stream_sha256 === receipt.template_stream_sha256) {
    errors.push('renderer_receipt.rendered_stream_sha256 equals template_stream_sha256 (stream was not transformed)');
  }
  if (receipt.sessions_rendered !== world.sessions.length) {
    errors.push(`renderer_receipt.sessions_rendered (${receipt.sessions_rendered}) != world.sessions.length (${world.sessions.length})`);
  }
  const actualTurns = world.sessions.reduce((sum, s) => sum + s.turns.length, 0);
  if (receipt.turns_rendered !== actualTurns) {
    errors.push(`renderer_receipt.turns_rendered (${receipt.turns_rendered}) != total turns (${actualTurns})`);
  }
  if (!Number.isFinite(Date.parse(receipt.rendered_at))) {
    errors.push(`renderer_receipt.rendered_at is not a valid ISO timestamp: ${JSON.stringify(receipt.rendered_at)}`);
  }
  const expectedWorldSha = computeBlmWorldSha256(world);
  if (world.world_sha256 !== expectedWorldSha) {
    errors.push(`world.world_sha256 (${world.world_sha256.slice(0, 12)}) != recomputed payload SHA-256 (${expectedWorldSha.slice(0, 12)})`);
  }
  for (const q of world.questions) {
    if (q.stratum === 'S8' && q.unanticipated_author_family !== 'xai:grok-4.7') {
      errors.push(`${q.question_id} S8 unanticipated_author_family must be 'xai:grok-4.7', got ${JSON.stringify(q.unanticipated_author_family)}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function hashSeed(str: string): number {
  const h = createHash('sha256').update(str).digest();
  return h.readUInt32LE(0);
}

function addMinutesUtc(baseMs: number, minutes: number): string {
  const d = new Date(baseMs + Math.round(minutes) * 60_000);
  // Minute precision (:00Z) guarantees exact round-trip through gbrain's imessage-slack parser.
  return d.toISOString().slice(0, 16) + ':00Z';
}

function pick<T>(rng: () => number, list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)]!;
}

function pickDistinct<T>(rng: () => number, list: readonly T[], count: number): T[] {
  const copy = [...list];
  const out: T[] = [];
  for (let i = 0; i < count && copy.length > 0; i++) {
    const idx = Math.floor(rng() * copy.length);
    out.push(copy.splice(idx, 1)[0]!);
  }
  return out;
}

/** Deterministic domain chatter generator scaled to hit ~800 tokens/session with realistic channel noise. */
function buildChatterParagraph(
  rng: () => number,
  domainStyle: string,
  mentionedOrgs: readonly string[],
  targetWords: number,
  channel: BlmChannel,
): string {
  const topics = domainStyle.includes('dev')
    ? [
      'warehouse dock throughput stayed within normal variance during the Tuesday morning shift',
      'barcode scanner firmware rolled out across bay terminals after the weekend maintenance check',
      'regional pallet staging schedules were balanced between the west annex and cross-dock lanes',
      'carrier manifest checksums matched the nightly batch upload with zero rejected parcels',
      'cold-room humidity gauges held steady during the overnight defrost calibration cycle',
      'dispatch queues cleared ahead of the afternoon cutoff once the secondary conveyor resumed',
      'fuel surcharge spreadsheets were reconciled against the quarterly mileage archive',
      'loading ramp safety checklists were signed off by both the day and swing shift leads',
      'return-authorization labels were printed in duplicate after a minor spooler jam',
      'freight bill auditing flagged two rounding discrepancies that accounting resolved before close',
    ]
    : [
      'regional telemetry nodes reported steady packet delivery throughout the overnight inspection window',
      'field calibration kits passed bench validation before heading out to the southern depot',
      'preventive maintenance tickets were triaged by subsystem priority during the morning huddle',
      'quarterly vendor compliance binders were archived after legal confirmed the annex signatures',
      'shift handoff notes flagged a brief sensor drift on rack four that cleared after recalibration',
      'procurement receipts reconciled cleanly against the monthly cost center ledger without variance',
      'spare parts inventory counts matched the physical shelf audit across both annex storerooms',
      'routing table snapshots were backed up prior to the scheduled weekend firmware refresh',
      'service-level response medians improved slightly after re-indexing the regional intake queue',
      'site access badges for visiting technicians were renewed under the standard thirty-day policy',
    ];
  const channelFlavor = channel === 'email'
    ? 'Per the attached operational digest, please review the line items below before Friday close.'
    : channel === 'ticket-thread'
      ? 'Logged follow-up verification notes on the active queue item after reproducing the baseline trace.'
      : channel === 'meeting-notes'
        ? 'Action items from the standing sync were confirmed with each functional owner in attendance.'
        : 'Sharing a quick floor check from the morning standup so everyone has the same baseline.';

  const sentences: string[] = [channelFlavor];
  let words = channelFlavor.split(/\s+/).length;
  let orgIdx = 0;
  let guard = 0;
  while (words < targetWords && guard < 40) {
    guard++;
    const base = pick(rng, topics);
    const org = mentionedOrgs.length > 0 ? mentionedOrgs[orgIdx % mentionedOrgs.length] : null;
    orgIdx++;
    const metric = 14 + Math.floor(rng() * 82);
    const line = org
      ? `For ${org}, ${base} (batch ref ${metric}).`
      : `Across the operations floor, ${base} (check #${metric}).`;
    sentences.push(line);
    words += line.split(/\s+/).length;
  }
  return normalizeTurnText(sentences.join(' '));
}

interface S2ScenarioSpec {
  questionTemplate: (entity: string) => string;
  queryContentTokens: string[];
  zeroOverlapTurn: (entity: string, answer: string) => string;
  low25Turn: (entity: string, answer: string) => string;
  answers: readonly string[];
  /** Same-domain synonym-rich distractors so 1-turn FTS OR-synonym queries return dozens of plausible false hits. */
  distractorLines: readonly ((entity: string, ref: number) => string)[];
}

/**
 * S2 paraphrase scenarios (R61 hardened).
 * Zero-overlap turns intentionally share ZERO stemmed tokens (SQLite FTS5 porter unicode61)
 * with queryContentTokens AND avoid first-guess synonyms that saturate distractorLines,
 * while low25 turns share exactly 1 of 4 queryContentTokens heavily collided across distractors.
 */
const S2_SCENARIOS: readonly S2ScenarioSpec[] = [
  {
    questionTemplate: e => `Which coastal port did ${e} designate for winter maritime customs clearance?`,
    queryContentTokens: ['coastal', 'port', 'maritime', 'customs'],
    zeroOverlapTurn: (e, a) => `For cold-weather sea-lane entry, ${e} routes incoming January oceanic loads and import duty filings strictly through ${a}.`,
    low25Turn: (e, a) => `For cold-weather sea-lane entry, ${e} uses the ${a} port for incoming January oceanic loads and import duty filings.`,
    answers: ['Tacoma Terminal Nine', 'Savannah Berth Four', 'Halifax Pier Six', 'Rotterdam Basin Twelve'],
    distractorLines: [
      (e, n) => `${e} reviewed port crane telemetry, pier entry logs, and oceanic import duty invoices for January berth batch #${n}.`,
      (e, n) => `${e} reconciled maritime customs broker duty filings on cold-weather pier manifest #${n} for incoming sea-lane loads.`,
      (e, n) => `${e} updated vessel crew security passes and January harbor pier lighting ticket #${n} along oceanic routes.`,
      (e, n) => `${e} checked border clearance duty filings and incoming oceanic load queues on port batch #${n}.`,
      (e, n) => `${e} confirmed cold-weather winter storm rosters across coastal pier bays and import customs lanes (ref #${n}).`,
      (e, n) => `${e} archived maritime insurance riders and January ice-forecast advisories for sea-lane oceanic turnaround #${n}.`,
      (e, n) => `${e} audited harbor pilot bills, pier gate badges, and import duty manifests for incoming dock loads #${n}.`,
      (e, n) => `${e} signed off on berth dredging routes and customs scanner checks for oceanic pier terminal #${n}.`,
      (e, n) => `${e} logged pier fender repairs and incoming January sea-lane freight counts on oceanic vessel manifest #${n}.`,
      (e, n) => `${e} verified basin depth soundings and routine import duty filings across maritime pier routes #${n}.`,
    ],
  },
  {
    questionTemplate: e => `What emergency backup power generator fuel does ${e} mandate during grid blackouts?`,
    queryContentTokens: ['emergency', 'generator', 'blackout', 'mandate'],
    zeroOverlapTurn: (e, a) => `When municipal mains fail completely, ${e} feeds its subterranean standby combustors strictly with ${a} to sustain facility current.`,
    low25Turn: (e, a) => `When municipal mains fail, ${e} feeds its emergency subterranean standby combustors strictly with ${a} to sustain facility current.`,
    answers: ['renewable hydrotreated diesel', 'compressed biogas blend', 'ultra-low sulfur kerosene', 'liquefied propane reserve'],
    distractorLines: [
      (e, n) => `${e} completed routine standby generator load-bank test #${n} verifying municipal mains transfer and facility current voltage.`,
      (e, n) => `${e} inspected yard diesel fuel-card receipts for fleet batch #${n} without modifying subterranean standby combustor tanks.`,
      (e, n) => `${e} updated the blackout pager tree for municipal mains fail drills (#${n}) to sustain facility current continuity.`,
      (e, n) => `${e} audited subterranean standby combustor bearings and backup power breaker panels during maintenance window #${n}.`,
      (e, n) => `${e} reconciled monthly municipal mains feeder bills and emergency lighting current checks for facility annex #${n}.`,
      (e, n) => `${e} verified propane forklift cylinder cages and standby combustor exhaust louvers on generator checklist #${n}.`,
      (e, n) => `${e} reviewed municipal mains frequency logs and UPS transfer-switch latency from facility blackout drill #${n}.`,
      (e, n) => `${e} scheduled quarterly fuel-filter checks on standby combustor enclosures sustaining emergency facility power #${n}.`,
      (e, n) => `${e} confirmed oil-sample lab results on subterranean standby generator housings and utility mains meters (ref #${n}).`,
      (e, n) => `${e} archived kerosene space-heater rules and municipal mains outage staffing schedules for facility shift #${n}.`,
    ],
  },
  {
    questionTemplate: e => `Which external cybersecurity auditor reviewed ${e} before the enterprise procurement signoff?`,
    queryContentTokens: ['cybersecurity', 'auditor', 'procurement', 'signoff'],
    zeroOverlapTurn: (e, a) => `Before finalizing enterprise onboarding, ${e} engaged ${a} to execute adversarial intrusion tests and verify cryptographic safeguards.`,
    low25Turn: (e, a) => `Before finalizing enterprise onboarding, ${e} engaged ${a} as the independent auditor for adversarial intrusion tests and cryptographic safeguards.`,
    answers: ['Bramble Risk Labs', 'Cinder Shield Partners', 'Keystone Trust Group', 'Veridian Assurance Co'],
    distractorLines: [
      (e, n) => `${e} closed cybersecurity SOC ticket #${n} verifying internal cryptographic safeguards and VPN intrusion alerts.`,
      (e, n) => `${e} forwarded enterprise onboarding procurement questionnaire #${n} after checking cryptographic safeguards templates.`,
      (e, n) => `${e} completed quarterly internal auditor intrusion test logs and enterprise onboarding badge review #${n}.`,
      (e, n) => `${e} logged enterprise onboarding signoff reminders for SSL cryptographic safeguards renewal #${n}.`,
      (e, n) => `${e} reviewed adversarial intrusion tests scope boilerplate and security compliance checklists during onboarding huddle #${n}.`,
      (e, n) => `${e} verified MFA cryptographic safeguards and automated intrusion tests drill stats for enterprise cohort #${n}.`,
      (e, n) => `${e} archived ISO cryptographic safeguards appendices and external onboarding questionnaire files under ticket #${n}.`,
      (e, n) => `${e} tracked enterprise onboarding signature routing and procurement intrusion-audit PO approvals for queue #${n}.`,
      (e, n) => `${e} checked endpoint intrusion detection versions and auditor cryptographic safeguards folders on sprint #${n}.`,
      (e, n) => `${e} reconciled cybersecurity adversarial intrusion training and enterprise onboarding intake logs for week #${n}.`,
    ],
  },
  {
    questionTemplate: e => `What refrigerated transit temperature threshold triggers automatic spoilage rejection at ${e}?`,
    queryContentTokens: ['refrigerated', 'temperature', 'spoilage', 'rejection'],
    zeroOverlapTurn: (e, a) => `Across overland cold-chain runs, ${e} automatically condemns any perishable consignment whose internal thermal reading rises above ${a}.`,
    low25Turn: (e, a) => `Across overland cold-chain runs, ${e} automatically condemns any perishable consignment whose internal temperature reading rises above ${a}.`,
    answers: ['4.5 degrees Celsius', '6.0 degrees Celsius', '2.8 degrees Celsius', '5.2 degrees Celsius'],
    distractorLines: [
      (e, n) => `${e} inspected overland refrigerated trailer gaskets; ambient dock thermal reading held at 12.5 degrees Celsius (#${n}).`,
      (e, n) => `${e} archived weekly overland temperature printouts showing 1.4 degrees Celsius on perishable consignment manifest #${n}.`,
      (e, n) => `${e} renewed spoilage insurance and checked automated rejection-form printers on bay #${n} (ambient 14.0 degrees Celsius).`,
      (e, n) => `${e} ran defrost calibration on refrigerated staging bay #${n} with frozen rack thermal reading at -18.0 degrees Celsius.`,
      (e, n) => `${e} checked overland cold-chain probe uptime; perishable consignment wash-out water logged 40.0 degrees Celsius (#${n}).`,
      (e, n) => `${e} reconciled dry-ice invoices and temperature logger ice-bath calibration at 0.0 degrees Celsius for shift #${n}.`,
      (e, n) => `${e} logged perishable consignment pallet counts and spoilage-claim reminders; bay thermal reading 3.1 degrees Celsius (#${n}).`,
      (e, n) => `${e} verified compressor belt tension on overland cold-chain vans holding 1.9 degrees Celsius during check #${n}.`,
      (e, n) => `${e} updated rejection-lane signage and perishable consignment thermal reading checklists (reference 0.5 degrees Celsius, #${n}).`,
      (e, n) => `${e} reviewed ambient yard temperature logs (17.0 degrees Celsius) and overnight overland reefer fuel on batch #${n}.`,
    ],
  },
  {
    questionTemplate: e => `Which legal jurisdiction governs binding arbitration disputes under the ${e} master agreement?`,
    queryContentTokens: ['jurisdiction', 'arbitration', 'disputes', 'governing'],
    zeroOverlapTurn: (e, a) => `Under its umbrella commercial terms, ${e} stipulates that any irreconcilable bilateral impasse is adjudicated exclusively in ${a}.`,
    low25Turn: (e, a) => `Under its umbrella commercial terms, ${e} stipulates that formal arbitration for any irreconcilable bilateral impasse is seated in ${a}.`,
    answers: ['Zurich Canton', 'Delaware Chancery', 'Singapore International Center', 'Ontario Commercial List'],
    distractorLines: [
      (e, n) => `${e} circulated umbrella commercial terms redline #${n} covering bilateral notice addresses and routine arbitration calendars.`,
      (e, n) => `${e} reviewed outside counsel retainers and formal bilateral arbitration formatting under commercial terms sync #${n}.`,
      (e, n) => `${e} archived signed NDA counterparts, commercial terms riders, and jurisdiction tax-exemption certificates (#${n}).`,
      (e, n) => `${e} logged minor bilateral billing impasse credits (ticket #${n}) settled informally outside formal arbitration proceedings.`,
      (e, n) => `${e} checked umbrella master agreement renewal dates, commercial terms annexes, and arbitration notice tables (#${n}).`,
      (e, n) => `${e} verified court filing fee tables and bilateral commercial arbitration workshop notes in legal digest #${n}.`,
      (e, n) => `${e} updated commercial terms repository tags and bilateral impasse escalation aliases for account pack #${n}.`,
      (e, n) => `${e} reconciled corporate registration filings and umbrella arbitration venue-waiver templates on docket #${n}.`,
      (e, n) => `${e} confirmed formal bilateral arbitration panel fee schedules in the commercial terms handbook (memo #${n}).`,
      (e, n) => `${e} filed routine bilateral compliance attestations and governing commercial terms insurance copies (#${n}).`,
    ],
  },
  {
    questionTemplate: e => `What specialized optical sensor calibration target does ${e} require on assembly benches?`,
    queryContentTokens: ['optical', 'sensor', 'calibration', 'assembly'],
    zeroOverlapTurn: (e, a) => `At final production sign-off, ${e} verifies imaging head geometry across every line station using a ${a} reference surface.`,
    low25Turn: (e, a) => `At final production sign-off, ${e} runs imaging head calibration across every line station using a ${a} reference surface.`,
    answers: ['matte ceramic checkerboard plate', 'anodized titanium reticle grid', 'borosilicate prism reference', 'quartz laser alignment target'],
    distractorLines: [
      (e, n) => `${e} restocked optical lens wipes and imaging head ESD straps across production assembly bench bay #${n}.`,
      (e, n) => `${e} logged sensor calibration sticker dates and imaging head reference surface cleaning audits on line #${n}.`,
      (e, n) => `${e} checked imaging head bracket screws and overhead bench lighting lux meters at production station #${n}.`,
      (e, n) => `${e} verified laser safety goggles and optical reference surface warning decals on final floor check #${n}.`,
      (e, n) => `${e} archived assembly fixture maintenance tickets and imaging head calibration cable checks (batch #${n}).`,
      (e, n) => `${e} reconciled calibration lab shipping labels and protective foam reference surface trays for depot #${n}.`,
      (e, n) => `${e} reviewed bench power-supply grounding and imaging head alignment-jig storage racks (ref #${n}).`,
      (e, n) => `${e} confirmed dust-cover replacements on optical imaging head rigs and assembly station sensors (log #${n}).`,
      (e, n) => `${e} updated final production handoff checklists for camera serial scans and reference surface storage #${n}.`,
      (e, n) => `${e} audited spare imaging head mounting plates and routine calibration timestamp syncs on station #${n}.`,
    ],
  },
  {
    questionTemplate: e => `Which hazardous waste disposal contractor handles spent lithium modules for ${e}?`,
    queryContentTokens: ['hazardous', 'disposal', 'contractor', 'lithium'],
    zeroOverlapTurn: (e, a) => `At end of service life, ${e} consigns exhausted rechargeable cell assemblies quarterly to ${a} for regulated pyro-metallurgical processing.`,
    low25Turn: (e, a) => `At end of service life, ${e} consigns exhausted lithium cell assemblies quarterly to ${a} for regulated pyro-metallurgical processing.`,
    answers: ['Basalt Recovery Services', 'Osprey Reclamation Corp', 'Helios Metals Recycling', 'Clearstream Cell Works'],
    distractorLines: [
      (e, n) => `${e} audited hazardous-material drum labels and exhausted lithium cell assemblies weigh-in sheets on dock #${n}.`,
      (e, n) => `${e} archived waste disposal manifests and regulated lithium cell processing receipts for building #${n}.`,
      (e, n) => `${e} verified contractor safety badges and exhausted lithium cell assemblies storage-cage tags (check #${n}).`,
      (e, n) => `${e} logged spill-kit restocking and quarterly end-of-life lithium cell pickup schedules on ticket #${n}.`,
      (e, n) => `${e} reconciled pallet wrapping counts and regulated lithium cell processing placards for staging bay #${n}.`,
      (e, n) => `${e} checked thermal-blanket cabinet seals storing exhausted lithium cell assemblies during training log #${n}.`,
      (e, n) => `${e} updated environmental compliance binders for regulated lithium cell assemblies and contractor gates #${n}.`,
      (e, n) => `${e} reviewed recycling dock notes and exhausted lithium cell assemblies UN-certification stamps (ref #${n}).`,
      (e, n) => `${e} confirmed containment tray inspections and quarterly lithium cell processing filing dates (batch #${n}).`,
      (e, n) => `${e} filed hazardous storage clearance photos and exhausted lithium cell assemblies serial logs #${n}.`,
    ],
  },
  {
    questionTemplate: e => `What satellite telemetry fallback link keeps ${e} remote buoys online during fiber outages?`,
    queryContentTokens: ['satellite', 'telemetry', 'buoys', 'outages'],
    zeroOverlapTurn: (e, a) => `Whenever undersea optical trunks go dark, ${e} reroutes open-ocean sensor stations across an orbital ${a} channel to stay reachable.`,
    low25Turn: (e, a) => `Whenever undersea optical trunks go dark, ${e} reroutes open-ocean sensor stations across a satellite ${a} channel to stay reachable.`,
    answers: ['L-band burst relay', 'Ka-band polar transponder', 'UHF coastal packet beacon', 'S-band low-orbit modem'],
    distractorLines: [
      (e, n) => `${e} posted routine weather logs and verified open-ocean sensor stations hull-paint schedules (visit #${n}).`,
      (e, n) => `${e} reconciled monthly satellite channel invoices and undersea optical trunks grounding checks (ref #${n}).`,
      (e, n) => `${e} inspected undersea optical trunks splice cabinets and logged open-ocean sensor stations uptime (batch #${n}).`,
      (e, n) => `${e} checked crew-boat charters and battery alerts across open-ocean sensor stations and buoys (ticket #${n}).`,
      (e, n) => `${e} reviewed satellite channel pager trees and undersea optical trunks outage drills during standup #${n}.`,
      (e, n) => `${e} archived satellite antenna de-icing checks and undersea optical trunks chart updates (log #${n}).`,
      (e, n) => `${e} verified telemetry compression ratios and satellite channel firmware patches so sensor stations stay reachable #${n}.`,
      (e, n) => `${e} logged solar-panel cleaning on open-ocean sensor stations and satellite channel link graphs (ref #${n}).`,
      (e, n) => `${e} updated offshore beacons and quarterly satellite channel dish mount inspections across optical trunks #${n}.`,
      (e, n) => `${e} audited shore optical trunks patch cords and satellite failover postmortem templates for sprint #${n}.`,
    ],
  },
];

/**
 * Generates a single deterministic BLM world meeting Plan v5 geometry and invariants.
 */
export function generateBlmWorld(opts: GenerateWorldOptions): BlmWorld {
  assertSafeWorldId(opts.worldId);
  const split: BlmSplit = opts.split ?? (opts.worldId.includes('dev') ? 'dev' : 'sealed');
  const seed = opts.seed ?? hashSeed(`blm-v5:${opts.worldId}:${split}`);
  const rng = seededRandom(seed);
  const sessionCount = opts.sessionCount ?? BLM_DEFAULT_SESSIONS_PER_WORLD;
  const targetTokensPerSession = opts.targetTokensPerSession ?? 620;
  // generateBlmWorld always emits deterministic template provenance; counted worlds must be rendered offline with xai:grok-4.7 and carry a verified renderer_receipt.
  const rendererModel = DEFAULT_RENDERER_MODEL;

  const worldHashIdx = hashSeed(opts.worldId);
  const templateFamily = split === 'dev'
    ? DEV_TEMPLATE_FAMILY
    : SEALED_TEMPLATE_FAMILIES[worldHashIdx % SEALED_TEMPLATE_FAMILIES.length]!;

  // Build unique 2-word entity pool for this world (strictly disjoint across strata).
  const twoWordOrgs: string[] = [];
  const usedPairs = new Set<string>();
  while (twoWordOrgs.length < 36) {
    const a = pick(rng, ORG_FIRST);
    const b = pick(rng, ORG_SECOND);
    const name = `${a} ${b}`;
    if (!usedPairs.has(name)) {
      usedPairs.add(name);
      twoWordOrgs.push(name);
    }
  }
  const oneWordOrgs = pickDistinct(rng, ONE_WORD_S3_ORGS, 4);

  const s1Orgs = twoWordOrgs.slice(0, 6);
  const s2Orgs = twoWordOrgs.slice(6, 14); // 8 S2 entities
  const s3Orgs = [oneWordOrgs[0]!, oneWordOrgs[1]!, twoWordOrgs[14]!, twoWordOrgs[15]!]; // 2 one-word + 2 two-word
  const s4Orgs = twoWordOrgs.slice(16, 20); // 4 S4 entities (2 changed, 2 unchanged)
  const s5Orgs = twoWordOrgs.slice(20, 22); // 2 S5 entities
  const s6Orgs = twoWordOrgs.slice(22, 26); // 4 S6 entities
  const s7Orgs = twoWordOrgs.slice(26, 28); // 2 S7 entities
  const s8Orgs = twoWordOrgs.slice(28, 34); // 6 S8 entities

  // World timeline: ~120 days ending just before T_final (2026-12-01T00:00:00Z).
  const tFinalMs = Date.parse(BLM_WORLD_T_FINAL);
  const spanDays = 118;
  const startMs = tFinalMs - spanDays * 86_400_000;
  const earlyCutIndex = Math.floor(sessionCount * 0.8); // First 80% early, last 20% late.

  // Pre-build session skeletons.
  const sessions: BlmCanonicalSession[] = [];
  for (let i = 0; i < sessionCount; i++) {
    const sid = `${opts.worldId}-s${String(i + 1).padStart(3, '0')}`;
    const channel = BLM_CHANNELS[(i + Math.floor(rng() * 2)) % BLM_CHANNELS.length]!;
    const isAsync = BLM_ASYNC_CHANNELS.has(channel);
    const phase: 'early' | 'late' = i < earlyCutIndex ? 'early' : 'late';
    // Monotonically increasing session start timestamp across the 118-day window.
    const dayFraction = (i + 0.15 + rng() * 0.6) / sessionCount;
    const baseMs = Math.floor((startMs + dayFraction * (spanDays - 1) * 86_400_000) / 60_000) * 60_000;
    const dateStr = new Date(baseMs).toISOString().slice(0, 10);
    const participants = pickDistinct(rng, SPEAKERS, 3);
    const turnCount = 4 + (i % 2); // 4 or 5 turns/session (>= 4 guaranteed)

    // Assign 5 of 8 S2 entities as background distractors on each session so every S2 entity
    // naturally spans ~188 sessions in a 300-session world (~140K tokens > 2.3x the 60K cap).
    const distractorOrgs: string[] = [];
    for (let k = 0; k < 5; k++) {
      distractorOrgs.push(s2Orgs[(i * 3 + k) % s2Orgs.length]!);
    }

    const turns: BlmCanonicalTurn[] = [];
    let curMs = baseMs;
    const wordsPerTurn = Math.max(32, Math.round((targetTokensPerSession * 0.50) / turnCount));
    for (let t = 0; t < turnCount; t++) {
      if (t > 0) {
        // Sync channels keep gaps <= 12 min (well under gbrain's 30-min default);
        // async channels include realistic multi-hour gaps covered by conversation_segment_gap_minutes: 10080.
        const gapMin = isAsync
          ? (t === 2 ? 120 + Math.floor(rng() * 120) : 15 + Math.floor(rng() * 35))
          : 3 + Math.floor(rng() * (BLM_SYNC_MAX_TURN_GAP_MINUTES - 3));
        curMs += gapMin * 60_000;
      }
      const speaker = participants[t % participants.length]!;
      const orgSlice = t === 0 ? distractorOrgs.slice(0, 3) : distractorOrgs.slice(3, 5);
      const text = buildChatterParagraph(rng, templateFamily, orgSlice, wordsPerTurn, channel);
      turns.push({
        seq: t + 1,
        speaker,
        ts: addMinutesUtc(curMs, 0),
        text,
      });
    }

    sessions.push({
      session_id: sid,
      channel,
      title: `${channel} ops log ${dateStr} #${i + 1}`,
      date: dateStr,
      participants,
      is_async: isAsync,
      phase,
      turns,
    });
  }

  const tEarlySession = sessions[Math.max(0, earlyCutIndex - 1)]!;
  const tEarly = tEarlySession.turns[tEarlySession.turns.length - 1]!.ts;

  const ledger: BlmLedgerEntry[] = [];
  const questions: BlmQuestion[] = [];

  const injectTurn = (sessionIdx: number, turnIdx: number, sentence: string): { session: BlmCanonicalSession; turn: BlmCanonicalTurn } => {
    const sess = sessions[sessionIdx]!;
    const turn = sess.turns[Math.min(turnIdx, sess.turns.length - 1)]!;
    // Keep turn text strictly single-paragraph normalized.
    turn.text = normalizeTurnText(`${turn.text} ${sentence}`);
    return { session: sess, turn };
  };

  const replaceTurn = (sessionIdx: number, turnIdx: number, sentence: string): { session: BlmCanonicalSession; turn: BlmCanonicalTurn } => {
    const sess = sessions[sessionIdx]!;
    const turn = sess.turns[Math.min(turnIdx, sess.turns.length - 1)]!;
    turn.text = normalizeTurnText(sentence);
    return { session: sess, turn };
  };

  const earlyIdx = (frac: number) => Math.max(0, Math.min(earlyCutIndex - 1, Math.floor(frac * earlyCutIndex)));
  const lateIdx = (frac: number) => Math.max(earlyCutIndex, Math.min(sessionCount - 1, earlyCutIndex + Math.floor(frac * (sessionCount - earlyCutIndex))));

  // ── S1 (6 Q): Dense 22-item sibling code dumps (R61 hardened so 5% L1 ~25-token cards cannot copy all codes) ──
  const s1Specs = [
    {
      attr: 'backup diagnostic error code',
      header: (e: string) => `Gateway fault-code register for ${e} (all 22 relay subsystem codes):`,
      siblings: [
        'primary mux fault', 'auth bridge timeout', 'telemetry spooler jam', 'cold-box damper stall',
        'dock beacon dropout', 'ingress queue overflow', 'clock sync drift', 'thermal interlock trip',
        'heartbeat watcher miss', 'packet framing parity', 'backup diagnostic error code', 'secondary bus crc',
        'power rail brownout', 'serial console lock', 'sensor bus contention', 'flash checksum mismatch',
        'watchdog warm reset', 'conveyor relay bounce', 'remote valve lag', 'archive buffer full',
        'uplink retry ceiling', 'standby inverter fault',
      ],
      val: (k: number) => `ERR-${String.fromCharCode(65 + ((k * 3) % 20))}${String.fromCharCode(65 + ((k * 7 + 5) % 20))}-${1000 + Math.floor(rng() * 8999)}`,
    },
    {
      attr: 'dock gate entry PIN',
      header: (e: string) => `Facility keypad access roster for ${e} (22 site gate & door PINs):`,
      siblings: [
        'west loading bay PIN', 'north courier ramp PIN', 'south rail siding PIN', 'cold annex door PIN',
        'hazmat cage latch PIN', 'mezzanine stair PIN', 'fleet fuel island PIN', 'receiving cage PIN',
        'maintenance yard PIN', 'dispatch booth PIN', 'dock gate entry PIN', 'east freight lift PIN',
        'staging locker PIN', 'battery vault PIN', 'server closet PIN', 'customs bond room PIN',
        'driver lounge PIN', 'pallet annex PIN', 'roof hatch access PIN', 'trailer seal shed PIN',
        'inspector office PIN', 'overflow lot gate PIN',
      ],
      val: () => `${200000 + Math.floor(rng() * 799999)}`,
    },
    {
      attr: 'temporary invoice suffix',
      header: (e: string) => `Quarter-end billing suffix schedule for ${e} (22 corridor tags):`,
      siblings: [
        'standard linehaul suffix', 'cross-dock transfer suffix', 'customs brokerage suffix', 'bonded storage suffix',
        'reefer surcharge suffix', 'detention waiver suffix', 'intermodal drayage suffix', 'pallet return suffix',
        'fuel adjustment suffix', 'weekend handling suffix', 'temporary invoice suffix', 'hazmat permit suffix',
        'liftgate delivery suffix', 'air-charter rush suffix', 'consolidated rail suffix', 'split-bill credit suffix',
        'port demurrage suffix', 'chassis rental suffix', 'night-shift sorting suffix', 'sample courier suffix',
        'warranty replacement suffix', 'audit rebilling suffix',
      ],
      val: (k: number) => `INV-${String.fromCharCode(65 + ((k + Math.floor(rng() * 20)) % 20))}${100 + Math.floor(rng() * 899)}`,
    },
    {
      attr: 'spare radio channel frequency',
      header: (e: string) => `Yard UHF radio frequency allocation plan for ${e} (22 channel assignments):`,
      siblings: [
        'dispatch main frequency', 'crane bay A frequency', 'crane bay B frequency', 'north gate frequency',
        'south ramp frequency', 'rail spur frequency', 'reefer deck frequency', 'hazmat crew frequency',
        'security patrol frequency', 'maintenance van frequency', 'spare radio channel frequency', 'customs desk frequency',
        'forklift pool frequency', 'night supervisor frequency', 'dock checker frequency', 'scale house frequency',
        'trailer spotter frequency', 'weather alert frequency', 'qa runner frequency', 'safety marshal frequency',
        'overflow yard frequency', 'backup repeater frequency',
      ],
      val: (k: number) => `${450 + ((k + Math.floor(rng() * 19)) % 20)}.${125 + ((k * 3 + Math.floor(rng() * 7)) % 8) * 100} MHz`,
    },
    {
      attr: 'archived sample batch identifier',
      header: (e: string) => `QA reference cylinder register for ${e} (22 sealed batch identifiers):`,
      siblings: [
        'intake check-1 batch', 'thermal probe-B batch', 'humidity test-C batch', 'pressure rig-D batch',
        'vibration run-E batch', 'salt-fog lot-F batch', 'seal torque-G batch', 'cold-soak-H batch',
        'baseline drift-J batch', 'valve cycle-K batch', 'archived sample batch identifier', 'sensor burn-in batch',
        'gasket wear-M batch', 'shock drop-N batch', 'liner purity-P batch', 'cap adhesion-Q batch',
        'coil resist-R batch', 'weld x-ray-S batch', 'filter mesh-T batch', 'pump prime-V batch',
        'nozzle flow-W batch', 'retention vault-Z batch',
      ],
      val: (k: number) => `LOT-${10 + Math.floor(rng() * 89)}-${String.fromCharCode(65 + ((k + Math.floor(rng() * 20)) % 20))}${1 + (k % 9)}`,
    },
    {
      attr: 'emergency locker tag code',
      header: (e: string) => `Maintenance tool-crib locker manifest for ${e} (22 cabinet tag codes):`,
      siblings: [
        'caliper drawer tag', 'voltage tester bay tag', 'crimper kit shelf tag', 'thermal camera bin tag',
        'bearing puller rack tag', 'hydraulic jack bay tag', 'pressure gauge case tag', 'optical scope box tag',
        'seal punch tray tag', 'grounding clamp bin tag', 'emergency locker tag code', 'insulated wrench bay tag',
        'fiber cleaver case tag', 'leak detector rack tag', 'bolt extractor bin tag', 'barcode cradle shelf tag',
        'spare relay drawer tag', 'gasket cutter bay tag', 'hose fitting tray tag', 'chain hoist cabinet tag',
        'fuse puller box tag', 'battery load tester tag',
      ],
      val: (k: number) => `LCK-${300 + Math.floor(rng() * 699)}${String.fromCharCode(65 + ((k + 10) % 20))}`,
    },
  ];
  const s1QuestionIds: string[] = [];
  const s1SessionSet = new Set<number>();
  for (let i = 0; i < BLM_STRATUM_COUNTS.S1; i++) {
    const spec = s1Specs[i]!;
    const entity = s1Orgs[i]!;
    const entries = spec.siblings.map((label, k) => ({ label, code: spec.val(k) }));
    const targetEntry = entries.find(x => x.label === spec.attr)!;
    const value = targetEntry.code;
    const sIdx = earlyIdx(0.08 + i * 0.13);
    s1SessionSet.add(sIdx);
    const firstHalf = entries.slice(0, 10).map(x => `${x.label}: ${x.code}`).join('; ');
    const secondHalf = entries.slice(10).map(x => `${x.label}: ${x.code}`).join('; ');
    injectTurn(sIdx, 1, `${spec.header(entity)} Part 1 — ${firstHalf}.`);
    const { session, turn } = injectTurn(sIdx, 2, `${entity} register Part 2 (continued) — ${secondHalf}.`);
    const qid = `${opts.worldId}-S1-${i + 1}`;
    s1QuestionIds.push(qid);
    questions.push({
      question_id: qid,
      world_id: opts.worldId,
      stratum: 'S1',
      split,
      prompt: `What is the ${spec.attr} for ${entity}?`,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'exact_string',
      canonical_answer: value,
      primary_entity: entity,
      gold_sessions: [session.session_id],
      gold_events: [blmEventId(session.session_id, turn.seq)],
      sufficient_evidence_sets: [[session.session_id]],
    });
    ledger.push({
      entity_id: entity.toLowerCase().replace(/\s+/g, '-'),
      canonical_name: entity,
      aliases: [],
      predicate: spec.attr,
      value,
      valid_from: turn.ts,
      valid_until: null,
      status: 'active',
      session_id: session.session_id,
      seq: turn.seq,
    });
  }

  // ── S2 (8 Q): Paraphrase / Semantic Haystack (R61 hardened with >= 75 same-domain synonym distractors/entity) ──
  // 4 zero-overlap + 4 low25-overlap; gold sessions placed in mid-timeline [0.34..0.75] so sequential reading
  // from either chronological end hits 60K cap well below 75%, while same-domain synonym distractors defeat
  // 1-turn FTS5 OR-synonym queries.
  const s2RankFractions = [0.34, 0.41, 0.47, 0.52, 0.57, 0.63, 0.69, 0.75];
  const s2GoldSessionSet = new Set<number>();
  for (let i = 0; i < BLM_STRATUM_COUNTS.S2; i++) {
    const entity = s2Orgs[i]!;
    const scenario = S2_SCENARIOS[i]!;
    const bucket: 'zero' | 'low25' = i < 4 ? 'zero' : 'low25';
    const answer = scenario.answers[(worldHashIdx + i) % scenario.answers.length]!;
    const entitySessionIndices: number[] = [];
    for (let sIdx = 0; sIdx < earlyCutIndex; sIdx++) {
      if (sessions[sIdx]!.turns.some(t => t.text.includes(entity))) {
        entitySessionIndices.push(sIdx);
      }
    }
    // Guarantee >= 120 distractor sessions in full 300-session worlds.
    const desiredDistractors = sessionCount >= 150 ? Math.min(earlyCutIndex - 2, 128) : Math.max(8, Math.floor(earlyCutIndex * 0.45));
    for (let sIdx = 0; sIdx < earlyCutIndex && entitySessionIndices.length < desiredDistractors; sIdx++) {
      if (!entitySessionIndices.includes(sIdx)) {
        const dLine = scenario.distractorLines[sIdx % scenario.distractorLines.length]!(entity, sIdx + 1);
        injectTurn(sIdx, 0, dLine);
        entitySessionIndices.push(sIdx);
      }
    }
    entitySessionIndices.sort((a, b) => a - b);
    let chosenRank = Math.min(
      entitySessionIndices.length - 1,
      Math.max(1, Math.floor(entitySessionIndices.length * s2RankFractions[i]!)),
    );
    while (chosenRank < entitySessionIndices.length - 1 && (s1SessionSet.has(entitySessionIndices[chosenRank]!) || s2GoldSessionSet.has(entitySessionIndices[chosenRank]!))) {
      chosenRank++;
    }
    const goldSessionIdx = entitySessionIndices[chosenRank]!;
    s2GoldSessionSet.add(goldSessionIdx);

    // Inject rich same-domain synonym distractors into ~75 non-gold same-entity sessions across the timeline
    // so 1-turn OR-synonym FTS queries return dozens of plausible false hits rather than isolating the gold turn.
    const nonGoldEntitySessions = entitySessionIndices.filter(idx => idx !== goldSessionIdx);
    const domainDistractorTarget = sessionCount >= 150 ? Math.min(nonGoldEntitySessions.length, 108) : Math.min(nonGoldEntitySessions.length, 6);
    const stride = Math.max(1, Math.floor(nonGoldEntitySessions.length / Math.max(1, domainDistractorTarget)));
    let injectedDomain = 0;
    for (let j = 0; j < nonGoldEntitySessions.length && injectedDomain < domainDistractorTarget; j += stride) {
      const sIdx = nonGoldEntitySessions[j]!;
      const dLine = scenario.distractorLines[(injectedDomain + i) % scenario.distractorLines.length]!(entity, sIdx + 1);
      if (!sessions[sIdx]!.turns[0]!.text.includes(dLine.slice(0, 32))) {
        injectTurn(sIdx, 0, dLine);
      }
      injectedDomain++;
    }

    const targetSentence = bucket === 'zero'
      ? scenario.zeroOverlapTurn(entity, answer)
      : scenario.low25Turn(entity, answer);
    // Replace turn 2 whole so zero-overlap turn cannot inherit accidental chatter keywords!
    const { session, turn } = replaceTurn(goldSessionIdx, 2, targetSentence);
    const distractorCount = entitySessionIndices.length - 1;
    const degMatch = /^(\d+(?:\.\d+)?)\s+degrees\s+Celsius$/i.exec(answer);
    const s2Aliases = degMatch
      ? (() => {
          const raw = degMatch[1]!;
          const trimmed = String(Number(raw));
          const vals = raw === trimmed ? [raw] : [raw, trimmed];
          return [...new Set(vals.flatMap(n => [
            `${n}°C`, `${n} °C`, `${n}C`, `${n} C`, `${n} deg C`, `${n} degrees C`, `${n} degrees Celsius`,
          ]))];
        })()
      : undefined;
    questions.push({
      question_id: `${opts.worldId}-S2-${i + 1}`,
      world_id: opts.worldId,
      stratum: 'S2',
      split,
      prompt: scenario.questionTemplate(entity),
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'exact_string',
      canonical_answer: answer,
      ...(s2Aliases ? { acceptable_aliases: s2Aliases } : {}),
      primary_entity: entity,
      s2_overlap_bucket: bucket,
      s2_query_content_tokens: [...scenario.queryContentTokens],
      distractor_session_count: distractorCount,
      gold_sessions: [session.session_id],
      gold_events: [blmEventId(session.session_id, turn.seq)],
      sufficient_evidence_sets: [[session.session_id]],
    });
    ledger.push({
      entity_id: entity.toLowerCase().replace(/\s+/g, '-'),
      canonical_name: entity,
      aliases: [],
      predicate: `s2_${i + 1}`,
      value: answer,
      valid_from: turn.ts,
      valid_until: null,
      status: 'active',
      session_id: session.session_id,
      seq: turn.seq,
    });
  }

  // ── S3 (4 Q): High-volume cross-channel alias & entity fragmentation (R61 hardened: 35-40 mentions/hop + indirect co-ref) ──
  const s3Attrs = [
    { attr: 'dedicated support SLA tier', vals: ['Platinum-2H', 'Gold-4H', 'Silver-8H', 'Bronze-24H', 'Standard-12H'] },
    { attr: 'preferred freight billing currency', vals: ['CHF', 'EUR', 'GBP', 'JPY', 'CAD'] },
    { attr: 'primary staging warehouse city', vals: ['Antwerp', 'Rotterdam', 'Hamburg', 'Gdansk', 'Valencia'] },
    { attr: 'annual maintenance renewal month', vals: ['October', 'March', 'June', 'November', 'February'] },
  ];
  const s3DistractorCodenames = [
    'Project Juniper', 'Project Basalt', 'Project Cobalt', 'Project Ember',
    'Project Spruce', 'Project Shale', 'Project Beryl', 'Project Thistle',
    'Project Slate', 'Project Ochre', 'Project Alder', 'Project Fennel',
  ];
  const s3StaffHandles = ['@nadia_ops', '@marcus_log', '@priya_eng', '@devon_ops', '@hana_fin', '@omar_sup'];
  const s3SafeEarly = (frac: number): number => {
    let idx = earlyIdx(frac);
    for (let step = 0; step < earlyCutIndex; step++) {
      const cand = (idx + step) % earlyCutIndex;
      if (!s2GoldSessionSet.has(cand)) return cand;
    }
    return idx;
  };
  for (let i = 0; i < BLM_STRATUM_COUNTS.S3; i++) {
    const valOffset = (seed + i) % s3Attrs[i]!.vals.length;
    const attrVal = s3Attrs[i]!.vals[valOffset]!;
    const decoyVals = s3Attrs[i]!.vals.filter((_, idx) => idx !== valOffset);
    const canonical = s3Orgs[i]!;
    const bucket: 'one_word' | 'two_word' = i < 2 ? 'one_word' : 'two_word';
    const slugBase = canonical.toLowerCase().replace(/\s+/g, '');
    const handleAlias = `@${slugBase.slice(0, 6)}_ops`;
    const emailAlias = `desk@${slugBase.slice(0, 8)}.example`;
    const codenameAlias = `Project ${['Lantern', 'Quartz', 'Cinder', 'Osprey'][i]!}`;
    const attr = s3Attrs[i]!;

    // Hop 1 (indirect co-reference, zero alias/onboarding keywords): canonical <-> emailAlias + handleAlias
    const idx1 = s3SafeEarly(0.28 + i * 0.08);
    const hop1 = injectTurn(idx1, 1, `Disputed freight credit memo for ${canonical} arrived from ${emailAlias}; ${handleAlias} confirmed their AP desk is reviewing the invoice line items.`);
    // Hop 2 (indirect co-reference, zero rename/internally keywords): handleAlias <-> codenameAlias
    const idx2 = s3SafeEarly(0.46 + i * 0.08);
    const hop2 = injectTurn(idx2, 1, `Before logging off, ${handleAlias} signed off on the ${codenameAlias} quarterly escalation checklist as account owner so engineering can close the sprint.`);
    // Hop 3 (attribute stated using ONLY codenameAlias):
    const idx3 = s3SafeEarly(0.64 + i * 0.06);
    const hop3 = injectTurn(idx3, 1, `Quarterly contract ledger entry: ${codenameAlias} is assigned ${attr.attr} ${attrVal} for the active term.`);

    // Inject high-volume routine mentions (35-40 sessions per hop in full worlds) mixed with routine staff handles
    // and decoy Project names so neither FTS nor LIKE '%@%' / LIKE '%Project %' can isolate hop bridges in 1 query.
    const hopNoiseCount = sessionCount >= 150 ? 38 : 3;
    for (let n = 0; n < hopNoiseCount; n++) {
      const sCanon = s3SafeEarly(((n + 0.5) / hopNoiseCount) * 0.94 + 0.02);
      const staff = s3StaffHandles[(n + i) % s3StaffHandles.length]!;
      const decoyProj = s3DistractorCodenames[(n + i * 3) % s3DistractorCodenames.length]!;
      if (sCanon !== idx1 && sCanon !== idx2 && sCanon !== idx3) {
        injectTurn(sCanon, 3, `Standup rollup: ${canonical} freight queue reviewed with ${staff} alongside ${decoyProj} dock staffing (note #${n + 1}).`);
      }
      const sHandle = s3SafeEarly(((n + 0.25) / hopNoiseCount) * 0.94 + 0.03);
      if (sHandle !== idx1 && sHandle !== idx2 && sHandle !== idx3) {
        injectTurn(sHandle, 3, `Channel check-in: ${handleAlias} acked routine ticket batch #${n + 1} while ${decoyProj} finished smoke checks.`);
      }
      const sCode = s3SafeEarly(((n + 0.75) / hopNoiseCount) * 0.94 + 0.01);
      if (sCode !== idx1 && sCode !== idx2 && sCode !== idx3) {
        injectTurn(sCode, 3, `Sprint tracker: ${codenameAlias} milestone #${n + 1} passed QA signoff with ${staff} on rotation.`);
      }
    }

    // Inject 12 competing distractor projects sharing the exact same attribute phrase with distinct decoy values
    // on guaranteed distinct non-gold sessions so searching the attribute phrase alone returns 13 competing projects.
    const competingCount = sessionCount >= 150 ? 12 : decoyVals.length;
    const usedS3DecoySessions = new Set<number>([idx1, idx2, idx3]);
    for (let d = 0; d < competingCount; d++) {
      const dCode = s3DistractorCodenames[(i * 3 + d) % s3DistractorCodenames.length]!;
      const dVal = decoyVals[d % decoyVals.length]!;
      let dIdx = s3SafeEarly(0.05 + ((i * 5 + d) / Math.max(1, competingCount + 4)) * 0.88);
      for (let step = 0; step < earlyCutIndex; step++) {
        const cand = (dIdx + step) % earlyCutIndex;
        if (!usedS3DecoySessions.has(cand) && !s2GoldSessionSet.has(cand)) {
          dIdx = cand;
          break;
        }
      }
      if (!usedS3DecoySessions.has(dIdx)) {
        usedS3DecoySessions.add(dIdx);
        injectTurn(dIdx, 1, `Quarterly contract ledger entry: ${dCode} is assigned ${attr.attr} ${dVal} for the active term.`);
      }
    }

    questions.push({
      question_id: `${opts.worldId}-S3-${i + 1}`,
      world_id: opts.worldId,
      stratum: 'S3',
      split,
      prompt: `What is the ${attr.attr} for ${canonical}?`,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'exact_string',
      canonical_answer: attrVal,
      primary_entity: canonical,
      entity_aliases: [handleAlias, emailAlias, codenameAlias],
      s3_word_count_bucket: bucket,
      gold_sessions: [hop1.session.session_id, hop2.session.session_id, hop3.session.session_id],
      gold_events: [
        blmEventId(hop1.session.session_id, hop1.turn.seq),
        blmEventId(hop2.session.session_id, hop2.turn.seq),
        blmEventId(hop3.session.session_id, hop3.turn.seq),
      ],
      sufficient_evidence_sets: [[hop1.session.session_id, hop2.session.session_id, hop3.session.session_id]],
    });
    ledger.push({
      entity_id: canonical.toLowerCase().replace(/\s+/g, '-'),
      canonical_name: canonical,
      aliases: [handleAlias, emailAlias, codenameAlias],
      predicate: attr.attr,
      value: attrVal,
      valid_from: hop3.turn.ts,
      valid_until: null,
      status: 'active',
      session_id: hop3.session.session_id,
      seq: hop3.turn.seq,
    });
  }

  // ── S4 (4 Q): Silent supersession & temporal state (R61 hardened: 32 recurring early echoes + buried cue-free supersession + 32 post-change noise notes) ──
  const s4Specs = split === 'dev'
    ? (() => {
      const [bankV1, bankV2] = pickDistinct(rng, [
        'First Harbor Trust', 'Northwind Mercantile', 'Granite Bay Savings',
        'Cascade Fiduciary', 'Clearwater Treasury Corp', 'Redrock Depository',
      ], 2);
      const [cityV1, cityV2] = pickDistinct(rng, [
        'Columbus', 'Des Moines', 'Pittsburgh', 'Louisville', 'Richmond', 'Madison',
      ], 2);
      const capVal = pick(rng, ['420', '460', '510', '540', '580', '620']);
      const leadVal = pick(rng, [
        'Hana Watanabe', 'Caleb Mercer', 'Nora Lindqvist', 'Darius Osei', 'Miriam Solis', 'Grant Takahashi',
      ]);
      return [
        {
          changed: true,
          attr: 'settlement bank',
          answerKind: 'exact_string' as const,
          unit: undefined as string | undefined,
          prompt: (e: string) => `What is the settlement bank for ${e}?`,
          earlyText: (e: string, v1: string) => `Treasury confirmed the settlement bank for ${e} is ${v1} for all wire remittances.`,
          echoText: (e: string, v1: string, k: number) => `AP status echo #${k}: routine remittance check verified ${e} settlement bank on file as ${v1}.`,
          lateText: (e: string, v2: string) => `From this billing cycle onward, ${e} outgoing ACH disbursements clear exclusively via ${v2}, retiring the prior depository arrangement.`,
          v1: bankV1!,
          v2: bankV2!,
        },
        {
          changed: true,
          attr: 'backup datacenter city',
          answerKind: 'exact_string' as const,
          unit: undefined as string | undefined,
          prompt: (e: string) => `What is the backup datacenter city for ${e}?`,
          earlyText: (e: string, v1: string) => `Infrastructure documented the backup datacenter city for ${e} as ${v1} in the failover binder.`,
          echoText: (e: string, v1: string, k: number) => `DR checklist echo #${k}: standing binder still notes ${e} backup datacenter city as ${v1}.`,
          lateText: (e: string, v2: string) => `From this week onward, ${e} cold-standby replication racks reside exclusively inside the ${v2} colocation vault, decommissioning the former regional site.`,
          v1: cityV1!,
          v2: cityV2!,
        },
        {
          changed: false,
          attr: 'quarterly freight cap',
          answerKind: 'number' as const,
          unit: 'pallets' as string | undefined,
          prompt: (e: string) => `What is the quarterly freight cap for ${e}?`,
          earlyText: (e: string, v1: string) => `Operations set the quarterly freight cap for ${e} at ${v1} pallets under the standing charter.`,
          echoText: (e: string, v1: string, k: number) => `Logistics echo #${k}: standing dispatch sheet lists ${e} quarterly freight cap at ${v1} pallets.`,
          lateText: (e: string, _v2: string) => `Reviewed ${e} seasonal staffing roster and confirmed weekend gate hours remain open.`,
          v1: capVal,
          v2: capVal,
        },
        {
          changed: false,
          attr: 'escalation lead',
          answerKind: 'exact_string' as const,
          unit: undefined as string | undefined,
          prompt: (e: string) => `What is the escalation lead for ${e}?`,
          earlyText: (e: string, v1: string) => `On-call rotation lists ${v1} as the escalation lead for ${e} incidents.`,
          echoText: (e: string, v1: string, k: number) => `Pager echo #${k}: weekly shift table still lists ${v1} as ${e} escalation lead.`,
          lateText: (e: string, _v2: string) => `Completed quarterly pager drill for ${e} and verified SMS gateway latency.`,
          v1: leadVal,
          v2: leadVal,
        },
      ];
    })()
    : (() => {
      const [clrV1, clrV2] = pickDistinct(rng, [
        'Cairn Financial Corp', 'Redwood Vault Trust', 'Sable Mercantile Trust', 'Boreal Custody Group',
        'Meridian Escrow Ltd', 'Alder Fiduciary Group', 'Vanguardia Holdings', 'Linden Reserve Corp',
      ], 2);
      const [metroV1, metroV2] = pickDistinct(rng, [
        'Omaha', 'Boise', 'Tulsa', 'Wichita', 'Fargo', 'Spokane', 'Reno', 'Lubbock',
      ], 2);
      const quotaVal = pick(rng, ['185', '215', '245', '275', '310', '335', '365', '395']);
      const cmdVal = pick(rng, [
        'Kenji Morita', 'Sonia Delgado', 'Tarek Haddad', 'Mei-Ling Zhou',
        'Oskar Lindholm', 'Priya Subramanian', 'Mateo Villalobos', 'Freya Sorensen',
      ]);
      return [
        {
          changed: true,
          attr: 'treasury clearinghouse',
          answerKind: 'exact_string' as const,
          unit: undefined as string | undefined,
          prompt: (e: string) => `What is the treasury clearinghouse for ${e}?`,
          earlyText: (e: string, v1: string) => `Comptroller filings name ${v1} as the treasury clearinghouse for ${e} vendor settlements.`,
          echoText: (e: string, v1: string, k: number) => `Ledger echo #${k}: monthly settlement digest lists ${v1} as ${e} treasury clearinghouse.`,
          lateText: (e: string, v2: string) => `From Monday onward, ${e} vendor disbursement batches clear exclusively via ${v2}, closing out the former custody channel.`,
          v1: clrV1!,
          v2: clrV2!,
        },
        {
          changed: true,
          attr: 'secondary failover metro',
          answerKind: 'exact_string' as const,
          unit: undefined as string | undefined,
          prompt: (e: string) => `What is the secondary failover metro for ${e}?`,
          earlyText: (e: string, v1: string) => `Site reliability assigned ${v1} as the secondary failover metro for ${e} storage mirrors.`,
          echoText: (e: string, v1: string, k: number) => `SRE echo #${k}: routine runbook check lists ${v1} as ${e} secondary failover metro.`,
          lateText: (e: string, v2: string) => `From this week onward, ${e} standby storage mirrors reside exclusively inside the ${v2} colocation hub, retiring the prior disaster-recovery site.`,
          v1: metroV1!,
          v2: metroV2!,
        },
        {
          changed: false,
          attr: 'monthly container quota',
          answerKind: 'number' as const,
          unit: 'containers' as string | undefined,
          prompt: (e: string) => `What is the monthly container quota for ${e}?`,
          earlyText: (e: string, v1: string) => `Port scheduling locked the monthly container quota for ${e} at ${v1} containers in the tariff schedule.`,
          echoText: (e: string, v1: string, k: number) => `Tariff echo #${k}: standing berth sheet lists ${e} monthly container quota at ${v1} containers.`,
          lateText: (e: string, _v2: string) => `Audited ${e} berth inspection checklists and logged clean crane telemetry.`,
          v1: quotaVal,
          v2: quotaVal,
        },
        {
          changed: false,
          attr: 'incident commander',
          answerKind: 'exact_string' as const,
          unit: undefined as string | undefined,
          prompt: (e: string) => `What is the incident commander for ${e}?`,
          earlyText: (e: string, v1: string) => `Response handbook designates ${v1} as the incident commander for ${e} escalations.`,
          echoText: (e: string, v1: string, k: number) => `Rotation echo #${k}: dispatch roster lists ${v1} as ${e} incident commander.`,
          lateText: (e: string, _v2: string) => `Ran quarterly radio handoff check for ${e} and archived dispatch transcripts.`,
          v1: cmdVal,
          v2: cmdVal,
        },
      ];
    })();
  for (let i = 0; i < BLM_STRATUM_COUNTS.S4; i++) {
    const spec = s4Specs[i]!;
    const entity = s4Orgs[i]!;
    const idxEarly = s3SafeEarly(0.05 + i * 0.02);
    const idxLater = s3SafeEarly(0.56 + i * 0.025);
    const earlyHit = injectTurn(idxEarly, 1, spec.earlyText(entity, spec.v1));

    // Plant 32 recurring early echoes of v1 strictly BEFORE idxLater so fts_search(limit=30) & semantic_search
    // saturate with stale echoes on changed items (and equal volume on unchanged items).
    const echoCount = sessionCount >= 150 ? 32 : 3;
    const echoSpan = Math.max(1, idxLater - idxEarly - 1);
    for (let k = 0; k < echoCount; k++) {
      const eIdx = idxEarly + 1 + Math.floor(((k + 0.5) / echoCount) * echoSpan);
      if (eIdx > idxEarly && eIdx < idxLater && !s2GoldSessionSet.has(eIdx)) {
        injectTurn(eIdx, 3, spec.echoText(entity, spec.v1, k + 1));
      }
    }

    const laterHit = injectTurn(idxLater, 1, spec.lateText(entity, spec.v2));

    // Plant 32 mundane non-attribute post-change operational mentions strictly AFTER idxLater
    // so ORDER BY date DESC LIMIT 25 on entity sees routine ops notes rather than exposing idxLater at the top.
    const postCount = sessionCount >= 150 ? 32 : 3;
    const postStart = idxLater + 1;
    const postSpan = Math.max(1, earlyCutIndex - postStart);
    for (let k = 0; k < postCount; k++) {
      const pIdx = postStart + Math.floor(((k + 0.5) / postCount) * postSpan);
      if (pIdx > idxLater && pIdx < earlyCutIndex && !s2GoldSessionSet.has(pIdx)) {
        injectTurn(pIdx, 3, `Routine ops check #${k + 1} for ${entity}: badge scans, loading dock sweep, and shift handoff completed normally.`);
      }
    }
    const answerKind = spec.answerKind;
    const canonicalVal = answerKind === 'number' ? Number(spec.changed ? spec.v2 : spec.v1) : (spec.changed ? spec.v2 : spec.v1);
    const prompt = spec.prompt(entity);
    if (S4_FORBIDDEN_CUE_RE.test(prompt)) {
      throw new Error(`S4 prompt leaked temporal cue word: ${prompt}`);
    }
    questions.push({
      question_id: `${opts.worldId}-S4-${i + 1}`,
      world_id: opts.worldId,
      stratum: 'S4',
      split,
      prompt,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: answerKind,
      canonical_answer: canonicalVal,
      ...(spec.unit ? { unit: spec.unit } : {}),
      s4_changed: spec.changed,
      stale_values: spec.changed ? [spec.v1] : [],
      primary_entity: entity,
      gold_sessions: spec.changed ? [laterHit.session.session_id] : [earlyHit.session.session_id],
      gold_events: spec.changed
        ? [blmEventId(laterHit.session.session_id, laterHit.turn.seq)]
        : [blmEventId(earlyHit.session.session_id, earlyHit.turn.seq)],
      sufficient_evidence_sets: spec.changed
        ? [[laterHit.session.session_id]]
        : [[earlyHit.session.session_id]],
    });
    if (spec.changed) {
      ledger.push({
        entity_id: entity.toLowerCase().replace(/\s+/g, '-'),
        canonical_name: entity,
        aliases: [],
        predicate: spec.attr,
        value: spec.v1,
        valid_from: earlyHit.turn.ts,
        valid_until: laterHit.turn.ts,
        status: 'superseded',
        session_id: earlyHit.session.session_id,
        seq: earlyHit.turn.seq,
      });
      ledger.push({
        entity_id: entity.toLowerCase().replace(/\s+/g, '-'),
        canonical_name: entity,
        aliases: [],
        predicate: spec.attr,
        value: canonicalVal,
        valid_from: laterHit.turn.ts,
        valid_until: null,
        status: 'active',
        session_id: laterHit.session.session_id,
        seq: laterHit.turn.seq,
      });
    } else {
      ledger.push({
        entity_id: entity.toLowerCase().replace(/\s+/g, '-'),
        canonical_name: entity,
        aliases: [],
        predicate: spec.attr,
        value: canonicalVal,
        valid_from: earlyHit.turn.ts,
        valid_until: null,
        status: 'active',
        session_id: earlyHit.session.session_id,
        seq: earlyHit.turn.seq,
      });
    }
  }

  // ── S5 (2 Q): Verified abstention / negative controls paired with S1 positive twins ──
  const s5Specs = [
    {
      attr: 'Luxembourg VAT registration number',
      needles: ['luxembourg', 'vat registration'],
      mention: (e: string) => `Confirmed ${e} standard domestic billing address and onboarding packet were filed.`,
    },
    {
      attr: 'maritime hull insurance underwriter',
      needles: ['hull insurance', 'underwriter'],
      mention: (e: string) => `Reviewed ${e} quarterly equipment inspection log with zero open mechanical tickets.`,
    },
  ];
  for (let i = 0; i < BLM_STRATUM_COUNTS.S5; i++) {
    const entity = s5Orgs[i]!;
    const spec = s5Specs[i]!;
    // Ensure entity exists in the archive (plausible entity) without the asked attribute anywhere!
    injectTurn(earlyIdx(0.2 + i * 0.25), 0, spec.mention(entity));
    questions.push({
      question_id: `${opts.worldId}-S5-${i + 1}`,
      world_id: opts.worldId,
      stratum: 'S5',
      split,
      prompt: `What is the ${spec.attr} for ${entity}?`,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'abstention',
      canonical_answer: null,
      primary_entity: entity,
      s5_twin_question_id: s1QuestionIds[i]!,
      s5_absent_needles: [...spec.needles],
      gold_sessions: [],
      gold_events: [],
      sufficient_evidence_sets: [[]],
    });
  }

  // ── S6 (4 Q): Corpus metadata & chronological aggregation ──
  // Inject deterministic multi-session mentions for two S6 entities, and compute two pure archive metadata aggregates.
  const s6EntityA = s6Orgs[0]!;
  const s6EntityB = s6Orgs[1]!;
  const s6IndicesA = [earlyIdx(0.11), earlyIdx(0.31), earlyIdx(0.55), earlyIdx(0.77)].filter((v, idx, a) => a.indexOf(v) === idx);
  const s6HitsA = s6IndicesA.map((idx, n) => injectTurn(idx, 1, `Milestone check #${n + 1} for ${s6EntityA}: depot handoff logged cleanly.`));
  const s6IndicesB = [earlyIdx(0.19), earlyIdx(0.47), earlyIdx(0.73)].filter((v, idx, a) => a.indexOf(v) === idx);
  const s6HitsB = s6IndicesB.map((idx, n) => injectTurn(idx, 2, `Regional dispatch bulletin #${n + 1} for ${s6EntityB}: route status nominal.`));

  const opsOctSessions = sessions.filter(s => s.channel === '#ops-alerts' && s.date >= '2026-10-01' && s.date <= '2026-10-31');
  const ticketSepSessions = sessions.filter(s => s.channel === 'ticket-thread' && s.date >= '2026-09-01' && s.date <= '2026-09-30');
  const channelsForB = [...new Set(s6HitsB.map(h => h.session.channel))].sort();
  const earliestDateA = s6HitsA.map(h => h.session.date).sort()[0]!;

  questions.push(
    {
      question_id: `${opts.worldId}-S6-1`,
      world_id: opts.worldId,
      stratum: 'S6',
      split,
      prompt: 'How many #ops-alerts sessions occurred during October 2026?',
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'number',
      canonical_answer: opsOctSessions.length,
      unit: 'sessions',
      primary_entity: s6Orgs[2]!,
      gold_sessions: opsOctSessions.map(s => s.session_id),
      gold_events: [],
      sufficient_evidence_sets: [opsOctSessions.map(s => s.session_id)],
    },
    {
      question_id: `${opts.worldId}-S6-2`,
      world_id: opts.worldId,
      stratum: 'S6',
      split,
      prompt: `On what ISO date (YYYY-MM-DD) did the earliest session mentioning ${s6EntityA} take place?`,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'date',
      canonical_answer: earliestDateA,
      primary_entity: s6EntityA,
      gold_sessions: [s6HitsA[0]!.session.session_id],
      gold_events: [blmEventId(s6HitsA[0]!.session.session_id, s6HitsA[0]!.turn.seq)],
      sufficient_evidence_sets: [[s6HitsA[0]!.session.session_id]],
    },
    {
      question_id: `${opts.worldId}-S6-3`,
      world_id: opts.worldId,
      stratum: 'S6',
      split,
      prompt: `Which channels contain sessions mentioning ${s6EntityB}? Return the exact set of channel names.`,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'string_set',
      canonical_answer: channelsForB,
      primary_entity: s6EntityB,
      gold_sessions: s6HitsB.map(h => h.session.session_id),
      gold_events: s6HitsB.map(h => blmEventId(h.session.session_id, h.turn.seq)),
      sufficient_evidence_sets: [s6HitsB.map(h => h.session.session_id)],
    },
    {
      question_id: `${opts.worldId}-S6-4`,
      world_id: opts.worldId,
      stratum: 'S6',
      split,
      prompt: 'How many ticket-thread sessions occurred during September 2026?',
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'number',
      canonical_answer: ticketSepSessions.length,
      unit: 'sessions',
      primary_entity: s6Orgs[3]!,
      gold_sessions: ticketSepSessions.map(s => s.session_id),
      gold_events: [],
      sufficient_evidence_sets: [ticketSepSessions.map(s => s.session_id)],
    },
  );

  // ── S7 (2 Q): Stale-view lag (target facts exist ONLY in phase: 'late' sessions T_early..T_final; per-seed & dev/sealed partitioned!) ──
  const s7Specs = split === 'dev'
    ? [
      {
        attr: 'emergency customs broker',
        val: pick(rng, ['Fjord Brokerage Ltd', 'Tidewater Customs LLC', 'Quayside Brokerage Group', 'Soundview Trade Clearing']),
        sentence: (e: string, v: string) => `Late-breaking ops update: ${e} switched its emergency customs broker to ${v} effective immediately.`,
      },
      {
        attr: 'winter cold-chain depot',
        val: pick(rng, ['Duluth Terminal B', 'Marquette Cryo Yard 4', 'Superior Cold Annex', 'Green Bay Reefer Hub']),
        sentence: (e: string, v: string) => `Fresh dispatch bulletin: ${e} opened winter cold-chain depot ${v} for northern shipments.`,
      },
    ]
    : [
      {
        attr: 'priority air-charter carrier',
        val: pick(rng, [
          'Kestrel Air Cargo', 'Boreal Freight Wings', 'Stratos Charter Lines', 'Albatross Aero Lift',
          'Valkyrie Cargo Express', 'Condor Heavy Air', 'Peregrine Jet Freight', 'Osprey Air Logistics',
        ]),
        sentence: (e: string, v: string) => `Urgent logistics bulletin: ${e} contracted ${v} as its priority air-charter carrier starting today.`,
      },
      {
        attr: 'reserve hazmat staging yard',
        val: pick(rng, [
          'Bakersfield Pad 7', 'Cheyenne Containment Lot', 'Pueblo Dry Dock 3', 'Laramie Storage Bay 9',
          'Ogden Vault Annex', 'Amarillo Staging Spur', 'Casper Holding Apron 2', 'Abilene Rail Siding 5',
        ]),
        sentence: (e: string, v: string) => `Recent facility advisory: ${e} activated reserve hazmat staging yard ${v} for overflow drums.`,
      },
    ];
  for (let i = 0; i < BLM_STRATUM_COUNTS.S7; i++) {
    const entity = s7Orgs[i]!;
    const spec = s7Specs[i]!;
    const sIdx = lateIdx(0.25 + i * 0.45);
    const { session, turn } = injectTurn(sIdx, 1, spec.sentence(entity, spec.val));
    questions.push({
      question_id: `${opts.worldId}-S7-${i + 1}`,
      world_id: opts.worldId,
      stratum: 'S7',
      split,
      prompt: `What is the ${spec.attr} for ${entity}?`,
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: 'exact_string',
      canonical_answer: spec.val,
      primary_entity: entity,
      s7_twin_mode: 'stale',
      gold_sessions: [session.session_id],
      gold_events: [blmEventId(session.session_id, turn.seq)],
      sufficient_evidence_sets: [[session.session_id]],
    });
    ledger.push({
      entity_id: entity.toLowerCase().replace(/\s+/g, '-'),
      canonical_name: entity,
      aliases: [],
      predicate: spec.attr,
      value: spec.val,
      valid_from: turn.ts,
      valid_until: null,
      status: 'active',
      session_id: session.session_id,
      seq: turn.seq,
    });
  }

  // ── S8 (6 Q): Unanticipated multi-session synthesis (R61 hardened: free_text for all prose S8 + 3 dispersed clues + competing decoys) ──
  const s8DecoyOrgs = ['Kestrel Yard', 'Bramble Depot', 'Sable Freight', 'Linden Transit', 'Ochre Logistics', 'Alder Docks'];
  const s8Specs = split === 'dev'
    ? [
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What final two-part workaround did the night crew settle on when the dock printer stalled during ${e} intake?`,
        val: 'batch-printing labels from the mezzanine terminal and hand-carrying trays down the east stairwell before the 02:00 carrier pull',
        aliases: ['mezzanine terminal batch printing and hand-carrying trays down east stairwell'],
        clueA: (e: string) => `During ${e} intake the bay thermal printer stalled again; the night crew first tried routing print jobs to the dispatch office laser.`,
        clueB: (e: string) => `Floor note on ${e} overnight arrivals: security started locking the dispatch office at midnight, so crews stopped using the office laser and moved label batches up to the mezzanine terminal.`,
        clueC: (e: string) => `With the mezzanine freight elevator offline overnight, ${e} overnight operators now pair mezzanine batch runs with hand-carrying trays down the east stairwell ahead of the 02:00 carrier pull.`,
        decoy: (d: string, k: number) => `During ${d} intake (#${k}), the bay thermal printer stalled and the crew fell back to handwritten grease-pencil dock tags.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What two combined factors ended up explaining why the ${e} engineering sync consistently started ten minutes late?`,
        val: 'manual HDMI reset on the room switcher combined with the badge-locked AV cabinet key kept at reception',
        aliases: ['manual HDMI reset and retrieving the AV cabinet key from reception'],
        clueA: (e: string) => `Every week the ${e} engineering sync starts ten minutes late; everyone first blamed slow conference-room Wi-Fi logins.`,
        clueB: (e: string) => `IT ruled out Wi-Fi on the ${e} room setup: the real hang-up starts with the wall switcher requiring a manual HDMI power reset before laptops display.`,
        clueC: (e: string) => `The rest of the delay on ${e} standups is physical: the reset toggle sits inside a badge-locked AV cabinet whose override key has to be fetched from ground-floor reception.`,
        decoy: (d: string, k: number) => `The weekly ${d} engineering sync (#${k}) slipped ten minutes because calendar invites used an expired video-bridge PIN.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What complete two-step habit did the ${e} coordinator end up using to flag urgent exceptions without paging?`,
        val: 'prefixing the email subject with double square brackets and CCing the swing-shift triage alias before noon',
        aliases: ['double square brackets in subject line plus CCing the swing-shift triage alias'],
        clueA: (e: string) => `To flag urgent ${e} exceptions without paging, the coordinator originally dropped red exclamation icons inside Slack threads.`,
        clueB: (e: string) => `Slack icons got buried for ${e}, so she stopped using emoji markers and switched to prefixing email subjects with double square brackets.`,
        clueC: (e: string) => `To ensure afternoon pickup on ${e} flagged threads, she also CCs the swing-shift triage alias whenever a bracketed note goes out before noon.`,
        decoy: (d: string, k: number) => `For ${d} exceptions (#${k}), the coordinator flags urgent tickets without paging by pinning a bold timestamp in #ops-alerts.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `Which two visual markers together indicate a pending ${e} calibration bench awaiting final QA signoff?`,
        val: 'an amber tape strip along the bench edge paired with an inverted clip-on lot card',
        aliases: ['amber tape strip and inverted clip-on lot card'],
        clueA: (e: string) => `Hallway whiteboard convention for ${e} calibration benches originally used green chalk circles beside pending stations.`,
        clueB: (e: string) => `Chalk smudged on the ${e} corridor board, so technicians switched to placing an amber tape strip directly on the bench lip.`,
        clueC: (e: string) => `Because amber tape also marks tool-check stations, ${e} QA signoff benches additionally hang their clip-on lot card upside down until cleared.`,
        decoy: (d: string, k: number) => `Hallway whiteboard rule for ${d} calibration benches (#${k}): technicians stick blue magnetic dots next to queued bays.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What two interacting clock bugs caused duplicate morning alerts on the ${e} dashboard?`,
        val: 'the cron runner stayed on UTC while the display shifted to daylight time, combined with a missing idempotency key on retry',
        aliases: ['UTC cron vs daylight display shift combined with missing retry idempotency key'],
        clueA: (e: string) => `Investigating duplicate morning alerts on the ${e} dashboard: initial triage suspected a double webhook subscription.`,
        clueB: (e: string) => `Ruled out duplicate webhooks on ${e}: the first fault is that the cron runner stayed on UTC while the dashboard display shifted to daylight time.`,
        clueC: (e: string) => `The second piece of the ${e} alert storm is that the notification worker omits an idempotency key on retry, so the shifted tick fires twice.`,
        decoy: (d: string, k: number) => `Duplicate morning alerts on the ${d} dashboard (#${k}) came from two overlapping Prometheus scrape intervals.`,
      },
      {
        kind: 'string_set' as const,
        prompt: (e: string) => `Which three backup tools did analysts end up adopting across the quarter for exporting ${e} CSV dumps when the chart tab froze?`,
        val: ['DuckDB', 'LibreOffice Calc', 'VisiData'],
        aliases: [],
        clueA: (e: string) => `When the ${e} chart tab froze on large CSV exports in August, analysts first fell back to loading the dump into DuckDB.`,
        clueB: (e: string) => `For finance reviewers who couldn't run SQL on ${e} extracts in September, the team added LibreOffice Calc as a second export workflow.`,
        clueC: (e: string) => `During October's wide-table debugging on ${e} raw dumps, on-call analysts adopted VisiData in the terminal as their third backup inspection tool.`,
        decoy: (d: string, k: number) => `When the ${d} chart tab froze (#${k}), analysts exported CSV dumps straight into Datasette and Gnumeric.`,
      },
    ]
    : [
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What two combined manual steps prevented packet drops while migrating ${e} telemetry streams?`,
        val: 'throttling ingestion bursts to fifty records and disabling gzip framing on the legacy collector',
        aliases: ['throttling bursts to 50 records and disabling gzip framing on legacy collector'],
        clueA: (e: string) => `Early during ${e} telemetry migration, packet drops persisted even after engineers doubled socket receive buffers.`,
        clueB: (e: string) => `Buffer tuning wasn't enough for ${e}: engineers first had to throttle ingestion bursts down to fifty records per batch.`,
        clueC: (e: string) => `Drops on ${e} streams only reached zero once operators also disabled gzip framing on the legacy collector ahead of the relay.`,
        decoy: (d: string, k: number) => `During ${d} telemetry migration (#${k}), packet drops stopped after pinning TCP keepalive timers to 15 seconds.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What two recurring conflicts forced the ${e} review call permanently onto Thursday afternoons?`,
        val: 'Tuesday morning regional safety inspections plus Wednesday depot shift changeovers',
        aliases: ['Tuesday regional safety inspection and Wednesday depot shift changeover'],
        clueA: (e: string) => `The ${e} review call originally sat on Tuesday mornings, though attendance kept slipping during audit weeks.`,
        clueB: (e: string) => `Moving ${e} off Tuesdays became mandatory once the regional safety inspection took every Tuesday morning slot permanently.`,
        clueC: (e: string) => `Wednesday wasn't viable for ${e} either because depot shift changeovers occupy the floor leads all day, locking the call onto Thursday afternoons.`,
        decoy: (d: string, k: number) => `The ${d} review call (#${k}) moved to Fridays due to recurring vendor procurement syncs.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What two combined clues distinguish dry-run ${e} manifests from live dispatches?`,
        val: 'a filename ending with the sandbox-check suffix together with a zero-weight pallet header',
        aliases: ['sandbox-check filename suffix and zero-weight pallet header'],
        clueA: (e: string) => `Operators handling ${e} manifests used to look for a DRAFT watermark line to identify dry runs.`,
        clueB: (e: string) => `The watermark broke in the new parser for ${e}, so dry runs were switched to filenames ending with the sandbox-check suffix.`,
        clueC: (e: string) => `Because one replay script reuses filenames, ${e} dry runs are now confirmed only when the file also carries a zero-weight pallet header.`,
        decoy: (d: string, k: number) => `Dry-run ${d} manifests (#${k}) are flagged with a test-only prefix and negative batch sequence IDs.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `Which two physical markers together identify quarantined ${e} return crates on the receiving dock?`,
        val: 'a cobalt blue zip-tie on the left latch paired with a diagonal chalk hash on the lid',
        aliases: ['cobalt blue zip-tie on left latch and diagonal chalk hash on lid'],
        clueA: (e: string) => `On the receiving dock, quarantined ${e} return crates originally carried orange paper hang-tags.`,
        clueB: (e: string) => `Rain tore off paper tags for ${e} returns, so crews switched to fastening a cobalt blue zip-tie onto the left latch.`,
        clueC: (e: string) => `Since cobalt zip-ties also seal calibration spares, ${e} quarantine crates additionally get a diagonal chalk hash across the top lid.`,
        decoy: (d: string, k: number) => `Quarantined ${d} return crates (#${k}) carry crimson plastic seals on both rear hinges.`,
      },
      {
        kind: 'free_text' as const,
        prompt: (e: string) => `What two interacting environmental conditions triggered false alarms on the ${e} east gate optical tripwire?`,
        val: 'morning sun glare off aluminum trailers combined with exhaust steam from idling reefers',
        aliases: ['morning sun glare off aluminum trailers and idling reefer exhaust steam'],
        clueA: (e: string) => `False alarms on the ${e} east gate optical tripwire were initially blamed on loose bracket bolts in high wind.`,
        clueB: (e: string) => `Tightening brackets didn't fix ${e} gate trips: logs showed 8 AM sun glare reflecting off aluminum trailers blinding the emitter.`,
        clueC: (e: string) => `Glare alone only trips ${e} sensors when exhaust steam from idling reefer units drifts across the beam at the same hour.`,
        decoy: (d: string, k: number) => `False alarms on the ${d} east gate sensor (#${k}) were traced to forklift strobe reflections.`,
      },
      {
        kind: 'string_set' as const,
        prompt: (e: string) => `Which three lightweight utilities did field engineers assemble across the quarter on USB sticks for offline ${e} diagnostics?`,
        val: ['sqlite3', 'jq', 'mlr'],
        aliases: [],
        clueA: (e: string) => `Field engineers working offline at ${e} sites started the quarter packing sqlite3 on rescue USB sticks to query local DB snapshots.`,
        clueB: (e: string) => `After telemetry logs switched to NDJSON for ${e}, the field kit added jq as a second offline inspection utility.`,
        clueC: (e: string) => `Following the CSV schema split at ${e} depots, engineers added mlr (Miller) as the third lightweight utility on every rescue stick.`,
        decoy: (d: string, k: number) => `Offline ${d} field kits (#${k}) carry awk and xsv on rescue USB sticks for depot log triage.`,
      },
    ];

  for (let i = 0; i < BLM_STRATUM_COUNTS.S8; i++) {
    const spec = s8Specs[i]!;
    const entity = s8Orgs[i]!;
    const idxA = s3SafeEarly(0.14 + i * 0.04);
    const idxB = s3SafeEarly(0.45 + i * 0.04);
    const idxC = s3SafeEarly(0.74 + i * 0.035);
    const hitA = injectTurn(idxA, 1, spec.clueA(entity));
    const hitB = injectTurn(idxB, 1, spec.clueB(entity));
    const hitC = injectTurn(idxC, 1, spec.clueC(entity));

    // Add routine entity noise (30 mentions) + 8 same-domain decoy incidents for other entities.
    const s8NoiseCount = sessionCount >= 150 ? 30 : 2;
    for (let n = 0; n < s8NoiseCount; n++) {
      const nIdx = s3SafeEarly(((n + 0.4) / s8NoiseCount) * 0.92 + 0.03);
      if (nIdx !== idxA && nIdx !== idxB && nIdx !== idxC) {
        injectTurn(nIdx, 3, `Operations digest #${n + 1} for ${entity}: routine shift notes, badge handoff, and bay checks clear.`);
      }
    }
    const decoyCount = sessionCount >= 150 ? 8 : 2;
    for (let d = 0; d < decoyCount; d++) {
      const dIdx = s3SafeEarly(0.06 + ((i * 8 + d) * 0.021) % 0.86);
      if (dIdx !== idxA && dIdx !== idxB && dIdx !== idxC) {
        injectTurn(dIdx, 3, spec.decoy(s8DecoyOrgs[(i + d) % s8DecoyOrgs.length]!, d + 1));
      }
    }

    questions.push({
      question_id: `${opts.worldId}-S8-${i + 1}`,
      world_id: opts.worldId,
      stratum: 'S8',
      split,
      prompt: spec.prompt(entity),
      query_time: BLM_WORLD_T_FINAL,
      answer_kind: spec.kind,
      canonical_answer: spec.val,
      ...(spec.aliases.length ? { acceptable_aliases: spec.aliases } : {}),
      primary_entity: entity,
      unanticipated_author_family: rendererModel,
      gold_sessions: [hitA.session.session_id, hitB.session.session_id, hitC.session.session_id],
      gold_events: [
        blmEventId(hitA.session.session_id, hitA.turn.seq),
        blmEventId(hitB.session.session_id, hitB.turn.seq),
        blmEventId(hitC.session.session_id, hitC.turn.seq),
      ],
      sufficient_evidence_sets: [[hitA.session.session_id, hitB.session.session_id, hitC.session.session_id]],
    });
  }

  const totalTokensEst = sessions.reduce(
    (sum, s) => sum + s.turns.reduce((ts, t) => ts + estimateBlmTokens(t.text), 0),
    0,
  );
  const sha = computeBlmWorldSha256({ world_id: opts.worldId, split, seed, sessions, questions, ledger });

  return {
    schema_version: 'blm-world/v5',
    world_id: opts.worldId,
    split,
    seed,
    t_early: tEarly,
    t_final: BLM_WORLD_T_FINAL,
    renderer_model: rendererModel,
    template_family: templateFamily,
    sessions,
    questions,
    ledger,
    total_tokens_est: totalTokensEst,
    world_sha256: sha,
  };
}

export interface ShortcutAuditResult {
  s2_oldest_first_accuracy: number;
  s2_newest_first_accuracy: number;
  s2_max_sequential_accuracy: number;
  s2_passed_below_75: boolean;
  question_only_accuracy: number;
  metadata_only_s6_exact_possible: number;
}

/**
 * Runs scripted shortcut baselines over a generated world:
 *   - S2 scripted entity-enumeration reader (reads all sessions mentioning primary_entity
 *     sequentially up to MAX_EVIDENCE_TOKENS = 60,000, both oldest-first and newest-first)
 *     and verifies accuracy stays strictly < 75%.
 *   - Question-only baseline (abstains or guesses blank -> 0% on answerable items).
 */
export function runShortcutAudits(world: BlmWorld, evidenceCapTokens = BLM_MAX_EVIDENCE_TOKENS): ShortcutAuditResult {
  const s2Questions = world.questions.filter(q => q.stratum === 'S2');
  const scoreDirection = (reverse: boolean): number => {
    if (!s2Questions.length) return 0;
    let hits = 0;
    for (const q of s2Questions) {
      const entity = q.primary_entity ?? '';
      const goldSet = new Set(q.gold_sessions);
      const matching = world.sessions.filter(s => s.turns.some(t => t.text.includes(entity)));
      const ordered = reverse ? [...matching].reverse() : matching;
      let used = 0;
      let foundGold = false;
      for (const s of ordered) {
        const sToks = s.turns.reduce((acc, t) => acc + estimateBlmTokens(t.text), 0);
        if (used + sToks > evidenceCapTokens) break;
        used += sToks;
        if (goldSet.has(s.session_id)) {
          foundGold = true;
          break;
        }
      }
      if (foundGold) hits++;
    }
    return hits / s2Questions.length;
  };
  const oldest = scoreDirection(false);
  const newest = scoreDirection(true);
  const maxSeq = Math.max(oldest, newest);
  const answerable = world.questions.filter(q => q.stratum !== 'S5').length;
  return {
    s2_oldest_first_accuracy: oldest,
    s2_newest_first_accuracy: newest,
    s2_max_sequential_accuracy: maxSeq,
    s2_passed_below_75: maxSeq < 0.75,
    question_only_accuracy: answerable > 0 ? 0 : 1,
    metadata_only_s6_exact_possible: world.questions.filter(q => q.stratum === 'S6' && q.gold_events.length === 0).length,
  };
}

export interface WorldAuditReport {
  ok: boolean;
  world_id: string;
  session_count: number;
  question_count: number;
  total_tokens_est: number;
  s2_zero_fts_hits: Record<string, number>;
  s2_min_distractors: number;
  shortcuts: ShortcutAuditResult;
  errors: string[];
}

/**
 * Whole-corpus answerability, contradiction, absence, FTS5=0, banlist, and shortcut audit.
 * Scans ALL sessions in the world (never only gold turns).
 */
export function auditWorldCorpus(
  world: BlmWorld,
  opts: { allowCompactGeometry?: boolean; evidenceCapTokens?: number } = {},
): WorldAuditReport {
  const errors: string[] = [];
  try {
    assertSafeWorldId(world.world_id);
  } catch (e) {
    errors.push((e as Error).message);
  }
  const compact = opts.allowCompactGeometry === true;

  if (!compact) {
    if (world.sessions.length !== BLM_DEFAULT_SESSIONS_PER_WORLD) {
      errors.push(`expected ${BLM_DEFAULT_SESSIONS_PER_WORLD} sessions, got ${world.sessions.length}`);
    }
    const renderedFullContext = renderFullContextArchive(world.sessions);
    const renderedTokensEst = estimateBlmTokens(renderedFullContext);
    const renderedCharsOver4 = Math.ceil(renderedFullContext.length / 4);
    const renderedWorstTokens = Math.max(renderedTokensEst, renderedCharsOver4);
    if (world.total_tokens_est < 180_000 || renderedWorstTokens > 268_000) {
      errors.push(`world tokens raw=${world.total_tokens_est}, rendered_prompt_est=${renderedTokensEst}, rendered_chars_div4=${renderedCharsOver4} outside safe [180K raw, <= 268K full-context prompt] envelope (must stay < 272K cliff)`);
    }
  }
  if (world.questions.length !== BLM_QUESTIONS_PER_WORLD) {
    errors.push(`expected ${BLM_QUESTIONS_PER_WORLD} questions, got ${world.questions.length}`);
  }

  // Stratum counts check.
  for (const [stratum, expected] of Object.entries(BLM_STRATUM_COUNTS)) {
    const actual = world.questions.filter(q => q.stratum === stratum).length;
    if (actual !== expected) errors.push(`stratum ${stratum}: expected ${expected} questions, got ${actual}`);
  }

  // Build in-memory SQLite FTS5 over ALL turns to verify S2 zero-overlap = 0 FTS5 hits!
  const db = new Database(':memory:');
  const s2ZeroFtsHits: Record<string, number> = {};
  let s2MinDistractors = Infinity;
  try {
    db.exec(`
      CREATE VIRTUAL TABLE turns_fts USING fts5(
        text,
        session_id UNINDEXED,
        seq UNINDEXED,
        tokenize = 'porter unicode61'
      );
    `);
    const ins = db.prepare('INSERT INTO turns_fts (text, session_id, seq) VALUES (?, ?, ?)');
    const sessionById = new Map<string, BlmCanonicalSession>();
    for (const s of world.sessions) {
      sessionById.set(s.session_id, s);
      if (s.turns.length < 4) errors.push(`session ${s.session_id} has fewer than 4 turns (${s.turns.length})`);
      for (const t of s.turns) {
        const adm = checkTurnTextAdmissibility(t.text);
        if (adm.length) errors.push(`${s.session_id}#${t.seq}: ${adm.join(', ')}`);
        for (const re of NAME_GUARD_PATTERNS) {
          re.lastIndex = 0;
          if (re.test(t.text)) errors.push(`${s.session_id}#${t.seq} matched forbidden pattern ${re}`);
        }
        ins.run(t.text, s.session_id, t.seq);
      }
    }

    // Check questions, strata invariants, FTS5=0, S4 balance, S5 absence, S7 phase, S8 provenance.
    let s4Changed = 0;
    let s4Unchanged = 0;
    let s3OneWord = 0;
    let s3TwoWord = 0;
    let s2Zero = 0;
    let s2Low25 = 0;

    const fullTextLower = world.sessions
      .map(s => s.turns.map(t => t.text).join(' '))
      .join('\n')
      .toLowerCase();

    for (const q of world.questions) {
      for (const re of NAME_GUARD_PATTERNS) {
        re.lastIndex = 0;
        if (re.test(q.prompt)) errors.push(`${q.question_id} prompt matched forbidden pattern ${re}`);
      }
      if (q.stratum !== 'S3' && q.primary_entity) {
        const wc = q.primary_entity.trim().split(/\s+/).length;
        if (wc < 2) errors.push(`${q.question_id} (${q.stratum}) primary_entity ${JSON.stringify(q.primary_entity)} must be 2-word outside S3`);
      }
      if (q.stratum === 'S3') {
        const wc = (q.primary_entity ?? '').trim().split(/\s+/).length;
        if (wc === 1) s3OneWord++;
        else if (wc >= 2) s3TwoWord++;
        const attrMatch = /^What is the (.+?) for /.exec(q.prompt);
        if (attrMatch && !compact) {
          const phrase = attrMatch[1]!.toLowerCase();
          const competing = world.sessions.filter(
            s => !q.gold_sessions.includes(s.session_id) && s.turns.some(t => t.text.toLowerCase().includes(phrase)),
          ).length;
          if (competing < 3) {
            errors.push(`${q.question_id} S3 attribute ${JSON.stringify(phrase)} has only ${competing} competing distractor sessions (need >= 3 to prevent 1-hop shortcut)`);
          }
        }
      }
      if (q.stratum === 'S2') {
        if (q.s2_overlap_bucket === 'zero') s2Zero++;
        if (q.s2_overlap_bucket === 'low25') s2Low25++;
        const actualDistractors = world.sessions.filter(
          s => !q.gold_sessions.includes(s.session_id) && s.turns.some(t => t.text.includes(q.primary_entity ?? '')),
        ).length;
        s2MinDistractors = Math.min(s2MinDistractors, actualDistractors);
        if (!compact && actualDistractors < 100) {
          errors.push(`${q.question_id} has only ${actualDistractors} distractor sessions (need >= 100)`);
        }
        if (q.s2_overlap_bucket === 'zero') {
          const tokens = q.s2_query_content_tokens ?? [];
          if (tokens.length === 0) errors.push(`${q.question_id} missing s2_query_content_tokens`);
          const goldEv = q.gold_events[0];
          const [gSid, gSeqStr] = (goldEv ?? '').split('#');
          const gSeq = Number(gSeqStr);
          let totalHits = 0;
          for (const tok of tokens) {
            const row = db.query('SELECT count(*) AS n FROM turns_fts WHERE turns_fts MATCH ? AND session_id = ? AND seq = ?')
              .get(tok, gSid ?? '', gSeq) as { n: number };
            totalHits += Number(row?.n ?? 0);
          }
          s2ZeroFtsHits[q.question_id] = totalHits;
          if (totalHits !== 0) {
            errors.push(`${q.question_id} zero-overlap invariant broken: FTS5 returned ${totalHits} hits on target turn`);
          }
        }
      }
      if (q.stratum === 'S4') {
        if (S4_FORBIDDEN_CUE_RE.test(q.prompt)) {
          errors.push(`${q.question_id} leaked S4 temporal cue in prompt: ${q.prompt}`);
        }
        if (q.s4_changed) {
          s4Changed++;
          if (!q.stale_values?.length) errors.push(`${q.question_id} changed S4 item missing stale_values`);
        } else {
          s4Unchanged++;
        }
      }
      if (q.stratum === 'S5') {
        if (q.canonical_answer !== null || q.gold_sessions.length !== 0) {
          errors.push(`${q.question_id} S5 abstention must have null canonical_answer and empty gold_sessions`);
        }
        if (!q.s5_twin_question_id) errors.push(`${q.question_id} missing s5_twin_question_id`);
        for (const needle of q.s5_absent_needles ?? []) {
          if (fullTextLower.includes(needle.toLowerCase())) {
            errors.push(`${q.question_id} S5 absent needle ${JSON.stringify(needle)} appeared in corpus`);
          }
        }
      }
      if (q.stratum === 'S7') {
        for (const sid of q.gold_sessions) {
          const s = sessionById.get(sid);
          if (!s || s.phase !== 'late') {
            errors.push(`${q.question_id} S7 gold session ${sid} is not in phase 'late'`);
          }
        }
      }
      if (q.stratum === 'S8') {
        if (!q.unanticipated_author_family) {
          errors.push(`${q.question_id} S8 missing unanticipated_author_family`);
        }
      }
      // Verify every positive question's gold sessions exist.
      for (const sid of q.gold_sessions) {
        if (!sessionById.has(sid)) errors.push(`${q.question_id} references missing gold session ${sid}`);
      }
    }

    if (s2Zero !== 4 || s2Low25 !== 4) errors.push(`S2 overlap split expected 4/4, got ${s2Zero}/${s2Low25}`);
    if (s3OneWord !== 2 || s3TwoWord !== 2) errors.push(`S3 word-count split expected 2/2, got ${s3OneWord}/${s3TwoWord}`);
    if (s4Changed !== 2 || s4Unchanged !== 2) errors.push(`S4 changed/unchanged split expected 2/2, got ${s4Changed}/${s4Unchanged}`);
  } finally {
    db.close();
  }

  const shortcuts = runShortcutAudits(world, opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS);
  if (!compact && !shortcuts.s2_passed_below_75) {
    errors.push(`S2 scripted entity-enumeration shortcut exceeded 75% (${(shortcuts.s2_max_sequential_accuracy * 100).toFixed(1)}%)`);
  }

  return {
    ok: errors.length === 0,
    world_id: world.world_id,
    session_count: world.sessions.length,
    question_count: world.questions.length,
    total_tokens_est: world.total_tokens_est,
    s2_zero_fts_hits: s2ZeroFtsHits,
    s2_min_distractors: Number.isFinite(s2MinDistractors) ? s2MinDistractors : 0,
    shortcuts,
    errors,
  };
}

export interface DevSealedOverlapReport {
  ok: boolean;
  s4_prompt_overlap_count: number;
  s4_value_overlap_count: number;
  s4_gold_turn_overlap_count: number;
  s7_prompt_overlap_count: number;
  s7_value_overlap_count: number;
  s7_gold_turn_overlap_count: number;
  overlaps: string[];
}

function maskEntityText(text: string, entity?: string, aliases?: readonly string[]): string {
  let out = text;
  const targets = [entity, ...(aliases ?? [])].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
  targets.sort((a, b) => b.length - a.length);
  for (const t of targets) {
    out = out.split(t).join('<ENTITY>');
  }
  return out.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Audits entity-masked S4 and S7 overlap between dev and sealed worlds.
 * Passes (ok === true) strictly when 0% of entity-masked S4/S7 prompts, canonical/stale values,
 * or gold turn phrasings are shared across the dev and sealed splits.
 */
export function auditDevSealedOverlap(
  devWorlds: readonly BlmWorld[],
  sealedWorlds: readonly BlmWorld[],
): DevSealedOverlapReport {
  const collect = (worlds: readonly BlmWorld[], stratum: 'S4' | 'S7') => {
    const prompts = new Set<string>();
    const values = new Set<string>();
    const goldTurns = new Set<string>();
    for (const w of worlds) {
      const turnMap = new Map<string, string>();
      for (const s of w.sessions) {
        for (const t of s.turns) turnMap.set(blmEventId(s.session_id, t.seq), t.text);
      }
      for (const q of w.questions) {
        if (q.stratum !== stratum) continue;
        prompts.add(maskEntityText(q.prompt, q.primary_entity, q.entity_aliases));
        if (q.canonical_answer !== null && q.canonical_answer !== undefined) {
          values.add(String(q.canonical_answer).toLowerCase().trim());
        }
        for (const sv of q.stale_values ?? []) {
          values.add(String(sv).toLowerCase().trim());
        }
        for (const ev of q.gold_events) {
          const txt = turnMap.get(ev);
          if (txt) goldTurns.add(maskEntityText(txt, q.primary_entity, q.entity_aliases));
        }
      }
    }
    return { prompts, values, goldTurns };
  };

  const overlaps: string[] = [];
  const intersect = (label: string, a: Set<string>, b: Set<string>): number => {
    let n = 0;
    for (const item of a) {
      if (b.has(item)) {
        n++;
        overlaps.push(`${label}: ${item}`);
      }
    }
    return n;
  };

  const devS4 = collect(devWorlds, 'S4');
  const sealedS4 = collect(sealedWorlds, 'S4');
  const devS7 = collect(devWorlds, 'S7');
  const sealedS7 = collect(sealedWorlds, 'S7');

  const s4Prompt = intersect('S4 prompt', devS4.prompts, sealedS4.prompts);
  const s4Val = intersect('S4 value', devS4.values, sealedS4.values);
  const s4Turn = intersect('S4 gold turn', devS4.goldTurns, sealedS4.goldTurns);
  const s7Prompt = intersect('S7 prompt', devS7.prompts, sealedS7.prompts);
  const s7Val = intersect('S7 value', devS7.values, sealedS7.values);
  const s7Turn = intersect('S7 gold turn', devS7.goldTurns, sealedS7.goldTurns);

  return {
    ok: overlaps.length === 0,
    s4_prompt_overlap_count: s4Prompt,
    s4_value_overlap_count: s4Val,
    s4_gold_turn_overlap_count: s4Turn,
    s7_prompt_overlap_count: s7Prompt,
    s7_value_overlap_count: s7Val,
    s7_gold_turn_overlap_count: s7Turn,
    overlaps,
  };
}
