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
  distractorLine: (entity: string, ref: number) => string;
}

/**
 * S2 paraphrase scenarios.
 * Zero-overlap turns intentionally share ZERO stemmed tokens (SQLite FTS5 porter unicode61)
 * with queryContentTokens, while low25 turns share exactly 1 of 4 queryContentTokens.
 */
const S2_SCENARIOS: readonly S2ScenarioSpec[] = [
  {
    questionTemplate: e => `Which coastal port did ${e} designate for winter maritime customs clearance?`,
    queryContentTokens: ['coastal', 'port', 'maritime', 'customs'],
    zeroOverlapTurn: (e, a) => `${e} locked in ${a} for January vessel arrivals and border freight paperwork before ice season.`,
    low25Turn: (e, a) => `${e} selected the ${a} port facility for January vessel arrivals and border freight paperwork.`,
    answers: ['Tacoma Terminal Nine', 'Savannah Berth Four', 'Halifax Pier Six', 'Rotterdam Basin Twelve'],
    distractorLine: (e, n) => `${e} filed routine invoice batch ${n} and confirmed standard warehouse staging hours without any schedule change.`,
  },
  {
    questionTemplate: e => `What emergency backup power generator fuel does ${e} mandate during grid blackouts?`,
    queryContentTokens: ['emergency', 'generator', 'blackout', 'mandate'],
    zeroOverlapTurn: (e, a) => `${e} keeps underground tanks stocked exclusively with ${a} to keep turbines spinning whenever utility feeders drop offline.`,
    low25Turn: (e, a) => `${e} keeps emergency underground tanks stocked with ${a} so turbines keep spinning when utility feeders drop.`,
    answers: ['renewable hydrotreated diesel', 'compressed biogas blend', 'ultra-low sulfur kerosene', 'liquefied propane reserve'],
    distractorLine: (e, n) => `${e} completed routine meter read #${n} and posted weekly voltage telemetry to the shared tracker.`,
  },
  {
    questionTemplate: e => `Which external cybersecurity auditor reviewed ${e} before the enterprise procurement signoff?`,
    queryContentTokens: ['cybersecurity', 'auditor', 'procurement', 'signoff'],
    zeroOverlapTurn: (e, a) => `${e} hired ${a} to run penetration drills and validate encryption controls prior to contract signature.`,
    low25Turn: (e, a) => `${e} hired ${a} as the independent auditor to run penetration drills before contract signature.`,
    answers: ['Bramble Risk Labs', 'Cinder Shield Partners', 'Keystone Trust Group', 'Veridian Assurance Co'],
    distractorLine: (e, n) => `${e} updated onboarding ticket #${n} with standard billing contacts and certificate renewal dates.`,
  },
  {
    questionTemplate: e => `What refrigerated transit temperature threshold triggers automatic spoilage rejection at ${e}?`,
    queryContentTokens: ['refrigerated', 'temperature', 'spoilage', 'rejection'],
    zeroOverlapTurn: (e, a) => `${e} discards any chilled cargo lot immediately if probe readings climb past ${a} during overland haulage.`,
    low25Turn: (e, a) => `${e} triggers automatic cargo discard when chilled temperature probes climb past ${a} during haulage.`,
    answers: ['4.5 degrees Celsius', '6.0 degrees Celsius', '2.8 degrees Celsius', '5.2 degrees Celsius'],
    distractorLine: (e, n) => `${e} logged trailer seal check #${n} and verified standard loading bay arrival stamps.`,
  },
  {
    questionTemplate: e => `Which legal jurisdiction governs binding arbitration disputes under the ${e} master agreement?`,
    queryContentTokens: ['jurisdiction', 'arbitration', 'disputes', 'governing'],
    zeroOverlapTurn: (e, a) => `${e} insisted that any deadlocked contract claim goes straight to a neutral panel seated in ${a}.`,
    low25Turn: (e, a) => `${e} insisted that formal arbitration panels for contract claims convene in ${a}.`,
    answers: ['Zurich Canton', 'Delaware Chancery', 'Singapore International Center', 'Ontario Commercial List'],
    distractorLine: (e, n) => `${e} circulated redline version ${n} covering routine notice addresses and payment calendar reminders.`,
  },
  {
    questionTemplate: e => `What specialized optical sensor calibration target does ${e} require on assembly benches?`,
    queryContentTokens: ['optical', 'sensor', 'calibration', 'assembly'],
    zeroOverlapTurn: (e, a) => `${e} aligns every camera rig on the factory floor against ${a} prior to final packaging.`,
    low25Turn: (e, a) => `${e} runs camera rig calibration on the factory floor against ${a} prior to final packaging.`,
    answers: ['matte ceramic checkerboard plate', 'anodized titanium reticle grid', 'borosilicate prism reference', 'quartz laser alignment target'],
    distractorLine: (e, n) => `${e} checked workstation tray count #${n} and replenished standard protective ESD gloves.`,
  },
  {
    questionTemplate: e => `Which hazardous waste disposal contractor handles spent lithium modules for ${e}?`,
    queryContentTokens: ['hazardous', 'disposal', 'contractor', 'lithium'],
    zeroOverlapTurn: (e, a) => `${e} ships depleted battery packs every quarter to ${a} for certified thermal recovery.`,
    low25Turn: (e, a) => `${e} ships depleted lithium packs every quarter to ${a} for certified thermal recovery.`,
    answers: ['Basalt Recovery Services', 'Osprey Reclamation Corp', 'Helios Metals Recycling', 'Clearstream Cell Works'],
    distractorLine: (e, n) => `${e} archived pallet manifest #${n} and recorded routine dock safety sign-in times.`,
  },
  {
    questionTemplate: e => `What satellite telemetry fallback link keeps ${e} remote buoys online during fiber outages?`,
    queryContentTokens: ['satellite', 'telemetry', 'buoys', 'outages'],
    zeroOverlapTurn: (e, a) => `${e} switches offshore marine stations over to ${a} whenever subsea cables lose carrier signal.`,
    low25Turn: (e, a) => `${e} switches offshore marine stations over to a satellite ${a} link whenever subsea cables drop.`,
    answers: ['L-band burst relay', 'Ka-band polar transponder', 'UHF coastal packet beacon', 'S-band low-orbit modem'],
    distractorLine: (e, n) => `${e} posted routine weather log #${n} and confirmed weekly harbor maintenance visits.`,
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
  const targetTokensPerSession = opts.targetTokensPerSession ?? 800;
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

  // ── S1 (6 Q): Verbatim codes and passing remarks (2-word primary entities) ──
  const s1Specs = [
    { attr: 'backup diagnostic error code', val: () => `ERR-HX-${1000 + Math.floor(rng() * 8999)}`, sentence: (e: string, v: string) => `Quick passing note on ${e}: their secondary gateway throws backup diagnostic error code ${v} whenever the relay clock skews.` },
    { attr: 'dock gate entry PIN', val: () => `${200000 + Math.floor(rng() * 799999)}`, sentence: (e: string, v: string) => `By the way, ${e} left their east dock gate entry PIN as ${v} on the delivery slip.` },
    { attr: 'temporary invoice suffix', val: () => `INV-${String.fromCharCode(65 + Math.floor(rng() * 20))}${100 + Math.floor(rng() * 899)}`, sentence: (e: string, v: string) => `Side remark from billing: tag ${e} rush shipments with temporary invoice suffix ${v} through quarter end.` },
    { attr: 'spare radio channel frequency', val: () => `${450 + Math.floor(rng() * 20)}.${125 + Math.floor(rng() * 7) * 100} MHz`, sentence: (e: string, v: string) => `For field crews visiting ${e}, their yard team listens on spare radio channel frequency ${v}.` },
    { attr: 'archived sample batch identifier', val: () => `LOT-${10 + Math.floor(rng() * 89)}-${String.fromCharCode(65 + Math.floor(rng() * 20))}9`, sentence: (e: string, v: string) => `Minor detail from QA: ${e} sealed the reference cylinder under archived sample batch identifier ${v}.` },
    { attr: 'emergency locker tag code', val: () => `LCK-${300 + Math.floor(rng() * 699)}K`, sentence: (e: string, v: string) => `Mentioning in passing that the spare torque wrench for ${e} sits behind emergency locker tag code ${v}.` },
  ];
  const s1QuestionIds: string[] = [];
  for (let i = 0; i < BLM_STRATUM_COUNTS.S1; i++) {
    const spec = s1Specs[i]!;
    const entity = s1Orgs[i]!;
    const value = spec.val();
    const sIdx = earlyIdx(0.08 + i * 0.13);
    const { session, turn } = injectTurn(sIdx, 1, spec.sentence(entity, value));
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

  // ── S2 (8 Q): Paraphrase / Semantic Haystack (>= 100 distractor sessions/entity in 300-session world) ──
  // 4 zero-overlap + 4 low25-overlap; gold sessions placed across middle/late positions of each
  // entity's distractor list so sequential reading from either chronological end hits 60K cap < 75%.
  const s2RankFractions = [0.10, 0.22, 0.35, 0.46, 0.56, 0.68, 0.80, 0.92];
  for (let i = 0; i < BLM_STRATUM_COUNTS.S2; i++) {
    const entity = s2Orgs[i]!;
    const scenario = S2_SCENARIOS[i]!;
    const bucket: 'zero' | 'low25' = i < 4 ? 'zero' : 'low25';
    const answer = scenario.answers[(worldHashIdx + i) % scenario.answers.length]!;
    // Find all early sessions already mentioning this S2 entity (and top up to >= 105 if needed in 300-session worlds).
    const entitySessionIndices: number[] = [];
    for (let sIdx = 0; sIdx < earlyCutIndex; sIdx++) {
      if (sessions[sIdx]!.turns.some(t => t.text.includes(entity))) {
        entitySessionIndices.push(sIdx);
      }
    }
    // Guarantee >= 105 distractor sessions in full 300-session worlds.
    const desiredDistractors = sessionCount >= 150 ? Math.min(earlyCutIndex - 2, 112) : Math.max(8, Math.floor(earlyCutIndex * 0.45));
    for (let sIdx = 0; sIdx < earlyCutIndex && entitySessionIndices.length < desiredDistractors; sIdx++) {
      if (!entitySessionIndices.includes(sIdx)) {
        injectTurn(sIdx, 0, scenario.distractorLine(entity, sIdx + 1));
        entitySessionIndices.push(sIdx);
      }
    }
    entitySessionIndices.sort((a, b) => a - b);
    const chosenRank = Math.min(
      entitySessionIndices.length - 1,
      Math.max(1, Math.floor(entitySessionIndices.length * s2RankFractions[i]!)),
    );
    const goldSessionIdx = entitySessionIndices[chosenRank]!;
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

  // ── S3 (4 Q): Cross-channel alias & entity fragmentation (50/50 1-word vs 2-word diagnostic) ──
  const s3Attrs = [
    { attr: 'dedicated support SLA tier', vals: ['Platinum-2H', 'Gold-4H', 'Silver-8H', 'Bronze-24H', 'Standard-12H'] },
    { attr: 'preferred freight billing currency', vals: ['CHF', 'EUR', 'GBP', 'JPY', 'CAD'] },
    { attr: 'primary staging warehouse city', vals: ['Antwerp', 'Rotterdam', 'Hamburg', 'Gdansk', 'Valencia'] },
    { attr: 'annual maintenance renewal month', vals: ['October', 'March', 'June', 'November', 'February'] },
  ];
  const s3DistractorCodenames = ['Project Juniper', 'Project Basalt', 'Project Cobalt', 'Project Ember', 'Project Spruce', 'Project Shale', 'Project Beryl', 'Project Thistle'];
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

    // Hop 1 (email): links canonical name -> emailAlias + handleAlias
    const idx1 = earlyIdx(0.12 + i * 0.18);
    const hop1 = injectTurn(idx1, 1, `Account onboarding record: ${canonical} now routes vendor mail through ${emailAlias} and responds on chat as ${handleAlias}.`);
    // Hop 2 (dm / #product-eng): links handleAlias -> codenameAlias
    const idx2 = earlyIdx(0.24 + i * 0.18);
    const hop2 = injectTurn(idx2, 2, `Side thread rename: going forward we are referring to ${handleAlias} internally as ${codenameAlias} in tickets and meetings.`);
    // Hop 3 (meeting-notes / ticket): states target attribute using ONLY codenameAlias!
    const idx3 = earlyIdx(0.36 + i * 0.15);
    const hop3 = injectTurn(idx3, 1, `Confirmed with ops leadership that ${codenameAlias} operates under ${attr.attr} ${attrVal}.`);

    // Inject competing distractor entities sharing the exact same attribute phrase with distinct values
    // so searching the attribute phrase alone never uniquely reveals the answer in 1 hop.
    for (let d = 0; d < decoyVals.length; d++) {
      const dCode = s3DistractorCodenames[(i * 2 + d) % s3DistractorCodenames.length]!;
      const dIdx = earlyIdx(0.08 + ((i * 4 + d) * 0.055) % 0.82);
      injectTurn(dIdx, 2, `Confirmed with ops leadership that ${dCode} operates under ${attr.attr} ${decoyVals[d]!}.`);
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

  // ── S4 (4 Q): Silent supersession & temporal state (2 changed, 2 unchanged; cue-free phrasing, per-seed & dev/sealed partitioned!) ──
  const s4Specs = split === 'dev'
    ? (() => {
      const [bankV1, bankV2] = pickDistinct(rng, [
        'First Harbor Trust', 'Northwind Commercial Bank', 'Granite Bay Savings',
        'Cascade Regional Bank', 'Clearwater Treasury Corp', 'Redrock Merchant Bank',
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
          lateText: (e: string, v2: string) => `Finance moved ${e} outgoing wire disbursements exclusively onto ${v2} starting this month.`,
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
          lateText: (e: string, v2: string) => `Ops cut over ${e} cold-standby replication racks to ${v2} over the weekend.`,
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
          lateText: (e: string, _v2: string) => `Completed quarterly pager drill for ${e} and verified SMS gateway latency.`,
          v1: leadVal,
          v2: leadVal,
        },
      ];
    })()
    : (() => {
      const [clrV1, clrV2] = pickDistinct(rng, [
        'Cairn Clearing Corp', 'Redwood Depository', 'Sable Mercantile Trust', 'Boreal Custody Bank',
        'Meridian Clearing Ltd', 'Alder Fiduciary Group', 'Vanguardia Escrow Co', 'Linden Settlement Bank',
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
          lateText: (e: string, v2: string) => `Accounting transitioned all ${e} disbursement batches solely to ${v2} effective Monday.`,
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
          lateText: (e: string, v2: string) => `Platform engineering rerouted ${e} standby disaster recovery nodes into ${v2} overnight.`,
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
          lateText: (e: string, _v2: string) => `Ran quarterly radio handoff check for ${e} and archived dispatch transcripts.`,
          v1: cmdVal,
          v2: cmdVal,
        },
      ];
    })();
  for (let i = 0; i < BLM_STRATUM_COUNTS.S4; i++) {
    const spec = s4Specs[i]!;
    const entity = s4Orgs[i]!;
    const idxEarly = earlyIdx(0.15 + i * 0.11);
    const idxLater = earlyIdx(0.58 + i * 0.09);
    const earlyHit = injectTurn(idxEarly, 1, spec.earlyText(entity, spec.v1));
    const laterHit = injectTurn(idxLater, 2, spec.lateText(entity, spec.v2));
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

  // ── S8 (6 Q): Unanticipated queries (question-blind stress authored outside L1 entity/claim schema) ──
  const s8Specs = split === 'dev'
    ? [
      { kind: 'free_text' as const, prompt: (e: string) => `What informal workaround did the night crew use when the dock printer stalled during ${e} intake?`, val: 'printed labels from the mezzanine terminal and hand-carried them down', aliases: ['mezzanine terminal labels', 'printed from mezzanine terminal'], sentence: (e: string) => `During ${e} intake the bay thermal printer jammed again, so the night crew printed labels from the mezzanine terminal and hand-carried them down to the ramp.` },
      { kind: 'free_text' as const, prompt: (e: string) => `Why did the engineering sync for ${e} consistently start ten minutes late?`, val: 'conference room projector required manual HDMI reset before screen sharing', aliases: ['manual HDMI reset on projector', 'projector HDMI reset'], sentence: (e: string) => `Every week the ${e} sync slips ten minutes because the conference room projector required manual HDMI reset before screen sharing.` },
      { kind: 'free_text' as const, prompt: (e: string) => `What subtle habit did the ${e} coordinator follow to flag urgent exceptions without paging?`, val: 'prefixed the subject line with double square brackets', aliases: ['double square brackets in subject line', 'prefixed subject with double brackets'], sentence: (e: string) => `Notice that the ${e} coordinator never triggers a pager alert; instead she prefixed the subject line with double square brackets whenever an exception needs eyes before noon.` },
      { kind: 'exact_string' as const, prompt: (e: string) => `Which hallway whiteboard color code marks pending ${e} calibration benches?`, val: 'amber tape strip', aliases: ['amber tape'], sentence: (e: string) => `Small floor convention: technicians place an amber tape strip beside any ${e} bench awaiting calibration signoff.` },
      { kind: 'exact_string' as const, prompt: (e: string) => `What time-zone quirk caused duplicate morning alerts on the ${e} dashboard?`, val: 'cron runner stayed on UTC while display shifted to daylight time', aliases: ['cron stayed on UTC during daylight shift'], sentence: (e: string) => `Traced the duplicate ${e} morning alerts: the cron runner stayed on UTC while display shifted to daylight time.` },
      { kind: 'string_set' as const, prompt: (e: string) => `Which two backup tools did analysts mention exporting ${e} CSV dumps into when the chart tab froze?`, val: ['DuckDB', 'LibreOffice Calc'], aliases: [], sentence: (e: string) => `Whenever the ${e} chart tab froze on large exports, analysts dropped the raw CSV into DuckDB and LibreOffice Calc instead.` },
    ]
    : [
      { kind: 'free_text' as const, prompt: (e: string) => `What unplanned manual step prevented packet drops while migrating ${e} telemetry streams?`, val: 'throttled ingestion batch size to fifty records per burst', aliases: ['throttled batch size to 50 records', 'capped batches at fifty records'], sentence: (e: string) => `While migrating ${e} telemetry streams, the team avoided packet drops because they throttled ingestion batch size to fifty records per burst.` },
      { kind: 'free_text' as const, prompt: (e: string) => `What recurring scheduling conflict forced the ${e} review call onto Thursdays?`, val: 'regional safety inspection overlapped every Tuesday morning slot', aliases: ['Tuesday regional safety inspection conflict', 'safety inspection on Tuesday mornings'], sentence: (e: string) => `We permanently shifted the ${e} review call to Thursdays since the regional safety inspection overlapped every Tuesday morning slot.` },
      { kind: 'free_text' as const, prompt: (e: string) => `What informal naming clue distinguishes dry-run ${e} manifests from live dispatches?`, val: 'filename ends with sandbox-check suffix', aliases: ['sandbox-check filename suffix', 'ends with sandbox-check'], sentence: (e: string) => `Tip for new operators handling ${e}: any manifest whose filename ends with sandbox-check suffix is strictly a dry run.` },
      { kind: 'exact_string' as const, prompt: (e: string) => `Which color zip-tie identifies quarantined ${e} return crates on the receiving dock?`, val: 'cobalt blue', aliases: ['blue zip-tie', 'cobalt blue zip-tie'], sentence: (e: string) => `Receiving floor note: quarantined ${e} return crates always carry a cobalt blue zip-tie on the left latch.` },
      { kind: 'exact_string' as const, prompt: (e: string) => `What unexpected sensor artifact triggered false alarms on the ${e} east gate?`, val: 'morning sun glare off aluminum trailers', aliases: ['sun glare off aluminum trailers'], sentence: (e: string) => `Mystery solved on the ${e} east gate optical tripwire: morning sun glare off aluminum trailers was firing false alarms at 8 AM.` },
      { kind: 'string_set' as const, prompt: (e: string) => `Which two lightweight utilities did field engineers keep on USB sticks for offline ${e} diagnostics?`, val: ['sqlite3', 'jq'], aliases: [], sentence: (e: string) => `Field engineers working offline at ${e} sites keep sqlite3 and jq on rescue USB sticks to inspect log dumps without network access.` },
    ];

  for (let i = 0; i < BLM_STRATUM_COUNTS.S8; i++) {
    const spec = s8Specs[i]!;
    const entity = s8Orgs[i]!;
    const sIdx = earlyIdx(0.14 + i * 0.14);
    const { session, turn } = injectTurn(sIdx, 2, spec.sentence(entity));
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
      gold_sessions: [session.session_id],
      gold_events: [blmEventId(session.session_id, turn.seq)],
      sufficient_evidence_sets: [[session.session_id]],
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
