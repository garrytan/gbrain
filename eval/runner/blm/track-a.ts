/**
 * Track A controlled architecture ladder for bitter-lesson-memory (Plan v5 Section 4.2).
 *
 * Physically isolated stores and strictly matched harness contracts across all 7 Track A arms:
 *   1. baseline-none          No store, no retrieval tools, maxTurns = 2, submit_answer only.
 *   2. baseline-full-context  Full canonical world in system prefix, maxTurns = 2, submit_answer only.
 *   3. L2-sql                 Faithful Hatchery raw-log baseline: immutable raw.db (sessions, turns,
 *                             turns_fts FTS5) with 4 tools: sql_query, fts_search, get_session, list_sessions.
 *   4. L2-hybrid              L2-sql + semantic_search over fixed 400-token sliding chunks with RRF fusion
 *                             (pluggable dense embedder; deterministic hash-cosine in keyless mode; zero views).
 *   5. L1-no-L2               Isolated l1.db ONLY (l1_search, l1_list_sessions, l1_entity_lookup, l1_claims);
 *                             ZERO raw-log tools and ZERO pointers.
 *   6. L1+L2-pointers         Exact L1-no-L2 + ONE tool open_pointer(session_id, center_seq, radius=2)
 *                             capped at 1,200 tokens/call (NO independent raw search).
 *   7. L1+L2-full             l1.db tools + open_pointer + full L2-hybrid raw-log search tools.
 *
 * Every arm runs through file-agent.ts answerWithArm with:
 *   - MAX_EVIDENCE_TOKENS = 60,000 normalized content-payload metering
 *   - maxTurns = 40 + symmetric tool_choice: 'auto' wrap-up turn (maxTurns = 2 on single-turn baselines)
 *   - Math.max(8192, provider.output_floor) output tokens
 *   - Shared-prefix-only prompt_cache_key (excluding per-question user text).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BudgetExceededError } from '../budget-ledger.ts';
import { effectiveMaxOutputTokens, type Arm, type ScriptedModel, type ToolSpec } from '../cat40/loop.ts';
import { hashEmbed } from '../memory-qa/run-systems.ts';
import { AttemptReceipts, answerWithArm, FILE_AGENT_EFFORT, proxiedFetch, type AgentAnswer, type AnswerOptions } from '../systems/file-agent.ts';
import { assertUnderProxy, containedProxiedFetch } from '../systems/gbrain-agent.ts';
import type { PublicQuestion } from '../systems/types.ts';
import { buildRawSqliteDb, canonicalStreamSha256, renderFullContextArchive } from './codec.ts';
import { createMeteredArm, estimateBlmTokens, truncateToEvidenceBudget } from './evidence-meter.ts';
import { buildL1Database, scriptedL1Extractor, type L1BudgetPct, type L1BuildReceipt, type L1WindowExtractor } from './l1-builder.ts';
import { formatBlmSqlResult, openBlmSqliteReadOnly, runBlmSql } from './sql-contract.ts';
import {
  BLM_BASELINE_MAX_TURNS,
  BLM_DEFAULT_MAX_TURNS,
  BLM_MAX_EVIDENCE_TOKENS,
  BLM_POINTER_MAX_TOKENS,
  BLM_SUBMIT_TOOL,
  assertSafeWorldId,
  blmEventId,
  parseBlmSubmission,
  type BlmArmId,
  type BlmCanonicalSession,
  type BlmQuestion,
  type BlmWorld,
} from './types.ts';

export type BlmEmbedder = (texts: readonly string[]) => Promise<number[][]>;

/** Default deterministic keyless embedder (hash vectors, zero network calls). */
export const keylessHashEmbedder: BlmEmbedder = async texts => texts.map(t => hashEmbed(t, 256));

export interface VoyageEmbedderOptions {
  model?: string;
  env?: Record<string, string | undefined>;
  providerProxy?: string | null;
  fetchImpl?: typeof fetch;
  batchSize?: number;
  inputType?: 'document' | 'query';
  maxRetries?: number;
}

/**
 * Live Voyage dense embedder (default voyage-4, matching gbrain v0.60.797.0).
 * Routes strictly through VOYAGE_BASE_URL + containedProxiedFetch when providerProxy is set
 * and stops immediately on HTTP 402 budget refusals.
 */
export type BlmReranker = (query: string, documents: readonly string[], topK: number) => Promise<number[]>;

export interface VoyageRerankerOptions {
  model?: string;
  env?: Record<string, string | undefined>;
  providerProxy?: string | null;
  fetchImpl?: typeof fetch;
  maxRetries?: number;
}

/**
 * Live Voyage reranker (default rerank-3-lite, matching gbrain v0.60.797.0).
 * Fail-closed: requires providerProxy (MeteringProxy) for live calls, or explicit fetchImpl in keyless unit tests.
 */
export function createVoyageReranker(opts: VoyageRerankerOptions = {}): BlmReranker {
  const model = (opts.model ?? 'rerank-3-lite').replace(/^voyage:/, '');
  const srcEnv = opts.env ?? process.env;
  const maxRetries = opts.maxRetries ?? 3;
  if (!opts.providerProxy && !opts.fetchImpl) {
    throw new Error('createVoyageReranker requires providerProxy (MeteringProxy) for live Voyage calls; pass fetchImpl only for keyless unit tests');
  }
  const rawBase = srcEnv.VOYAGE_BASE_URL?.trim()?.replace(/\/+$/, '');
  const apiKey = srcEnv.VOYAGE_API_KEY ?? srcEnv.SHOOTOUT_CELL_TOKEN ?? '';
  if (!apiKey) {
    throw new Error('createVoyageReranker requires VOYAGE_API_KEY (or proxy token) in env');
  }
  const baseUrl = opts.providerProxy
    ? (rawBase ? assertUnderProxy(rawBase, opts.providerProxy, 'VOYAGE_BASE_URL') : `${opts.providerProxy.replace(/\/+$/, '')}/voyage/v1`)
    : (rawBase || 'https://api.voyageai.com/v1');
  const fetcher = opts.providerProxy
    ? containedProxiedFetch(opts.providerProxy, srcEnv, opts.fetchImpl)
    : opts.fetchImpl!;

  return async (query, documents, topK) => {
    if (!documents.length) return [];
    const k = Math.max(1, Math.min(documents.length, topK));
    let lastErr: Error | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetcher(`${baseUrl}/rerank`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          query,
          documents: [...documents],
          top_k: k,
        }),
      });
      const rawText = await res.text();
      if (res.status === 402 || rawText.includes('mpw_budget_refused')) {
        throw new BudgetExceededError(`budget: Voyage reranker refused (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
      }
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`Voyage reranker transient HTTP ${res.status}: ${rawText.slice(0, 300)}`);
        if (attempt < maxRetries) {
          await Bun.sleep(Math.min(10_000, 500 * 2 ** attempt));
          continue;
        }
        throw lastErr;
      }
      if (!res.ok) {
        throw new Error(`Voyage reranker failed (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
      }
      const parsed = JSON.parse(rawText) as { data?: Array<{ index: number; relevance_score?: number }> };
      const ranked = [...(parsed.data ?? [])]
        .sort((a, b) => Number(b.relevance_score ?? 0) - Number(a.relevance_score ?? 0))
        .map(d => d.index)
        .filter(idx => Number.isInteger(idx) && idx >= 0 && idx < documents.length);
      if (ranked.length === 0) {
        throw new Error('Voyage reranker returned zero valid candidate indices');
      }
      return ranked.slice(0, k);
    }
    throw lastErr ?? new Error('Voyage reranker exhausted retries');
  };
}

export function createVoyageEmbedder(opts: VoyageEmbedderOptions = {}): BlmEmbedder {
  const model = (opts.model ?? 'voyage-4').replace(/^voyage:/, '');
  const srcEnv = opts.env ?? process.env;
  const batchSize = Math.max(1, Math.min(128, opts.batchSize ?? 64));
  const maxRetries = opts.maxRetries ?? 3;
  if (!opts.providerProxy && !opts.fetchImpl) {
    throw new Error('createVoyageEmbedder requires providerProxy (MeteringProxy) for live Voyage calls; pass fetchImpl only for keyless unit tests');
  }
  const rawBase = srcEnv.VOYAGE_BASE_URL?.trim()?.replace(/\/+$/, '');
  const apiKey = srcEnv.VOYAGE_API_KEY ?? srcEnv.SHOOTOUT_CELL_TOKEN ?? '';
  if (!apiKey) {
    throw new Error('createVoyageEmbedder requires VOYAGE_API_KEY (or proxy token) in env');
  }
  const baseUrl = opts.providerProxy
    ? (rawBase ? assertUnderProxy(rawBase, opts.providerProxy, 'VOYAGE_BASE_URL') : `${opts.providerProxy.replace(/\/+$/, '')}/voyage/v1`)
    : (rawBase || 'https://api.voyageai.com/v1');
  const fetcher = opts.providerProxy
    ? containedProxiedFetch(opts.providerProxy, srcEnv, opts.fetchImpl)
    : opts.fetchImpl!;

  return async texts => {
    if (!texts.length) return [];
    const all: number[][] = [];
    for (let i = 0; i < texts.length; i += batchSize) {
      const batch = texts.slice(i, i + batchSize);
      let done = false;
      let lastErr: Error | null = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const res = await fetcher(`${baseUrl}/embeddings`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            input: batch,
            ...(opts.inputType ? { input_type: opts.inputType } : {}),
          }),
        });
        const rawText = await res.text();
        if (res.status === 402 || rawText.includes('mpw_budget_refused')) {
          throw new BudgetExceededError(`budget: Voyage embedder refused (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
        }
        if (res.status === 429 || res.status >= 500) {
          lastErr = new Error(`Voyage embedder transient HTTP ${res.status}: ${rawText.slice(0, 300)}`);
          if (attempt < maxRetries) {
            await Bun.sleep(Math.min(10_000, 500 * 2 ** attempt));
            continue;
          }
          throw lastErr;
        }
        if (!res.ok) {
          throw new Error(`Voyage embedder failed (HTTP ${res.status}): ${rawText.slice(0, 400)}`);
        }
        const parsed = JSON.parse(rawText) as { data?: Array<{ index: number; embedding: number[] }> };
        const items = [...(parsed.data ?? [])].sort((a, b) => a.index - b.index);
        if (items.length !== batch.length) {
          throw new Error(`Voyage embedder returned ${items.length} vectors for batch of ${batch.length}`);
        }
        for (const item of items) all.push(item.embedding);
        done = true;
        break;
      }
      if (!done) throw lastErr ?? new Error('Voyage embedder exhausted retries');
    }
    return all;
  };
}

export interface RawChunk {
  chunk_id: string;
  session_id: string;
  date: string;
  channel: string;
  from_seq: number;
  to_seq: number;
  text: string;
  vector: number[];
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const den = Math.sqrt(na) * Math.sqrt(nb);
  return den > 0 ? dot / den : 0;
}

/** Builds fixed 400-token sliding chunks over raw canonical sessions for L2-hybrid dense search. */
export async function buildRawChunks(
  sessions: readonly BlmCanonicalSession[],
  embedder: BlmEmbedder = keylessHashEmbedder,
  chunkTokens = 400,
): Promise<RawChunk[]> {
  const drafts: Omit<RawChunk, 'vector'>[] = [];
  for (const s of sessions) {
    let buf: string[] = [];
    let startSeq = s.turns[0]?.seq ?? 1;
    let lastSeq = startSeq;
    let tok = 0;
    const flush = () => {
      if (!buf.length) return;
      drafts.push({
        chunk_id: `${s.session_id}:${startSeq}-${lastSeq}`,
        session_id: s.session_id,
        date: s.date,
        channel: s.channel,
        from_seq: startSeq,
        to_seq: lastSeq,
        text: buf.join('\n'),
      });
    };
    for (const t of s.turns) {
      const line = `[${t.seq}] ${t.speaker} (${t.ts}): ${t.text}`;
      const lt = estimateBlmTokens(line);
      if (buf.length > 0 && tok + lt > chunkTokens) {
        flush();
        // 1-turn overlap for sliding window continuity.
        const prevTurn = s.turns.find(x => x.seq === lastSeq);
        buf = prevTurn ? [`[${prevTurn.seq}] ${prevTurn.speaker} (${prevTurn.ts}): ${prevTurn.text}`] : [];
        startSeq = prevTurn ? prevTurn.seq : t.seq;
        tok = buf.length ? estimateBlmTokens(buf[0]!) : 0;
      }
      if (!buf.length) startSeq = t.seq;
      buf.push(line);
      lastSeq = t.seq;
      tok += lt;
    }
    flush();
  }

  const vectors: number[][] = [];
  const batchSize = 128;
  for (let i = 0; i < drafts.length; i += batchSize) {
    const batch = drafts.slice(i, i + batchSize).map(d => d.text);
    const vecs = await embedder(batch);
    vectors.push(...vecs);
  }
  return drafts.map((d, i) => ({ ...d, vector: vectors[i]! }));
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/[^A-Za-z0-9_@#.-]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12);
  if (!tokens.length) return '""';
  return tokens.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ');
}

// ─── Tool Specifications ───────────────────────────────────────────────────

const SQL_QUERY_TOOL: ToolSpec = {
  name: 'sql_query',
  description: 'Run one read-only SQLite query (SELECT, WITH, VALUES, or EXPLAIN) over the immutable raw event log (tables: sessions, turns, turns_fts). Max 200 rows, 5 s timeout, 32K chars.',
  input_schema: {
    type: 'object',
    properties: { sql: { type: 'string', description: 'Read-only SQL statement.' } },
    required: ['sql'],
  },
};

const FTS_SEARCH_TOOL: ToolSpec = {
  name: 'fts_search',
  description: 'Run SQLite FTS5 keyword search across all raw conversation turns, returning ranked snippets with session_id, seq, date, and channel.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Keyword search query.' },
      limit: { type: 'integer', description: 'Maximum hits to return (default 15, max 50).' },
    },
    required: ['query'],
  },
};

const GET_SESSION_TOOL: ToolSpec = {
  name: 'get_session',
  description: 'Read a verbatim window of turns (from_seq to to_seq, 1-based inclusive) from a single session.',
  input_schema: {
    type: 'object',
    properties: {
      session_id: { type: 'string' },
      from_seq: { type: 'integer', description: '1-based start turn (default 1).' },
      to_seq: { type: 'integer', description: '1-based end turn (default 50).' },
    },
    required: ['session_id'],
  },
};

const LIST_SESSIONS_TOOL: ToolSpec = {
  name: 'list_sessions',
  description: 'List past sessions with session_id, date, channel, title, and turn_count, with optional date and channel filters.',
  input_schema: {
    type: 'object',
    properties: {
      date_from: { type: 'string', description: 'Inclusive start date YYYY-MM-DD.' },
      date_to: { type: 'string', description: 'Inclusive end date YYYY-MM-DD.' },
      channel: { type: 'string', description: 'Exact channel filter.' },
      limit: { type: 'integer', description: 'Max rows (default 50, max 200).' },
      offset: { type: 'integer', description: 'Pagination offset (default 0).' },
    },
  },
};

const SEMANTIC_SEARCH_TOOL: ToolSpec = {
  name: 'semantic_search',
  description: 'Hybrid dense + lexical (RRF) search over raw conversation chunks, returning matching snippets with session_id, seq range, date, and channel.',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Natural-language search query.' },
      limit: { type: 'integer', description: 'Max chunks to return (default 10, max 30).' },
    },
    required: ['query'],
  },
};

const L1_SEARCH_TOOL: ToolSpec = {
  name: 'l1_search',
  description: 'Search the compressed L1 index (session cards and dated claims).',
  input_schema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'Search terms.' },
      limit: { type: 'integer', description: 'Max hits per table (default 10, max 30).' },
    },
    required: ['query'],
  },
};

const L1_LIST_SESSIONS_TOOL: ToolSpec = {
  name: 'l1_list_sessions',
  description: 'List compressed session cards from the L1 index with optional date or channel filter.',
  input_schema: {
    type: 'object',
    properties: {
      date_from: { type: 'string' },
      date_to: { type: 'string' },
      channel: { type: 'string' },
      limit: { type: 'integer' },
      offset: { type: 'integer' },
    },
  },
};

const L1_ENTITY_LOOKUP_TOOL: ToolSpec = {
  name: 'l1_entity_lookup',
  description: 'Look up an entity by canonical name or any cross-channel alias in the L1 entity table, returning resolved entity_id, aliases, and dated claims.',
  input_schema: {
    type: 'object',
    properties: { name_or_alias: { type: 'string', description: 'Entity name, handle, email, or codename.' } },
    required: ['name_or_alias'],
  },
};

const L1_CLAIMS_TOOL: ToolSpec = {
  name: 'l1_claims',
  description: 'Query dated claims in the L1 index by entity_id, predicate, or status (active | superseded | all).',
  input_schema: {
    type: 'object',
    properties: {
      entity_id: { type: 'string' },
      predicate: { type: 'string' },
      status: { type: 'string', enum: ['active', 'superseded', 'all'] },
      limit: { type: 'integer' },
    },
  },
};

const OPEN_POINTER_TOOL: ToolSpec = {
  name: 'open_pointer',
  description: 'Open a bounded verbatim window around a cited turn in the raw log (center_seq +/- radius, default radius=2, capped at 1,200 tokens per call).',
  input_schema: {
    type: 'object',
    properties: {
      session_id: { type: 'string' },
      center_seq: { type: 'integer', description: '1-based center turn sequence number.' },
      radius: { type: 'integer', description: 'Turns before and after center_seq (default 2, max 5).' },
    },
    required: ['session_id', 'center_seq'],
  },
};

export interface TrackAWorldStores {
  world_id: string;
  work_dir: string;
  raw_db_path: string;
  l1_db_path: string;
  stream_sha256: string;
  raw_chunks: RawChunk[];
  l1_receipt: L1BuildReceipt | null;
  full_context_text: string;
  embedder: BlmEmbedder;
  reranker: BlmReranker | null;
  close: () => void;
}

interface TrackABuildMeta {
  schema_version: 'blm-track-a-meta/v1';
  stream_sha256: string;
  paid_mode: boolean;
  embed_model: string | null;
  has_voyage: boolean;
  has_l1: boolean;
  l1_budget_pct: L1BudgetPct | null;
  l1_writer_model: string | null;
  l1_early_only: boolean;
}

export interface BuildTrackAStoresOptions {
  world: BlmWorld;
  workDir?: string;
  embedder?: BlmEmbedder;
  /** Optional separate embedder for live search queries (for example input_type='query' when reusing prebuilt chunks). */
  queryEmbedder?: BlmEmbedder;
  /** Optional reranker (rerank-3-lite in paid mode) invoked on RRF candidates in L2-hybrid / L1+L2-full. */
  reranker?: BlmReranker;
  embedModel?: string;
  l1BudgetPct?: L1BudgetPct;
  l1Extractor?: L1WindowExtractor;
  l1WriterModel?: string;
  /** Build/load Voyage raw_chunks embeddings (default true; false skips Voyage when no hybrid arm is scheduled). */
  needEmbeddings?: boolean;
  /** Build/load compiled L1 database (default true; false skips Opus L1 when no L1 arm is scheduled). */
  needL1?: boolean;
  /** When true, refuses keylessHashEmbedder and scriptedL1Extractor unless reusing immutable prebuilt stores. */
  paidMode?: boolean;
  /** When true and workDir already holds matching immutable artifacts with matching build metadata, reuse them directly. */
  reuseExisting?: boolean;
  /** When true (S7 stale-view protocol), L1 extracts ONLY phase='early' sessions while raw.db + raw_chunks hold all 100%. */
  l1StaleEarlyOnly?: boolean;
}

/** Builds or reuses the physically isolated Track A stores (raw.db, raw_chunks, l1.db) over one canonical world stream. */
export async function buildTrackAWorldStores(opts: BuildTrackAStoresOptions): Promise<TrackAWorldStores> {
  assertSafeWorldId(opts.world.world_id);
  const owned = !opts.workDir;
  const workDir = opts.workDir ?? mkdtempSync(join(tmpdir(), `blm-track-a-${opts.world.world_id}-`));
  mkdirSync(workDir, { recursive: true });
  const rawDbPath = join(workDir, 'raw.db');
  const l1DbPath = join(workDir, 'l1.db');
  const receiptPath = join(workDir, 'l1-build-receipt.json');
  const chunksPath = join(workDir, 'raw_chunks.json');
  const shaPath = join(workDir, 'stream.sha256');
  const metaPath = join(workDir, 'build-meta.json');
  const expectedSha = canonicalStreamSha256(opts.world.sessions);
  const fullContextText = renderFullContextArchive(opts.world.sessions);
  const needEmbeddings = opts.needEmbeddings !== false;
  const needL1 = opts.needL1 !== false;
  const budgetPct: L1BudgetPct = opts.l1BudgetPct ?? 5;
  const writerModel = opts.l1WriterModel ?? 'scripted:deterministic-l1';
  const earlyOnly = Boolean(opts.l1StaleEarlyOnly);
  const paidMode = Boolean(opts.paidMode);
  const embedModel = needEmbeddings ? (opts.embedModel ?? (paidMode ? 'voyage-4' : 'hash-256')) : null;

  const queryEmbedder = opts.queryEmbedder ?? opts.embedder ?? keylessHashEmbedder;
  if (paidMode && needEmbeddings && queryEmbedder === keylessHashEmbedder) {
    throw new Error('buildTrackAWorldStores(paidMode=true) refuses keylessHashEmbedder; pass createVoyageEmbedder');
  }
  if (paidMode && needEmbeddings && !opts.reranker) {
    throw new Error('buildTrackAWorldStores(paidMode=true) requires createVoyageReranker when hybrid embeddings are enabled');
  }

  let existingMeta: TrackABuildMeta | null = null;
  if (existsSync(metaPath)) {
    try {
      existingMeta = JSON.parse(readFileSync(metaPath, 'utf8')) as TrackABuildMeta;
    } catch {
      existingMeta = null;
    }
  }
  const sameStream = existsSync(shaPath) && readFileSync(shaPath, 'utf8').trim() === expectedSha;

  const canReuseChunks = Boolean(
    opts.reuseExisting
    && needEmbeddings
    && existsSync(chunksPath)
    && sameStream
    && (existingMeta
      ? existingMeta.stream_sha256 === expectedSha
        && existingMeta.has_voyage
        && existingMeta.embed_model === embedModel
        && (!paidMode || existingMeta.paid_mode)
      : !paidMode || (existsSync(receiptPath) && !String((JSON.parse(readFileSync(receiptPath, 'utf8')) as L1BuildReceipt).writer_model).startsWith('scripted:'))),
  );
  let canReuseL1 = false;
  if (opts.reuseExisting && needL1 && existsSync(l1DbPath) && existsSync(receiptPath) && sameStream) {
    const rec = JSON.parse(readFileSync(receiptPath, 'utf8')) as L1BuildReceipt;
    const expectedSessionCount = earlyOnly
      ? opts.world.sessions.filter(s => s.phase === 'early').length
      : opts.world.sessions.length;
    const receiptMatches = rec.budget_pct === budgetPct
      && rec.writer_model === writerModel
      && rec.realized.sessions_ingested === expectedSessionCount
      && (!paidMode || !rec.writer_model.startsWith('scripted:'));
    const metaMatches = !existingMeta || (
      existingMeta.stream_sha256 === expectedSha
      && existingMeta.has_l1
      && existingMeta.l1_budget_pct === budgetPct
      && existingMeta.l1_writer_model === writerModel
      && existingMeta.l1_early_only === earlyOnly
      && (!paidMode || existingMeta.paid_mode)
    );
    canReuseL1 = receiptMatches && metaMatches;
  }

  const streamSha = (opts.reuseExisting && existsSync(rawDbPath) && sameStream)
    ? expectedSha
    : buildRawSqliteDb(rawDbPath, opts.world.sessions).streamSha256;

  let rawChunks: RawChunk[] = [];
  if (needEmbeddings) {
    if (canReuseChunks) {
      rawChunks = JSON.parse(readFileSync(chunksPath, 'utf8')) as RawChunk[];
    } else {
      const embedder = opts.embedder ?? keylessHashEmbedder;
      if (paidMode && embedder === keylessHashEmbedder) {
        throw new Error('buildTrackAWorldStores(paidMode=true) refuses keylessHashEmbedder; pass createVoyageEmbedder');
      }
      rawChunks = await buildRawChunks(opts.world.sessions, embedder, 400);
      if (opts.workDir) {
        writeFileSync(chunksPath, JSON.stringify(rawChunks));
        writeFileSync(shaPath, `${streamSha}\n`);
      }
    }
  }

  let l1Receipt: L1BuildReceipt | null = null;
  if (needL1) {
    if (canReuseL1) {
      l1Receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as L1BuildReceipt;
    } else {
      const l1Sessions = earlyOnly
        ? opts.world.sessions.filter(s => s.phase === 'early')
        : opts.world.sessions;
      if (paidMode && (!opts.l1Extractor || opts.l1Extractor === scriptedL1Extractor)) {
        throw new Error('buildTrackAWorldStores(paidMode=true) refuses scriptedL1Extractor; pass createAnthropicL1Extractor');
      }
      if (!opts.l1Extractor && !writerModel.startsWith('scripted:') && !writerModel.startsWith('fake:')) {
        throw new Error(`buildTrackAWorldStores refused silent scripted L1 fallback for non-scripted writer ${writerModel}; pass an explicit l1Extractor`);
      }
      const builtL1 = await buildL1Database({
        dbPath: l1DbPath,
        receiptPath,
        sessions: l1Sessions,
        budgetPct,
        rawTokensOverride: opts.world.total_tokens_est,
        writerModel,
        extractor: opts.l1Extractor,
        paidMode,
        postHocQuestions: opts.world.questions,
      });
      l1Receipt = builtL1.receipt;
    }
  }

  if (opts.workDir) {
    writeFileSync(shaPath, `${streamSha}\n`);
    const nextMeta: TrackABuildMeta = {
      schema_version: 'blm-track-a-meta/v1',
      stream_sha256: streamSha,
      paid_mode: paidMode || Boolean(existingMeta?.paid_mode && sameStream),
      embed_model: needEmbeddings ? embedModel : (sameStream ? (existingMeta?.embed_model ?? null) : null),
      has_voyage: needEmbeddings || Boolean(sameStream && existingMeta?.has_voyage),
      has_l1: needL1 || Boolean(sameStream && existingMeta?.has_l1),
      l1_budget_pct: needL1 ? budgetPct : (sameStream ? (existingMeta?.l1_budget_pct ?? null) : null),
      l1_writer_model: needL1 ? writerModel : (sameStream ? (existingMeta?.l1_writer_model ?? null) : null),
      l1_early_only: needL1 ? earlyOnly : Boolean(sameStream && existingMeta?.l1_early_only),
    };
    writeFileSync(metaPath, JSON.stringify(nextMeta, null, 2) + '\n');
  }

  return {
    world_id: opts.world.world_id,
    work_dir: workDir,
    raw_db_path: rawDbPath,
    l1_db_path: l1DbPath,
    stream_sha256: streamSha,
    raw_chunks: rawChunks,
    l1_receipt: l1Receipt,
    full_context_text: fullContextText,
    embedder: queryEmbedder,
    reranker: opts.reranker ?? null,
    close: () => {
      if (owned) rmSync(workDir, { recursive: true, force: true });
    },
  };
}

/** Shared plain-English system prompt builder for Track A arms (explicitly states 60,000-token evidence budget). */
export function trackASystemPrompt(
  arm: Extract<BlmArmId, 'baseline-none' | 'baseline-full-context' | 'L2-sql' | 'L2-hybrid' | 'L1-no-L2' | 'L1+L2-pointers' | 'L1+L2-full'>,
  stores: TrackAWorldStores,
  evidenceCapTokens = BLM_MAX_EVIDENCE_TOKENS,
): string {
  const sharedRules = [
    'You answer factual questions about a multi-channel archive of past work conversations (chat, email, meetings, and tickets).',
    'When finished, call submit_answer exactly once with canonical_value, abstained, answer_prose, and cited_sessions.',
    'If the archive genuinely does not contain the answer, set abstained=true and omit canonical_value (or pass an empty string). Never guess or invent facts.',
    `Evidence budget: you may inspect at most ${evidenceCapTokens.toLocaleString('en-US')} normalized content tokens across all tool calls.`,
  ];

  if (arm === 'baseline-none') {
    return [
      ...sharedRules.slice(0, 3),
      'You have no archive access for this baseline check. Call submit_answer immediately (abstain if you cannot know the answer from the question alone).',
    ].join(' ');
  }
  if (arm === 'baseline-full-context') {
    return [
      ...sharedRules.slice(0, 3),
      'The complete raw archive follows below. Read carefully and call submit_answer with the exact answer and cited_sessions.',
      '',
      stores.full_context_text,
    ].join('\n');
  }
  if (arm === 'L2-sql') {
    return [
      ...sharedRules,
      'Available tools over raw.db (tables: sessions(session_id, channel, title, date, participants_json, is_async, turn_count, first_ts, last_ts), turns(event_id, session_id, seq, speaker, ts, text), turns_fts(text, speaker, session_id, seq, date, channel)): list_sessions, fts_search, get_session, and read-only sql_query.',
    ].join(' ');
  }
  if (arm === 'L2-hybrid') {
    return [
      ...sharedRules,
      'Available tools over the raw archive: list_sessions, fts_search, get_session, read-only sql_query, and semantic_search (dense + keyword hybrid search over raw conversation chunks).',
    ].join(' ');
  }
  if (arm === 'L1-no-L2') {
    return [
      ...sharedRules,
      'Available tools over the compressed L1 index (l1.db): l1_search, l1_list_sessions, l1_entity_lookup, and l1_claims. Raw conversation turns are not accessible in this arm.',
    ].join(' ');
  }
  if (arm === 'L1+L2-pointers') {
    return [
      ...sharedRules,
      'Available tools: compressed L1 index tools (l1_search, l1_list_sessions, l1_entity_lookup, l1_claims) plus open_pointer(session_id, center_seq, radius) to inspect verbatim turns around cited pointers.',
    ].join(' ');
  }
  return [
    ...sharedRules,
    'Available tools: compressed L1 index tools (l1_search, l1_list_sessions, l1_entity_lookup, l1_claims), open_pointer, and full raw-log search tools (list_sessions, fts_search, get_session, sql_query, semantic_search).',
  ].join(' ');
}

/** Constructs an executable Cat-40 Arm for any of the 7 Track A architectures. */
export function buildTrackAArm(
  armId: Extract<BlmArmId, 'baseline-none' | 'baseline-full-context' | 'L2-sql' | 'L2-hybrid' | 'L1-no-L2' | 'L1+L2-pointers' | 'L1+L2-full'>,
  stores: TrackAWorldStores,
): Arm {
  const toolsList: ToolSpec[] = [];
  if (armId === 'L2-sql') {
    toolsList.push(LIST_SESSIONS_TOOL, FTS_SEARCH_TOOL, GET_SESSION_TOOL, SQL_QUERY_TOOL);
  } else if (armId === 'L2-hybrid') {
    toolsList.push(LIST_SESSIONS_TOOL, FTS_SEARCH_TOOL, GET_SESSION_TOOL, SQL_QUERY_TOOL, SEMANTIC_SEARCH_TOOL);
  } else if (armId === 'L1-no-L2') {
    toolsList.push(L1_SEARCH_TOOL, L1_LIST_SESSIONS_TOOL, L1_ENTITY_LOOKUP_TOOL, L1_CLAIMS_TOOL);
  } else if (armId === 'L1+L2-pointers') {
    toolsList.push(L1_SEARCH_TOOL, L1_LIST_SESSIONS_TOOL, L1_ENTITY_LOOKUP_TOOL, L1_CLAIMS_TOOL, OPEN_POINTER_TOOL);
  } else if (armId === 'L1+L2-full') {
    toolsList.push(
      L1_SEARCH_TOOL, L1_LIST_SESSIONS_TOOL, L1_ENTITY_LOOKUP_TOOL, L1_CLAIMS_TOOL,
      OPEN_POINTER_TOOL,
      LIST_SESSIONS_TOOL, FTS_SEARCH_TOOL, GET_SESSION_TOOL, SQL_QUERY_TOOL, SEMANTIC_SEARCH_TOOL,
    );
  }

  const allowedNames = new Set(toolsList.map(t => t.name));

  return {
    name: armId,
    systemHint: () => '',
    tools: () => toolsList,
    writeTools: () => [],
    call: async (name, args) => {
      if (!allowedNames.has(name)) {
        throw new Error(`tool ${name} is not enabled on arm ${armId}`);
      }

      if (name === 'sql_query') {
        const res = await runBlmSql(stores.raw_db_path, String(args.sql ?? ''));
        if (!res.ok) return JSON.stringify({ error: res.error, timed_out: res.timed_out ?? false });
        return formatBlmSqlResult(res.result);
      }

      if (name === 'list_sessions') {
        const db = openBlmSqliteReadOnly(stores.raw_db_path);
        try {
          const where: string[] = [];
          const params: string[] = [];
          if (typeof args.date_from === 'string' && args.date_from) { where.push('date >= ?'); params.push(args.date_from); }
          if (typeof args.date_to === 'string' && args.date_to) { where.push('date <= ?'); params.push(args.date_to); }
          if (typeof args.channel === 'string' && args.channel) { where.push('channel = ?'); params.push(args.channel); }
          const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
          const offset = Math.max(0, Number(args.offset ?? 0));
          const sql = `SELECT session_id, date, channel, title, turn_count FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY date ASC, session_id ASC LIMIT ? OFFSET ?`;
          const rows = db.query(sql).all(...params, limit, offset);
          return JSON.stringify({ sessions: rows, count: rows.length });
        } finally {
          db.close();
        }
      }

      if (name === 'fts_search') {
        const db = openBlmSqliteReadOnly(stores.raw_db_path);
        try {
          const q = sanitizeFtsQuery(String(args.query ?? ''));
          const limit = Math.max(1, Math.min(50, Number(args.limit ?? 15)));
          const rows = db.query(
            `SELECT session_id, seq, date, channel, speaker, snippet(turns_fts, 0, '[', ']', '...', 24) AS snippet, bm25(turns_fts) AS rank
             FROM turns_fts WHERE turns_fts MATCH ? ORDER BY rank LIMIT ?`,
          ).all(q, limit) as Array<Record<string, unknown>>;
          return JSON.stringify({
            results: rows.map(r => ({
              event_id: blmEventId(String(r.session_id), Number(r.seq)),
              session_id: r.session_id,
              seq: r.seq,
              date: r.date,
              channel: r.channel,
              speaker: r.speaker,
              snippet: r.snippet,
            })),
          });
        } finally {
          db.close();
        }
      }

      if (name === 'get_session') {
        const db = openBlmSqliteReadOnly(stores.raw_db_path);
        try {
          const sid = String(args.session_id ?? '');
          const fromSeq = Math.max(1, Number(args.from_seq ?? 1));
          const toSeq = Math.max(fromSeq, Number(args.to_seq ?? fromSeq + 49));
          const meta = db.query('SELECT session_id, date, channel, title, participants_json, turn_count FROM sessions WHERE session_id = ?').get(sid) as Record<string, unknown> | null;
          if (!meta) return JSON.stringify({ error: `session ${sid} not found` });
          const turns = db.query(
            'SELECT event_id, session_id, seq, speaker, ts, text FROM turns WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC',
          ).all(sid, fromSeq, toSeq);
          return JSON.stringify({ session: meta, turns });
        } finally {
          db.close();
        }
      }

      if (name === 'semantic_search') {
        const queryText = String(args.query ?? '').trim();
        const limit = Math.max(1, Math.min(30, Number(args.limit ?? 10)));
        if (!queryText) return JSON.stringify({ results: [] });
        const [qVec] = await stores.embedder([queryText]);
        const vecRanked = stores.raw_chunks
          .map(c => ({ chunk: c, score: cosine(qVec!, c.vector) }))
          .sort((a, b) => b.score - a.score || (a.chunk.chunk_id < b.chunk.chunk_id ? -1 : 1));

        // Combine dense rank with SQLite FTS5 lexical rank via RRF (k = 60).
        const rrf = new Map<string, { chunk: RawChunk; score: number }>();
        const k = 60;
        vecRanked.slice(0, 60).forEach((item, idx) => {
          rrf.set(item.chunk.chunk_id, { chunk: item.chunk, score: 1 / (k + idx + 1) });
        });

        const db = openBlmSqliteReadOnly(stores.raw_db_path);
        try {
          const ftsHits = db.query(
            'SELECT session_id, seq FROM turns_fts WHERE turns_fts MATCH ? ORDER BY bm25(turns_fts) LIMIT 60',
          ).all(sanitizeFtsQuery(queryText)) as Array<{ session_id: string; seq: number }>;
          ftsHits.forEach((h, idx) => {
            const match = stores.raw_chunks.find(c => c.session_id === h.session_id && h.seq >= c.from_seq && h.seq <= c.to_seq);
            if (!match) return;
            const prev = rrf.get(match.chunk_id);
            const bonus = 1 / (k + idx + 1);
            if (prev) prev.score += bonus;
            else rrf.set(match.chunk_id, { chunk: match, score: bonus });
          });
        } finally {
          db.close();
        }

        const rrfCandidates = [...rrf.values()]
          .sort((a, b) => b.score - a.score || (a.chunk.chunk_id < b.chunk.chunk_id ? -1 : 1))
          .slice(0, Math.max(limit, 20));
        let ordered = rrfCandidates.slice(0, limit);
        if (stores.reranker && rrfCandidates.length > 1) {
          const indices = await stores.reranker(
            queryText,
            rrfCandidates.map(c => c.chunk.text),
            limit,
          );
          ordered = indices.map(idx => rrfCandidates[idx]!).filter(Boolean);
        }
        const top = ordered.map(x => ({
          chunk_id: x.chunk.chunk_id,
          session_id: x.chunk.session_id,
          date: x.chunk.date,
          channel: x.chunk.channel,
          from_seq: x.chunk.from_seq,
          to_seq: x.chunk.to_seq,
          text: x.chunk.text,
        }));
        return JSON.stringify({ results: top });
      }

      if (name === 'open_pointer') {
        const db = openBlmSqliteReadOnly(stores.raw_db_path);
        try {
          const sid = String(args.session_id ?? '');
          const center = Math.max(1, Number(args.center_seq ?? 1));
          const radius = Math.max(0, Math.min(5, Number(args.radius ?? 2)));
          const fromSeq = Math.max(1, center - radius);
          const toSeq = center + radius;
          const turns = db.query(
            'SELECT event_id, session_id, seq, speaker, ts, text FROM turns WHERE session_id = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC',
          ).all(sid, fromSeq, toSeq);
          const rawJson = JSON.stringify({ session_id: sid, center_seq: center, radius, turns });
          // Hard 1,200-token per-call pointer cap from Plan v5 Section 4.2.
          return truncateToEvidenceBudget(rawJson, BLM_POINTER_MAX_TOKENS).text;
        } finally {
          db.close();
        }
      }

      // L1 tools operate strictly on isolated l1.db (zero access to raw.db).
      if (name === 'l1_search') {
        const db = openBlmSqliteReadOnly(stores.l1_db_path);
        try {
          const q = sanitizeFtsQuery(String(args.query ?? ''));
          const limit = Math.max(1, Math.min(30, Number(args.limit ?? 10)));
          const cards = db.query(
            'SELECT session_id, date, channel, summary FROM l1_cards_fts WHERE l1_cards_fts MATCH ? ORDER BY bm25(l1_cards_fts) LIMIT ?',
          ).all(q, limit);
          const claims = db.query(
            'SELECT claim_id, entity_id, entity_name, predicate, value, status, valid_from, session_id, seq FROM l1_claims_fts WHERE l1_claims_fts MATCH ? ORDER BY bm25(l1_claims_fts) LIMIT ?',
          ).all(q, limit);
          return JSON.stringify({ results: [...claims, ...cards] });
        } finally {
          db.close();
        }
      }

      if (name === 'l1_list_sessions') {
        const db = openBlmSqliteReadOnly(stores.l1_db_path);
        try {
          const where: string[] = [];
          const params: string[] = [];
          if (typeof args.date_from === 'string' && args.date_from) { where.push('date >= ?'); params.push(args.date_from); }
          if (typeof args.date_to === 'string' && args.date_to) { where.push('date <= ?'); params.push(args.date_to); }
          if (typeof args.channel === 'string' && args.channel) { where.push('channel = ?'); params.push(args.channel); }
          const limit = Math.max(1, Math.min(200, Number(args.limit ?? 50)));
          const offset = Math.max(0, Number(args.offset ?? 0));
          const rows = db.query(
            `SELECT session_id, date, channel, summary FROM session_cards ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY date ASC, session_id ASC LIMIT ? OFFSET ?`,
          ).all(...params, limit, offset);
          return JSON.stringify({ sessions: rows });
        } finally {
          db.close();
        }
      }

      if (name === 'l1_entity_lookup') {
        const db = openBlmSqliteReadOnly(stores.l1_db_path);
        try {
          const rawNeedle = String(args.name_or_alias ?? '').trim().toLowerCase();
          const aliasRows = db.query('SELECT DISTINCT entity_id FROM entity_aliases WHERE alias = ? OR alias LIKE ? LIMIT 10')
            .all(rawNeedle, `%${rawNeedle}%`) as Array<{ entity_id: string }>;
          const ids = aliasRows.map(r => r.entity_id);
          if (!ids.length) return JSON.stringify({ found: false, entities: [], claims: [] });
          const placeholders = ids.map(() => '?').join(', ');
          const entities = db.query(`SELECT entity_id, canonical_name, aliases_json, kind, last_seen FROM entities WHERE entity_id IN (${placeholders})`).all(...ids);
          const claims = db.query(`SELECT claim_id, entity_id, entity_name, predicate, value, valid_from, valid_until, status, session_id, seq FROM claims WHERE entity_id IN (${placeholders}) ORDER BY valid_from ASC, seq ASC`).all(...ids);
          return JSON.stringify({ found: true, entities, claims });
        } finally {
          db.close();
        }
      }

      if (name === 'l1_claims') {
        const db = openBlmSqliteReadOnly(stores.l1_db_path);
        try {
          const where: string[] = [];
          const params: string[] = [];
          if (typeof args.entity_id === 'string' && args.entity_id) { where.push('entity_id = ?'); params.push(args.entity_id); }
          if (typeof args.predicate === 'string' && args.predicate) { where.push('predicate LIKE ?'); params.push(`%${args.predicate.toLowerCase()}%`); }
          if (typeof args.status === 'string' && args.status !== 'all') { where.push('status = ?'); params.push(args.status); }
          const limit = Math.max(1, Math.min(100, Number(args.limit ?? 50)));
          const rows = db.query(
            `SELECT claim_id, entity_id, entity_name, predicate, value, valid_from, valid_until, status, session_id, seq FROM claims ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY valid_from ASC, seq ASC LIMIT ?`,
          ).all(...params, limit);
          return JSON.stringify({ claims: rows });
        } finally {
          db.close();
        }
      }

      throw new Error(`unhandled tool ${name}`);
    },
  };
}

export interface RunTrackAQuestionOptions {
  armId: Extract<BlmArmId, 'baseline-none' | 'baseline-full-context' | 'L2-sql' | 'L2-hybrid' | 'L1-no-L2' | 'L1+L2-pointers' | 'L1+L2-full'>;
  stores: TrackAWorldStores;
  question: BlmQuestion;
  reader: string;
  replicate?: number;
  effort?: string;
  evidenceCapTokens?: number;
  maxTurns?: number;
  providerProxy?: string | null;
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  scripted?: ScriptedModel;
  receipts: AttemptReceipts;
}

/** Runs one Track A question through the shared answerWithArm harness contract. */
export async function answerTrackAQuestion(opts: RunTrackAQuestionOptions): Promise<AgentAnswer> {
  const isBaseline = opts.armId === 'baseline-none' || opts.armId === 'baseline-full-context';
  const maxTurns = opts.maxTurns ?? (isBaseline ? BLM_BASELINE_MAX_TURNS : BLM_DEFAULT_MAX_TURNS);
  const evidenceCap = opts.evidenceCapTokens ?? BLM_MAX_EVIDENCE_TOKENS;
  const rawArm = buildTrackAArm(opts.armId, opts.stores);
  const metered = createMeteredArm(rawArm, { capTokens: evidenceCap });
  const system = trackASystemPrompt(opts.armId, opts.stores, evidenceCap);
  const q: PublicQuestion = { text: opts.question.prompt, query_time: opts.question.query_time };
  const answerOpts: AnswerOptions = {
    reader: opts.reader,
    replicate: opts.replicate ?? 0,
    answer_id: `${opts.question.question_id}:${opts.armId}:${opts.reader}`,
  };
  const bareModel = opts.reader.includes(':') ? opts.reader.slice(opts.reader.indexOf(':') + 1) : opts.reader;
  const maxOutputTokens = opts.scripted ? undefined : effectiveMaxOutputTokens(bareModel);
  const srcEnv = opts.env ?? process.env;
  if (!opts.scripted && !opts.providerProxy && !opts.fetchImpl) {
    throw new Error('answerTrackAQuestion requires providerProxy (MeteringProxy) for live readers; pass scripted or fetchImpl for keyless tests');
  }
  const resolvedFetch = opts.providerProxy
    ? containedProxiedFetch(opts.providerProxy, srcEnv, opts.fetchImpl)
    : (opts.fetchImpl ?? proxiedFetch(srcEnv));

  return answerWithArm(opts.stores.world_id, q, answerOpts, {
    arm: metered.arm,
    system,
    maxTurns,
    effort: opts.effort ?? FILE_AGENT_EFFORT,
    fetchImpl: resolvedFetch,
    scripted: opts.scripted,
    receipts: opts.receipts,
    submitTool: BLM_SUBMIT_TOOL,
    structuredResult: run => parseBlmSubmission(run.final as Record<string, unknown> | undefined),
    onToolEvent: metered.onToolEvent,
    deliveryTrace: () => [...metered.trace],
    maxOutputTokens,
    // Shared-prefix-only cache key (world_id + arm + stream_sha256; strictly excludes per-question user text).
    promptCachePrefix: `blm:${opts.stores.world_id}:${opts.armId}:${opts.stores.stream_sha256.slice(0, 16)}`,
    wrapUpTurn: !isBaseline,
    opened: () => {
      const opened = new Set<string>();
      for (const ev of metered.trace) {
        for (const s of ev.delivered_sessions) opened.add(s);
      }
      return [...opened].sort();
    },
  });
}

export { canonicalStreamSha256 };
