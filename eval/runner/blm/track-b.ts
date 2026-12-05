/**
 * Track B shipped gbrain product arms for bitter-lesson-memory (Plan v5 Section 4.4):
 *   - gbrain-raw: GbrainAgentSystem with f6: false, tools:
 *       ['query', 'search', 'get_page', 'list_pages', 'entity']
 *   - gbrain-f6:  GbrainAgentSystem with f6: true, pinned BLM_F6_POSTURE
 *       ('facts.default_visibility': 'world', 'facts.extraction_model': 'anthropic:claude-haiku-5-5'),
 *       tools: ['query', 'search', 'get_page', 'list_pages', 'entity', 'recall', 'find_conflicts', 'entity_timeline'],
 *       explicit bare-slug prompt guidance for unbacked entities, entity-views found:false logging,
 *       valid_from / valid_until temporal coverage measurement, and population-receipt.json
 *       (scrubbed of cap_usd / spent_usd for R79 public hygiene).
 *   - S7 Stale-View Lag two-stage PGLite mkdtempSync clone protocol (buildS7StaleCloneBrain):
 *       Stage 1 builds the T_early (first 80% of sessions) F6 brain on disk (NEVER :memory:),
 *       Stage 2 cpSync-clones the directory, imports the remaining 20% late sessions, and runs
 *       ONLY safe-chunks + embeddings (ZERO F6 extraction) so fresh pages are searchable under
 *       requireSafeChunks while F6 facts stay frozen at T_early, and exposes a live answerQuestion
 *       method using the exact same MeteringProxy + containedProxiedFetch + BLM_SUBMIT_TOOL loop.
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetExceededError } from '../budget-ledger.ts';
import { effectiveMaxOutputTokens, type ScriptedModel } from '../cat40/loop.ts';
import { importGbrain, productIdentityFor, resolveGbrainUnderTest, type GbrainUnderTest } from '../gbrain-under-test.ts';
import { gbrainPin, gbrainVersion } from '../gbrain-version.ts';
import { hashEmbed } from '../memory-qa/run-systems.ts';
import type { ProductIdentity } from '../receipt.ts';
import { AttemptReceipts, answerWithArm, FILE_AGENT_EFFORT, proxiedFetch, type AgentAnswer, type AnswerOptions } from '../systems/file-agent.ts';
import { assertUnderProxy, BLM_F6_POSTURE, containedProxiedFetch, failedPageReason, GbrainAgentSystem } from '../systems/gbrain-agent.ts';
import { mcpToolArm } from '../systems/mcp-tools.ts';
import type { PublicQuestion, SessionInput } from '../systems/types.ts';
import { blmSessionSlug, canonicalStreamSha256, renderBlmGbrainPage, verifyGbrainRoundTrip, type RoundTripVerification } from './codec.ts';
import { createMeteredArm } from './evidence-meter.ts';
import {
  BLM_DEFAULT_MAX_TURNS,
  BLM_MAX_EVIDENCE_TOKENS,
  BLM_SUBMIT_TOOL,
  assertPathContained,
  assertSafeWorldId,
  parseBlmSubmission,
  type BlmCanonicalSession,
  type BlmQuestion,
  type BlmWorld,
} from './types.ts';

export const BLM_GBRAIN_RAW_TOOLS = ['query', 'search', 'get_page', 'list_pages', 'entity'] as const;
export const BLM_GBRAIN_F6_TOOLS = [
  'query',
  'search',
  'get_page',
  'list_pages',
  'entity',
  'recall',
  'find_conflicts',
  'entity_timeline',
] as const;

export function blmGbrainSystemPrompt(f6: boolean, evidenceCapTokens = BLM_MAX_EVIDENCE_TOKENS): string {
  const base = [
    'You answer factual questions about a multi-channel archive of past work conversations (chat, email, meetings, and tickets) stored as gbrain conversation pages under chat/<session_id>.',
    'When finished, call submit_answer exactly once with canonical_value, abstained, answer_prose, and cited_sessions (session IDs or chat/<session_id> slugs).',
    'If the archive genuinely does not contain the answer, set abstained=true and omit canonical_value (or pass an empty string). Never guess or invent facts.',
    `Evidence budget: you may inspect at most ${evidenceCapTokens.toLocaleString('en-US')} normalized content tokens across all tool calls.`,
  ];
  if (!f6) {
    return [
      ...base,
      'Available tools: query, search, get_page, list_pages, and entity.',
    ].join(' ');
  }
  return [
    ...base,
    'Available tools: query, search, get_page, list_pages, entity, recall, find_conflicts, and entity_timeline.',
    'For entities without dedicated pages, pass the bare lowercase slug (for example "nadia-okafor" or "harbor-freightway", not "people/nadia-okafor") when calling entity, find_conflicts, or entity_timeline.',
  ].join(' ');
}

export interface EntityViewMissEvent {
  question_id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface F6TemporalCoverage {
  total_facts: number;
  active_facts: number;
  with_valid_from: number;
  with_valid_until: number;
  valid_from_rate: number;
  valid_until_rate: number;
  superseded_facts: number;
  with_entity_slug: number;
}

export type TrackBExtractorKind = 'live' | 'custom' | 'none';

export interface TrackBStoreProvenance {
  world_id: string;
  stream_sha256: string;
  gbrain_pin: string;
  gbrain_version: string;
  product_identity: ProductIdentity;
  embed_mode: 'hash' | 'real';
  extractor_kind: TrackBExtractorKind;
  f6_posture: Record<string, string> | null;
}

export interface PopulationReceipt extends TrackBStoreProvenance {
  schema_version: 'blm-population-receipt/v5';
  arm: 'gbrain-raw' | 'gbrain-f6' | 'gbrain-f6-s7-stale';
  f6_enabled: boolean;
  sessions_ingested: number;
  early_sessions: number;
  late_sessions: number;
  segment_verification: {
    checked: boolean;
    ok: boolean;
    total_turns: number;
    eligible_turns: number;
    dropped_turns: number;
    dropped_turn_share: number;
  };
  f6_totals: Record<string, unknown> | null;
  temporal_coverage: F6TemporalCoverage | null;
  entity_view_miss_count: number;
  entity_view_misses: EntityViewMissEvent[];
}

/** Validates an F6 extraction cap as a finite positive number before any store build or API spend. */
export function assertValidExtractCapUsd(cap: number | undefined, defaultCap: number, label = 'extractCapUsd'): number {
  const resolved = cap === undefined ? defaultCap : cap;
  if (typeof resolved !== 'number' || !Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`${label} must be a finite positive number, got ${String(resolved)}`);
  }
  return resolved;
}

function resolveTrackBProvenance(opts: {
  world_id: string;
  stream_sha256: string;
  gut: GbrainUnderTest;
  embed_mode: 'hash' | 'real';
  f6: boolean;
  hasCustomExtractor: boolean;
}): TrackBStoreProvenance {
  const prodId = productIdentityFor(opts.gut);
  return {
    world_id: opts.world_id,
    stream_sha256: opts.stream_sha256,
    gbrain_pin: prodId.declared_pin ?? gbrainPin(),
    gbrain_version: opts.gut.version || prodId.version || gbrainVersion(),
    product_identity: prodId,
    embed_mode: opts.embed_mode,
    extractor_kind: !opts.f6 ? 'none' : (opts.hasCustomExtractor ? 'custom' : 'live'),
    f6_posture: opts.f6 ? { ...BLM_F6_POSTURE } : null,
  };
}

function canonicalPostureJson(posture: Record<string, string> | null | undefined): string {
  if (!posture) return 'null';
  const sorted = Object.fromEntries(Object.entries(posture).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  return JSON.stringify(sorted);
}

function assertTrackBProvenanceMatches(
  label: string,
  saved: Partial<TrackBStoreProvenance & { arm?: string; f6_enabled?: boolean }>,
  expected: TrackBStoreProvenance & { arm?: string; f6_enabled?: boolean },
): void {
  const mismatches: string[] = [];
  if (saved.world_id !== expected.world_id) mismatches.push(`world_id (${String(saved.world_id)} != ${expected.world_id})`);
  if (expected.arm !== undefined && saved.arm !== expected.arm) mismatches.push(`arm (${String(saved.arm)} != ${expected.arm})`);
  if (expected.f6_enabled !== undefined && saved.f6_enabled !== expected.f6_enabled) mismatches.push(`f6_enabled (${String(saved.f6_enabled)} != ${expected.f6_enabled})`);
  if (saved.stream_sha256 !== expected.stream_sha256) mismatches.push(`stream_sha256 (${String(saved.stream_sha256)} != ${expected.stream_sha256})`);
  if (saved.gbrain_pin !== expected.gbrain_pin) mismatches.push(`gbrain_pin (${String(saved.gbrain_pin)} != ${expected.gbrain_pin})`);
  if (saved.gbrain_version !== expected.gbrain_version) mismatches.push(`gbrain_version (${String(saved.gbrain_version)} != ${expected.gbrain_version})`);
  if (saved.product_identity?.package_sha256 !== expected.product_identity.package_sha256) {
    mismatches.push(`product_identity.package_sha256 (${String(saved.product_identity?.package_sha256)} != ${String(expected.product_identity.package_sha256)})`);
  }
  if ((saved.product_identity?.loaded_git_head ?? null) !== (expected.product_identity.loaded_git_head ?? null)) {
    mismatches.push(`product_identity.loaded_git_head (${String(saved.product_identity?.loaded_git_head ?? null)} != ${String(expected.product_identity.loaded_git_head ?? null)})`);
  }
  if (saved.embed_mode !== expected.embed_mode) mismatches.push(`embed_mode (${String(saved.embed_mode)} != ${expected.embed_mode})`);
  if (saved.extractor_kind !== expected.extractor_kind) mismatches.push(`extractor_kind (${String(saved.extractor_kind)} != ${expected.extractor_kind})`);
  if (canonicalPostureJson(saved.f6_posture) !== canonicalPostureJson(expected.f6_posture)) {
    mismatches.push(`f6_posture (${canonicalPostureJson(saved.f6_posture)} != ${canonicalPostureJson(expected.f6_posture)})`);
  }
  if (mismatches.length > 0) {
    throw new Error(`reuseExisting refused: saved ${label} store provenance mismatch: ${mismatches.join('; ')}`);
  }
}

/** Strips dollar cap/spend fields from an F6 build record before public persistence (R79). */
export function scrubF6BuildRecord(raw: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'cap_usd' || k === 'spent_usd' || k === 'extract_cap_usd') continue;
    out[k] = v;
  }
  return out;
}

function toSessionInput(s: BlmCanonicalSession): SessionInput {
  return {
    source_id: s.session_id,
    turns: s.turns.map(t => ({
      role: 'user' as const,
      speaker: t.speaker,
      content: t.text,
    })),
  };
}

const REAL_FACT_PREDICATE = "fact <> 'EXTRACTION_COMPLETE' AND COALESCE(source, '') NOT LIKE '%:terminal:%'";

async function queryTemporalCoverage(engine: any): Promise<F6TemporalCoverage> {
  const [row] = await engine.executeRaw(`
    SELECT
      count(*)::int AS total_facts,
      count(*) FILTER (WHERE expired_at IS NULL)::int AS active_facts,
      count(*) FILTER (WHERE valid_from IS NOT NULL)::int AS with_valid_from,
      count(*) FILTER (WHERE valid_until IS NOT NULL)::int AS with_valid_until,
      count(*) FILTER (WHERE superseded_by IS NOT NULL)::int AS superseded_facts,
      count(*) FILTER (WHERE entity_slug IS NOT NULL)::int AS with_entity_slug
    FROM facts
    WHERE ${REAL_FACT_PREDICATE}
  `);
  const total = Number(row?.total_facts ?? 0);
  const active = Number(row?.active_facts ?? 0);
  const withValidFrom = Number(row?.with_valid_from ?? 0);
  const withValidUntil = Number(row?.with_valid_until ?? 0);
  return {
    total_facts: total,
    active_facts: active,
    with_valid_from: withValidFrom,
    with_valid_until: withValidUntil,
    valid_from_rate: total > 0 ? Number((withValidFrom / total).toFixed(4)) : 0,
    valid_until_rate: total > 0 ? Number((withValidUntil / total).toFixed(4)) : 0,
    superseded_facts: Number(row?.superseded_facts ?? 0),
    with_entity_slug: Number(row?.with_entity_slug ?? 0),
  };
}

function configureContainedGateway(
  gateway: any,
  defaults: { DEFAULT_EMBEDDING_MODEL: string; DEFAULT_EMBEDDING_DIMENSIONS: number },
  opts: { embed: 'hash' | 'real'; providerProxy?: string | null; env?: Record<string, string | undefined>; slotHint: string },
): void {
  const hash = opts.embed === 'hash';
  gateway.__setEmbedTransportForTests(hash
    ? async (p: { values: string[] }) => ({
      embeddings: p.values.map(v => hashEmbed(v, defaults.DEFAULT_EMBEDDING_DIMENSIONS)),
      values: p.values,
      warnings: [],
      usage: { tokens: 0 },
    })
    : null);
  const srcEnv = opts.env ?? process.env;
  if (opts.providerProxy) {
    const proxy = opts.providerProxy.replace(/\/+$/, '');
    const token = srcEnv.SHOOTOUT_CELL_TOKEN || 'dummy-key-the-proxy-replaces';
    const pick = (key: string, suffix: string) => {
      const cur = srcEnv[key]?.trim();
      return cur ? assertUnderProxy(cur, proxy, key) : `${proxy}/${opts.slotHint}/${suffix}`;
    };
    const openaiUrl = pick('OPENAI_BASE_URL', 'openai/v1');
    const anthropicUrl = pick('ANTHROPIC_BASE_URL', 'anthropic');
    const voyageUrl = pick('VOYAGE_BASE_URL', 'voyage/v1');
    const particleUrl = pick('PARTICLE_BASE_URL', 'particle/v1');
    const geminiOpenAiUrl = pick('GEMINI_OPENAI_BASE_URL', 'gemini/v1beta/openai');
    const googleNativeUrl = srcEnv.GOOGLE_GENERATIVE_AI_BASE_URL?.trim()
      ? assertUnderProxy(srcEnv.GOOGLE_GENERATIVE_AI_BASE_URL.trim(), proxy, 'GOOGLE_GENERATIVE_AI_BASE_URL')
      : `${proxy}/${opts.slotHint}/gemini/v1beta`;
    gateway.configureGateway({
      embedding_model: defaults.DEFAULT_EMBEDDING_MODEL,
      embedding_dimensions: defaults.DEFAULT_EMBEDDING_DIMENSIONS,
      env: {
        OPENAI_API_KEY: token,
        ANTHROPIC_API_KEY: token,
        VOYAGE_API_KEY: token,
        PARTICLE_API_KEY: token,
        GEMINI_API_KEY: token,
        GOOGLE_GENERATIVE_AI_API_KEY: token,
        OPENAI_BASE_URL: openaiUrl,
        ANTHROPIC_BASE_URL: anthropicUrl,
        VOYAGE_BASE_URL: voyageUrl,
        PARTICLE_BASE_URL: particleUrl,
        GEMINI_OPENAI_BASE_URL: geminiOpenAiUrl,
        GOOGLE_GENERATIVE_AI_BASE_URL: googleNativeUrl,
      },
      base_urls: { voyage: voyageUrl, openai: openaiUrl, anthropic: anthropicUrl },
    });
    return;
  }
  if (!hash) {
    throw new Error('configureGatewayForS7(embed=real) requires providerProxy (MeteringProxy); refusing unproxied ambient credentials');
  }
  const keyEnv = `${String(defaults.DEFAULT_EMBEDDING_MODEL).split(':')[0]!.toUpperCase()}_API_KEY`;
  gateway.configureGateway({
    embedding_model: defaults.DEFAULT_EMBEDDING_MODEL,
    embedding_dimensions: defaults.DEFAULT_EMBEDDING_DIMENSIONS,
    env: { [keyEnv]: 'hash-embed-transport-no-provider-call' },
  });
}

export interface TrackBSystemHandle {
  arm: 'gbrain-raw' | 'gbrain-f6';
  system: GbrainAgentSystem;
  world_id: string;
  stream_sha256: string;
  entityViewMisses: EntityViewMissEvent[];
  populationReceipt: PopulationReceipt;
  flushReceipt: () => void;
  answerQuestion: (q: BlmQuestion, opts: {
    reader: string;
    replicate?: number;
    effort?: string;
    scripted?: ScriptedModel;
    fetchImpl?: typeof fetch;
  }) => Promise<AgentAnswer>;
  close: () => Promise<void>;
}

export interface BuildTrackBOptions {
  arm: 'gbrain-raw' | 'gbrain-f6';
  world: BlmWorld;
  workDir?: string;
  embed?: 'hash' | 'real';
  /** When true, enforces providerProxy, embed='real', and non-zero round-trip verification. */
  paidMode?: boolean;
  /** When true and workDir already holds a matching built brain + population-receipt.json, reuse without re-ingesting. */
  reuseExisting?: boolean;
  /** Optional path to a pre-extracted T_early brain.pglite dir to clone before ingesting phase='late' sessions (avoids double F6 extraction). */
  seedFromEarlyDb?: string;
  gbrain?: GbrainUnderTest;
  providerProxy?: string | null;
  env?: Record<string, string | undefined>;
  extractCapUsd?: number;
  extractor?: (input: unknown) => Promise<unknown[]>;
  evidenceCapTokens?: number;
  maxTurns?: number;
  verifyRoundTripSample?: number;
  populationReceiptPath?: string;
  receipts?: AttemptReceipts;
}

/**
 * Ingests (or reuses) a canonical BLM world in Track B (gbrain-raw or gbrain-f6) through GbrainAgentSystem,
 * using the verified canonical dual-store page codec and pinned BLM_F6_POSTURE.
 */
export async function buildTrackBSystem(opts: BuildTrackBOptions): Promise<TrackBSystemHandle> {
  assertSafeWorldId(opts.world.world_id);
  const f6 = opts.arm === 'gbrain-f6';
  const extractCapUsd = f6 ? assertValidExtractCapUsd(opts.extractCapUsd, 1, 'buildTrackBSystem.extractCapUsd') : undefined;
  const embed: 'hash' | 'real' = opts.embed ?? (opts.paidMode ? 'real' : 'hash');
  if (opts.paidMode) {
    if (!opts.providerProxy) {
      throw new Error(`buildTrackBSystem(${opts.arm}, paidMode=true) requires providerProxy so all calls route through MeteringProxy`);
    }
    if (embed !== 'real') {
      throw new Error(`buildTrackBSystem(${opts.arm}, paidMode=true) refuses embed=${JSON.stringify(embed)}; use embed='real'`);
    }
  }
  if (!opts.providerProxy && (embed === 'real' || (f6 && !opts.extractor))) {
    throw new Error(`buildTrackBSystem(${opts.arm}) requires providerProxy for real embeddings or live F6 extraction; pass embed='hash' and an explicit extractor for keyless tests`);
  }

  const evidenceCap = opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS;
  const workDir = opts.workDir ?? mkdtempSync(join(tmpdir(), `blm-${opts.arm}-${opts.world.world_id}-`));
  mkdirSync(workDir, { recursive: true });
  const sessionById = new Map(opts.world.sessions.map(s => [s.session_id, s]));
  const streamSha = canonicalStreamSha256(opts.world.sessions);
  const entityViewMisses: EntityViewMissEvent[] = [];
  const receiptPath = opts.populationReceiptPath ?? (opts.workDir ? join(workDir, 'population-receipt.json') : undefined);

  let activeScripted: ScriptedModel | undefined;
  let activeQuestionId = '';

  const system = new GbrainAgentSystem({
    workDir,
    embed,
    gbrain: opts.gbrain,
    providerProxy: opts.providerProxy,
    env: opts.env,
    f6,
    f6Posture: f6 ? BLM_F6_POSTURE : undefined,
    extractCapUsd,
    extractor: opts.extractor,
    recordF6Problems: f6,
    tools: f6 ? BLM_GBRAIN_F6_TOOLS : BLM_GBRAIN_RAW_TOOLS,
    systemPrompt: blmGbrainSystemPrompt(f6, evidenceCap),
    maxTurns: opts.maxTurns ?? BLM_DEFAULT_MAX_TURNS,
    renderPage: (s, _eventTime) => {
      const canonical = sessionById.get(s.source_id);
      if (!canonical) throw new Error(`unknown BLM session ${s.source_id}`);
      return renderBlmGbrainPage(canonical);
    },
    submitTool: BLM_SUBMIT_TOOL,
    structuredResult: run => parseBlmSubmission(run.final as Record<string, unknown> | undefined),
    wrapUpTurn: true,
    promptCachePrefix: `blm:${opts.world.world_id}:${opts.arm}:${streamSha.slice(0, 16)}`,
    // Only inject fetchImpl when explicitly supplied; otherwise let GbrainAgentSystem enforce containedProxiedFetch!
    ...(opts.paidMode ? {} : {}),
    wrapArm: (baseArm, slugs) => {
      const metered = createMeteredArm(baseArm, {
        capTokens: evidenceCap,
        slugToSession: slugs,
        onEntityViewMiss: (tool, args) => {
          entityViewMisses.push({ question_id: activeQuestionId, tool, args });
        },
      });
      return {
        arm: metered.arm,
        deliveryTrace: () => [...metered.trace],
        onToolEvent: metered.onToolEvent,
      };
    },
  });
  if (opts.receipts) {
    (system as any).receipts = opts.receipts;
  }

  const gut = opts.gbrain ?? resolveGbrainUnderTest(null);
  const expectedProvenance = resolveTrackBProvenance({
    world_id: opts.world.world_id,
    stream_sha256: streamSha,
    gut,
    embed_mode: embed,
    f6,
    hasCustomExtractor: Boolean(opts.extractor),
  });
  const dbPath = join(workDir, opts.world.world_id, 'brain.pglite');
  let populationReceipt: PopulationReceipt;

  if (opts.reuseExisting && existsSync(dbPath)) {
    if (!receiptPath || !existsSync(receiptPath)) {
      throw new Error(`reuseExisting refused: existing ${opts.arm} store at ${dbPath} is missing population-receipt.json (delete the incomplete directory or rebuild fresh)`);
    }
    const saved = JSON.parse(readFileSync(receiptPath, 'utf8')) as PopulationReceipt;
    assertTrackBProvenanceMatches(opts.arm, saved, {
      ...expectedProvenance,
      arm: opts.arm,
      f6_enabled: f6,
    });
    const slugMap = new Map<string, string>(opts.world.sessions.map(s => [blmSessionSlug(s.session_id), s.session_id]));
    (system as any).sources.set(opts.world.world_id, slugMap);
    populationReceipt = {
      ...saved,
      entity_view_misses: entityViewMisses,
      entity_view_miss_count: entityViewMisses.length,
    };
  } else {
    if (f6 && opts.seedFromEarlyDb && existsSync(opts.seedFromEarlyDb)) {
      const nsDir = assertPathContained(workDir, join(workDir, opts.world.world_id));
      rmSync(nsDir, { recursive: true, force: true });
      mkdirSync(nsDir, { recursive: true });
      cpSync(opts.seedFromEarlyDb, dbPath, { recursive: true });
      const slugMap = new Map<string, string>();
      for (const s of opts.world.sessions) {
        if (s.phase === 'early') slugMap.set(blmSessionSlug(s.session_id), s.session_id);
      }
      (system as any).sources.set(opts.world.world_id, slugMap);
      for (const s of opts.world.sessions) {
        if (s.phase === 'late') {
          await system.ingestSession(opts.world.world_id, toSessionInput(s), s.turns[0]?.ts ?? `${s.date}T00:00:00Z`);
        }
      }
    } else {
      await system.reset(opts.world.world_id);
      for (const s of opts.world.sessions) {
        await system.ingestSession(opts.world.world_id, toSessionInput(s), s.turns[0]?.ts ?? `${s.date}T00:00:00Z`);
      }
    }
    const finish = await system.finishIngest(opts.world.world_id);
    const engine = await (system as any).brain(opts.world.world_id);

    // Lossless round-trip + segment-eligibility verification on sampled sessions.
    const defaultSample = opts.paidMode ? Math.min(30, opts.world.sessions.length) : 0;
    const sampleCount = opts.verifyRoundTripSample ?? defaultSample;
    let rt: RoundTripVerification | null = null;
    if (sampleCount > 0) {
      const gut = opts.gbrain ?? resolveGbrainUnderTest(null);
      const [parseMod, winMod, dispMod, srvMod] = await Promise.all([
        importGbrain<any>(gut, 'src/core/conversation-parser/parse.ts'),
        importGbrain<any>(gut, 'src/core/facts/conversation-windows.ts'),
        importGbrain<any>(gut, 'src/mcp/dispatch.ts'),
        importGbrain<any>(gut, 'src/mcp/server.ts'),
      ]);
      const sampleSessions = opts.world.sessions.slice(0, Math.min(sampleCount, opts.world.sessions.length));
      rt = await verifyGbrainRoundTrip({
        engine,
        parseConversation: parseMod.parseConversation,
        splitIntoSegments: winMod.splitIntoSegments,
        dispatchToolCall: dispMod.dispatchToolCall,
        dispatchOpts: {
          remote: true,
          admissionOrigin: 'interactive',
          transport: 'stdio',
          inboundFrameBytes: srvMod.MCP_STDIO_MAX_MESSAGE_BYTES,
          takesHoldersAllowList: ['world'],
          sourceId: 'default',
          surface: 'full',
          allowedOps: new Set(['get_page']),
          config: { engine: 'pglite', database_path: dbPath },
          logger: { debug() {}, info() {}, warn() {}, error() {} },
        },
        sessions: sampleSessions,
      });
    }

    const temporalCoverage = f6 ? await queryTemporalCoverage(engine) : null;
    const f6BuildRaw = (finish.raw as Record<string, unknown> | undefined)?.f6_build as Record<string, unknown> | undefined;
    populationReceipt = {
      schema_version: 'blm-population-receipt/v5',
      ...expectedProvenance,
      arm: opts.arm,
      f6_enabled: f6,
      sessions_ingested: opts.world.sessions.length,
      early_sessions: opts.world.sessions.filter(s => s.phase === 'early').length,
      late_sessions: opts.world.sessions.filter(s => s.phase === 'late').length,
      segment_verification: {
        checked: rt !== null,
        ok: rt ? rt.ok : true,
        total_turns: rt?.total_turns ?? 0,
        eligible_turns: rt?.eligible_turns ?? 0,
        dropped_turns: rt?.dropped_turns ?? 0,
        dropped_turn_share: rt?.dropped_turn_share ?? 0,
      },
      f6_totals: scrubF6BuildRecord(f6BuildRaw),
      temporal_coverage: temporalCoverage,
      entity_view_miss_count: entityViewMisses.length,
      entity_view_misses: entityViewMisses,
    };
    if (receiptPath) {
      writeFileSync(receiptPath, JSON.stringify(populationReceipt, null, 2) + '\n');
    }
  }

  const flushReceipt = () => {
    populationReceipt.entity_view_miss_count = entityViewMisses.length;
    populationReceipt.entity_view_misses = [...entityViewMisses];
    if (receiptPath) {
      writeFileSync(receiptPath, JSON.stringify(populationReceipt, null, 2) + '\n');
    }
  };

  return {
    arm: opts.arm,
    system,
    world_id: opts.world.world_id,
    stream_sha256: streamSha,
    entityViewMisses,
    populationReceipt,
    flushReceipt,
    answerQuestion: async (q, aOpts) => {
      if (!aOpts.scripted && !opts.providerProxy && !aOpts.fetchImpl) {
        throw new Error(`Track B (${opts.arm}) answerQuestion requires providerProxy for live readers; pass scripted or fetchImpl for keyless tests`);
      }
      activeQuestionId = q.question_id;
      activeScripted = aOpts.scripted;
      const pubQ: PublicQuestion = { text: q.prompt, query_time: q.query_time };
      const ansOpts: AnswerOptions = {
        reader: aOpts.reader,
        replicate: aOpts.replicate ?? 0,
        answer_id: `${q.question_id}:${opts.arm}:${aOpts.reader}`,
      };
      const bareModel = aOpts.reader.includes(':') ? aOpts.reader.slice(aOpts.reader.indexOf(':') + 1) : aOpts.reader;
      const prevOpts = (system as any).opts;
      const savedScripted = prevOpts.scripted;
      const savedFetch = prevOpts.fetchImpl;
      const savedMaxOut = prevOpts.maxOutputTokens;
      const savedEffort = prevOpts.effort;
      prevOpts.scripted = aOpts.scripted ? () => activeScripted! : undefined;
      prevOpts.fetchImpl = aOpts.fetchImpl;
      prevOpts.maxOutputTokens = aOpts.scripted ? undefined : effectiveMaxOutputTokens(bareModel);
      prevOpts.effort = aOpts.effort ?? FILE_AGENT_EFFORT;
      try {
        return await system.answer(opts.world.world_id, pubQ, ansOpts);
      } finally {
        prevOpts.scripted = savedScripted;
        prevOpts.fetchImpl = savedFetch;
        prevOpts.maxOutputTokens = savedMaxOut;
        prevOpts.effort = savedEffort;
      }
    },
    close: async () => {
      flushReceipt();
      await system.close();
      if (!opts.workDir && existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

export interface S7StaleCloneResult {
  early_dir: string;
  stale_clone_dir: string;
  early_db_path: string;
  stale_db_path: string;
  early_session_count: number;
  late_session_count: number;
  early_facts_count: number;
  /** Early pages gbrain left unfinished because the extraction model declined every window (recorded, not fatal). */
  early_pages_declined: string[];
  /** Early windows the extraction model declined (refusal or content filter), read or not. */
  early_windows_declined: number;
  stale_facts_count: number;
  late_pages_searchable: boolean;
  late_facts_extracted: number;
  temporal_coverage: F6TemporalCoverage;
  entityViewMisses: EntityViewMissEvent[];
  answerQuestion: (q: BlmQuestion, opts: {
    reader: string;
    replicate?: number;
    effort?: string;
    scripted?: ScriptedModel;
    fetchImpl?: typeof fetch;
    providerProxy?: string | null;
    env?: Record<string, string | undefined>;
    receipts?: AttemptReceipts;
  }) => Promise<AgentAnswer>;
  close: () => Promise<void>;
  cleanup: () => void;
}

/**
 * Two-stage PGLite mkdtempSync clone protocol for S7 Stale-View Lag (Plan v5 Section 4.4):
 *   1. Stage 1: build T_early (first 80% of sessions) with F6 extraction + safe-chunks in a
 *      fresh on-disk PGLite directory (NEVER :memory:), then disconnect.
 *   2. Stage 2: filesystem-clone the PGLite directory into a second on-disk directory,
 *      import the remaining 20% (phase='late') sessions via importFromContent, and run ONLY
 *      safe-chunks repair + embeddings (ZERO F6 extraction), proving fresh pages are searchable
 *      while F6 facts stay strictly frozen at T_early.
 *   3. Exposes answerQuestion() routed through the exact same MeteringProxy + containedProxiedFetch
 *      + BLM_GBRAIN_F6_TOOLS + BLM_SUBMIT_TOOL loop against the cloned stale PGLite brain.
 */
export async function buildS7StaleCloneBrain(opts: {
  world: BlmWorld;
  workDir?: string;
  reuseExisting?: boolean;
  gbrain?: GbrainUnderTest;
  embed?: 'hash' | 'real';
  providerProxy?: string | null;
  env?: Record<string, string | undefined>;
  extractCapUsd?: number;
  evidenceCapTokens?: number;
  maxTurns?: number;
  extractor?: (input: unknown) => Promise<unknown[]>;
}): Promise<S7StaleCloneResult> {
  assertSafeWorldId(opts.world.world_id);
  const extractCapUsd = assertValidExtractCapUsd(opts.extractCapUsd, 3, 'buildS7StaleCloneBrain.extractCapUsd');
  const gut = opts.gbrain ?? resolveGbrainUnderTest(null);
  const embed: 'hash' | 'real' = opts.embed ?? 'hash';
  if (embed === 'real' && !opts.providerProxy) {
    throw new Error('buildS7StaleCloneBrain(embed=real) requires providerProxy (MeteringProxy); refusing unproxied real transport');
  }
  if (!opts.providerProxy && !opts.extractor) {
    throw new Error('buildS7StaleCloneBrain requires providerProxy for live F6 extraction; pass an explicit extractor for keyless tests');
  }
  const [defaults, gateway, pg, imp, extractMod, repairCore, safeChunks, disp, defs, manifest, srv] = await Promise.all([
    importGbrain<any>(gut, 'src/core/ai/defaults.ts'),
    importGbrain<any>(gut, 'src/core/ai/gateway.ts'),
    importGbrain<any>(gut, 'src/core/pglite-engine.ts'),
    importGbrain<any>(gut, 'src/core/import-file.ts'),
    importGbrain<any>(gut, 'src/commands/extract-conversation-facts.ts'),
    importGbrain<any>(gut, 'src/core/repair/core.ts'),
    importGbrain<any>(gut, 'src/core/repair/safe-chunks.ts'),
    importGbrain<any>(gut, 'src/mcp/dispatch.ts'),
    importGbrain<any>(gut, 'src/mcp/tool-defs.ts'),
    importGbrain<any>(gut, 'src/core/operation-manifest.generated.ts'),
    importGbrain<any>(gut, 'src/mcp/server.ts'),
  ]);

  configureContainedGateway(gateway, defaults, {
    embed,
    providerProxy: opts.providerProxy,
    env: opts.env,
    slotHint: 'gbrain-defaults',
  });

  const owned = !opts.workDir;
  const earlyDir = opts.workDir ? join(opts.workDir, 'early') : mkdtempSync(join(tmpdir(), `blm-s7-early-${opts.world.world_id}-`));
  const staleDir = opts.workDir ? join(opts.workDir, 'stale') : mkdtempSync(join(tmpdir(), `blm-s7-stale-${opts.world.world_id}-`));
  const earlyDb = join(earlyDir, 'brain.pglite');
  const staleDb = join(staleDir, 'brain.pglite');
  const metaPath = opts.workDir ? join(opts.workDir, 's7-clone-meta.json') : null;
  const streamSha = canonicalStreamSha256(opts.world.sessions);
  const earlySessions = opts.world.sessions.filter(s => s.phase === 'early');
  const lateSessions = opts.world.sessions.filter(s => s.phase === 'late');
  const silent = { debug() {}, info() {}, warn() {}, error() {} };
  const hash = embed === 'hash';

  let earlyFactsCount = 0;
  let earlyPagesDeclined: string[] = [];
  let earlyWindowsDeclined = 0;
  let staleFactsCount = 0;
  let latePagesSearchable = false;
  let lateFactsExtracted = 0;
  let temporalCoverage: F6TemporalCoverage = {
    total_facts: 0,
    active_facts: 0,
    with_valid_from: 0,
    with_valid_until: 0,
    valid_from_rate: 0,
    valid_until_rate: 0,
    superseded_facts: 0,
    with_entity_slug: 0,
  };

  const expectedS7Provenance = resolveTrackBProvenance({
    world_id: opts.world.world_id,
    stream_sha256: streamSha,
    gut,
    embed_mode: embed,
    f6: true,
    hasCustomExtractor: Boolean(opts.extractor),
  });

  if (opts.reuseExisting && existsSync(staleDb)) {
    if (!metaPath || !existsSync(metaPath)) {
      throw new Error(`buildS7StaleCloneBrain reuseExisting refused: existing stale clone at ${staleDb} is missing s7-clone-meta.json`);
    }
    const saved = JSON.parse(readFileSync(metaPath, 'utf8')) as Partial<TrackBStoreProvenance> & {
      early_facts_count: number;
      early_pages_declined?: string[];
      early_windows_declined?: number;
      stale_facts_count: number;
      late_pages_searchable: boolean;
      late_facts_extracted: number;
      temporal_coverage: F6TemporalCoverage;
    };
    assertTrackBProvenanceMatches('gbrain-f6-s7-stale', saved, expectedS7Provenance);
    if (!(Number(saved.early_facts_count ?? 0) > 0)) {
      throw new Error(`buildS7StaleCloneBrain reuseExisting refused: saved early_facts_count=${String(saved.early_facts_count)} must be > 0`);
    }
    earlyFactsCount = saved.early_facts_count;
    earlyPagesDeclined = saved.early_pages_declined ?? [];
    earlyWindowsDeclined = saved.early_windows_declined ?? 0;
    staleFactsCount = saved.stale_facts_count;
    latePagesSearchable = saved.late_pages_searchable;
    lateFactsExtracted = saved.late_facts_extracted;
    temporalCoverage = saved.temporal_coverage;
  } else {
    mkdirSync(earlyDir, { recursive: true });
    rmSync(earlyDb, { recursive: true, force: true });
    // Stage 1: Build T_early F6 brain on disk.
    const engine1 = new pg.PGLiteEngine();
    await engine1.connect({ database_path: earlyDb });
    try {
      await engine1.initSchema();
      if (hash) await engine1.setConfig('search.reranker.enabled', 'false');
      for (const [k, v] of Object.entries(BLM_F6_POSTURE)) await engine1.setConfig(k, v);
      for (const s of earlySessions) {
        await imp.importFromContent(engine1, blmSessionSlug(s.session_id), renderBlmGbrainPage(s), {});
      }
      const extractRes = await extractMod.runExtractConversationFactsCore(engine1, {
        sourceId: 'default',
        maxCostUsd: extractCapUsd,
        sleepMs: 0,
        workers: 1,
        ...(opts.extractor ? { extractor: opts.extractor } : {}),
      });
      const extractStatus = extractRes?.status
        ?? (typeof extractMod.extractRunStatus === 'function' ? extractMod.extractRunStatus(extractRes) : 'unknown');
      const failedPages: Array<{ slug?: string; error?: string }> = Array.isArray(extractRes?.failed_pages) ? extractRes.failed_pages : [];
      const budgetFailureRe = /\b402\b|budget|mpw_budget_refused|cap exceeded/i;
      if (extractRes?.budget_exhausted || failedPages.some(p => budgetFailureRe.test(String(p?.error ?? '')))) {
        throw new BudgetExceededError(
          `S7 early F6 extraction stopped on budget (status=${String(extractStatus)}, pages_failed=${Number(extractRes?.pages_failed ?? failedPages.length)})`,
        );
      }
      const safetyFailed = failedPages.filter(p => p.slug && ['refusal', 'content_filter'].includes(failedPageReason(String(p.error ?? ''))));
      earlyPagesDeclined = safetyFailed.map(p => String(p.slug));
      earlyWindowsDeclined = Number(extractRes?.windows_declined ?? 0);
      const otherFailed = failedPages.filter(p => !safetyFailed.includes(p));
      const onlySafetyFailures = safetyFailed.length > 0 && otherFailed.length === 0 && Number(extractRes?.pages_failed ?? 0) === safetyFailed.length;
      const problemList: string[] = [];
      if (extractStatus !== 'ok' && !(onlySafetyFailures && extractStatus === 'partial')) problemList.push(`status=${String(extractStatus)}`);
      for (const key of ['pages_failed', 'pages_pending', 'pages_blocked', 'pages_detection_ambiguous', 'pages_skipped_too_large', 'pages_skipped_unparsed', 'pages_lock_skipped'] as const) {
        const n = Number(extractRes?.[key] ?? 0);
        if (n > 0 && !(key === 'pages_failed' && onlySafetyFailures)) problemList.push(`${key}=${n}`);
      }
      if (Array.isArray(extractRes?.no_pricing_models) && extractRes.no_pricing_models.length > 0) {
        problemList.push(`no_pricing_models=${JSON.stringify(extractRes.no_pricing_models)}`);
      }
      if (extractRes?.budget_reason === 'no_pricing') {
        problemList.push(`unpriced extraction model ${String(extractRes.budget_model ?? 'unknown')}`);
      }
      for (const p of otherFailed) problemList.push(`failed ${String(p.slug ?? '?')}: ${String(p.error ?? 'unknown')}`);
      if (Array.isArray(extractRes?.unparsed_pages) && extractRes.unparsed_pages.length > 0) {
        for (const p of extractRes.unparsed_pages) problemList.push(`unparsed ${String(p.slug ?? '?')}: ${String(p.cause ?? 'unknown')}`);
      }
      if (problemList.length > 0) {
        throw new Error(`S7 early F6 extraction incomplete/failed: ${problemList.join('; ')}`);
      }

      const scope1 = await repairCore.resolveRepairScope(engine1, 'default');
      const repairCtx1 = { engine: engine1, config: { engine: 'pglite', database_path: earlyDb }, logger: silent };
      const rep1 = await repairCore.runRepair(repairCtx1, safeChunks.safeChunksRepair, scope1, { apply: true, embed: true });
      if (rep1?.stopped || (Array.isArray(rep1?.failed) && rep1.failed.length > 0) || rep1?.complete === false) {
        throw new Error(`S7 Stage-1 safe-chunks repair incomplete: ${JSON.stringify(rep1?.stopped ?? rep1?.failed ?? 'incomplete').slice(0, 200)}`);
      }
      const [earlyCountRow] = await engine1.executeRaw(`SELECT count(*)::int AS n FROM facts WHERE expired_at IS NULL AND ${REAL_FACT_PREDICATE}`);
      earlyFactsCount = Number(earlyCountRow?.n ?? 0);
      if (!(earlyFactsCount > 0)) {
        throw new Error('S7 early F6 extraction produced 0 active facts (early_facts_count must be > 0 for valid S7 stale-index isolation)');
      }
    } finally {
      await engine1.disconnect().catch(() => {});
    }

    // Stage 2: Filesystem clone T_early PGLite dir, ingest ONLY late sessions + safe-chunks (ZERO F6 extraction).
    mkdirSync(staleDir, { recursive: true });
    rmSync(staleDb, { recursive: true, force: true });
    cpSync(earlyDb, staleDb, { recursive: true });

    const engine2 = new pg.PGLiteEngine();
    await engine2.connect({ database_path: staleDb });
    try {
      for (const s of lateSessions) {
        await imp.importFromContent(engine2, blmSessionSlug(s.session_id), renderBlmGbrainPage(s), {});
      }
      const scope2 = await repairCore.resolveRepairScope(engine2, 'default');
      const repairCtx2 = { engine: engine2, config: { engine: 'pglite', database_path: staleDb }, logger: silent };
      const rep2 = await repairCore.runRepair(repairCtx2, safeChunks.safeChunksRepair, scope2, { apply: true, embed: true });
      if (rep2?.stopped || (Array.isArray(rep2?.failed) && rep2.failed.length > 0) || rep2?.complete === false) {
        throw new Error(`S7 Stage-2 safe-chunks repair incomplete: ${JSON.stringify(rep2?.stopped ?? rep2?.failed ?? 'incomplete').slice(0, 200)}`);
      }

      const [staleCountRow] = await engine2.executeRaw(`SELECT count(*)::int AS n FROM facts WHERE expired_at IS NULL AND ${REAL_FACT_PREDICATE}`);
      staleFactsCount = Number(staleCountRow?.n ?? 0);
      const lateSlugs = lateSessions.map(s => blmSessionSlug(s.session_id));
      const [lateFactRow] = lateSlugs.length
        ? await engine2.executeRaw(`SELECT count(*)::int AS n FROM facts WHERE source_markdown_slug = ANY($1::text[]) AND ${REAL_FACT_PREDICATE}`, [lateSlugs])
        : [{ n: 0 }];
      lateFactsExtracted = Number(lateFactRow?.n ?? 0);
      temporalCoverage = await queryTemporalCoverage(engine2);

      // Verify a late S7 session is searchable through gbrain's remote search tool under requireSafeChunks.
      const s7Q = opts.world.questions.find(q => q.stratum === 'S7');
      const probeQuery = s7Q ? String(s7Q.canonical_answer ?? s7Q.primary_entity ?? 'cold-chain') : (lateSessions[0]?.title ?? 'ops');
      const searchRes = await disp.dispatchToolCall(engine2, 'search', { query: probeQuery, limit: 10 }, {
        remote: true,
        admissionOrigin: 'interactive',
        transport: 'stdio',
        inboundFrameBytes: srv.MCP_STDIO_MAX_MESSAGE_BYTES,
        takesHoldersAllowList: ['world'],
        sourceId: 'default',
        surface: 'full',
        allowedOps: new Set(['search']),
        config: { engine: 'pglite', database_path: staleDb },
        logger: silent,
      });
      const searchText = (searchRes.content ?? []).map((c: any) => String(c.text ?? '')).join('\n');
      latePagesSearchable = !searchRes.isError && lateSlugs.some(slug => searchText.includes(slug));
    } finally {
      await engine2.disconnect().catch(() => {});
    }

    if (metaPath) {
      writeFileSync(metaPath, JSON.stringify({
        ...expectedS7Provenance,
        early_facts_count: earlyFactsCount,
        early_pages_declined: earlyPagesDeclined,
        early_windows_declined: earlyWindowsDeclined,
        stale_facts_count: staleFactsCount,
        late_pages_searchable: latePagesSearchable,
        late_facts_extracted: lateFactsExtracted,
        temporal_coverage: temporalCoverage,
      }, null, 2) + '\n');
    }
  }

  const tools = defs.buildToolDefs(
    manifest.OPERATION_MANIFEST.filter((o: { name: string }) => (BLM_GBRAIN_F6_TOOLS as readonly string[]).includes(o.name)),
    { strictParams: false },
  );
  const slugToSession = new Map<string, string>(opts.world.sessions.map(s => [blmSessionSlug(s.session_id), s.session_id]));
  const entityViewMisses: EntityViewMissEvent[] = [];
  const evidenceCap = opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS;
  const maxTurns = opts.maxTurns ?? BLM_DEFAULT_MAX_TURNS;

  let openEngine: any = null;
  const ensureEngine = async () => {
    if (openEngine) return openEngine;
    openEngine = new pg.PGLiteEngine();
    await openEngine.connect({ database_path: staleDb });
    return openEngine;
  };

  return {
    early_dir: earlyDir,
    stale_clone_dir: staleDir,
    early_db_path: earlyDb,
    stale_db_path: staleDb,
    early_session_count: earlySessions.length,
    late_session_count: lateSessions.length,
    early_facts_count: earlyFactsCount,
    early_pages_declined: earlyPagesDeclined,
    early_windows_declined: earlyWindowsDeclined,
    stale_facts_count: staleFactsCount,
    late_pages_searchable: latePagesSearchable,
    late_facts_extracted: lateFactsExtracted,
    temporal_coverage: temporalCoverage,
    entityViewMisses,
    answerQuestion: async (q, aOpts) => {
      const engine = await ensureEngine();
      const proxy = aOpts.providerProxy ?? opts.providerProxy;
      const srcEnv = aOpts.env ?? opts.env ?? process.env;
      configureContainedGateway(gateway, defaults, {
        embed,
        providerProxy: proxy,
        env: srcEnv,
        slotHint: 'agent',
      });
      const dispatch = {
        remote: true,
        admissionOrigin: 'interactive',
        transport: 'stdio',
        inboundFrameBytes: srv.MCP_STDIO_MAX_MESSAGE_BYTES,
        takesHoldersAllowList: ['world'],
        sourceId: 'default',
        surface: 'full',
        allowedOps: new Set<string>(BLM_GBRAIN_F6_TOOLS),
        config: { engine: 'pglite', database_path: staleDb },
        logger: silent,
      };
      const baseArm = await mcpToolArm('gbrain', {
        listTools: async () => tools,
        callTool: (name, args) => {
          configureContainedGateway(gateway, defaults, { embed, providerProxy: proxy, env: srcEnv, slotHint: 'agent' });
          const effective = name === 'query' && args.token_budget === undefined
            ? { ...args, token_budget: 5500 }
            : args;
          return disp.dispatchToolCall(engine, name, effective, dispatch);
        },
      }, [...BLM_GBRAIN_F6_TOOLS]);
      const metered = createMeteredArm(baseArm, {
        capTokens: evidenceCap,
        slugToSession,
        onEntityViewMiss: (tool, args) => {
          entityViewMisses.push({ question_id: q.question_id, tool, args });
        },
      });
      if (!aOpts.scripted && !proxy && !aOpts.fetchImpl) {
        throw new Error('S7 stale clone answerQuestion requires providerProxy for live readers; pass scripted or fetchImpl for keyless tests');
      }
      const resolvedFetch = proxy
        ? containedProxiedFetch(proxy, srcEnv, aOpts.fetchImpl)
        : (aOpts.fetchImpl ?? proxiedFetch(srcEnv));
      const bareModel = aOpts.reader.includes(':') ? aOpts.reader.slice(aOpts.reader.indexOf(':') + 1) : aOpts.reader;
      const pubQ: PublicQuestion = { text: q.prompt, query_time: q.query_time };
      const ansOpts: AnswerOptions = {
        reader: aOpts.reader,
        replicate: aOpts.replicate ?? 0,
        answer_id: `${q.question_id}:gbrain-f6-s7-stale:${aOpts.reader}`,
      };
      return answerWithArm(opts.world.world_id, pubQ, ansOpts, {
        arm: metered.arm,
        system: blmGbrainSystemPrompt(true, evidenceCap),
        maxTurns,
        effort: aOpts.effort ?? FILE_AGENT_EFFORT,
        fetchImpl: resolvedFetch,
        scripted: aOpts.scripted,
        receipts: aOpts.receipts ?? new AttemptReceipts(join(staleDir, 's7-attempts.ndjson'), 'blm-s7-stale'),
        submitTool: BLM_SUBMIT_TOOL,
        structuredResult: run => parseBlmSubmission(run.final as Record<string, unknown> | undefined),
        onToolEvent: metered.onToolEvent,
        deliveryTrace: () => [...metered.trace],
        maxOutputTokens: aOpts.scripted ? undefined : effectiveMaxOutputTokens(bareModel),
        promptCachePrefix: `blm:${opts.world.world_id}:gbrain-f6-s7-stale:${streamSha.slice(0, 16)}`,
        wrapUpTurn: true,
        opened: run => {
          const opened: string[] = [];
          for (const t of run.tools) {
            if (t.name !== 'get_page' || t.error) continue;
            const src = slugToSession.get(/"slug":"([^"]+)"/.exec(t.result)?.[1] ?? String(t.args.slug ?? ''));
            if (src && !opened.includes(src)) opened.push(src);
          }
          return opened;
        },
      });
    },
    close: async () => {
      if (openEngine) {
        const eng = openEngine;
        openEngine = null;
        await eng.disconnect().catch(() => {});
      }
    },
    cleanup: () => {
      if (openEngine) {
        const eng = openEngine;
        openEngine = null;
        void eng.disconnect().catch(() => {});
      }
      if (owned) {
        rmSync(earlyDir, { recursive: true, force: true });
        rmSync(staleDir, { recursive: true, force: true });
      }
    },
  };
}
