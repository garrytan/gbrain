/**
 * MR-279104 M1A — Thin read-only `resolve_skills` MCP tool.
 *
 * Reuses GBrain's @gskills/core BM25F tokenizer, query expansion, and field weights.
 * Caches ONLY per-skill tokenized TF vectors in a bounded LRU keyed by `lock_sha256`,
 * and computes DF / IDF / avgdl dynamically strictly over the caller's authorized
 * `allowed_skill_ids[]` (zero cross-tenant IDF leakage or existence oracle).
 */
import { readFileSync, statSync } from 'node:fs';
import type { OperationContext } from '../../core/ops/contract.ts';
import { opError } from '../../core/ops/contract.ts';

import { hostFix, invalidParam } from '../../core/ops/op-fix.ts';
import { lexTerms, queryTerms, TOKENIZER_ID } from '../../core/skills/resolver/tokenize.ts';
import { MAX_TERMS_PER_SKILL, RANKER_ID, VARIANT_PARAMS } from '../../core/skills/resolver/index-format.ts';
import { computeExcerptSha256, computeSkillLockSha256 } from '../audit-receipts.ts';
import { currentScopedGrant, grantAllowedSources, matchesScopedSkillId } from '../scope-middleware.ts';

const CORE_B_SCALE = [1.0, 0.75, 0.85, 0.85] as const;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 50;
const DEFAULT_LRU_CAPACITY = 1024;
export const RESOLVE_SKILLS_MAX_QUERY_CHARS = 4_096;
export const RESOLVE_SKILLS_MAX_QUERY_TERMS = 256;

export interface SkillResolveDocument {
  qualified_id: string;
  name: string;
  source_id: string;
  pack_id?: string;
  revision?: string;
  lock_sha256: string;
  description: string;
  triggers: readonly string[];
  body: string;
  audience?: readonly string[];
  private?: boolean;
  owner_only?: boolean;
}

export interface SkillTfVector {
  lock_sha256: string;
  field_lens: readonly [number, number, number, number];
  tf: ReadonlyMap<string, readonly [number, number, number, number]>;
  excerpt_sha256: string;
}

export interface SkillResolveMatch {
  qualified_id: string;
  name: string;
  source_id: string;
  pack_id?: string;
  revision?: string;
  lock_sha256: string;
  description: string;
  triggers: string[];
  score: number;
  excerpt_sha256: string;
  matched_fields?: string[];
  matched_terms?: string[];
  idf_terms?: Record<string, number>;
}

export interface ResolveSkillsOutput {
  ranker: string;
  tokenizer: string;
  query: string;
  corpus_size: number;
  results: SkillResolveMatch[];
}

export interface ResolveSkillsScopeOverrides {
  allowedSkillIds?: ReadonlySet<string>;
  allowedSourceIds?: ReadonlySet<string>;
  audience?: 'others' | 'readers' | 'all';
  allowOwnerOnly?: boolean;
  cache?: SkillTfLruCache;
}

export { computeSkillLockSha256 };

function tokenizeSkillToTfVector(
  doc: Pick<SkillResolveDocument, 'lock_sha256' | 'name' | 'description' | 'triggers' | 'body'>,
): SkillTfVector {
  const fieldTokens: readonly string[][] = [
    lexTerms(doc.name.replace(/[-_:]/g, ' ')),
    lexTerms(doc.description),
    lexTerms(doc.triggers.join(' . ')),
    lexTerms(doc.body),
  ];
  const lens: [number, number, number, number] = [
    fieldTokens[0]!.length,
    fieldTokens[1]!.length,
    fieldTokens[2]!.length,
    fieldTokens[3]!.length,
  ];
  const tf = new Map<string, [number, number, number, number]>();
  for (let fi = 0; fi < 4; fi++) {
    for (const term of fieldTokens[fi]!) {
      let counts = tf.get(term);
      if (!counts) {
        if (tf.size >= MAX_TERMS_PER_SKILL) continue;
        counts = [0, 0, 0, 0];
        tf.set(term, counts);
      }
      counts[fi] = Math.min(65_535, counts[fi]! + 1);
    }
  }
  return {
    lock_sha256: doc.lock_sha256,
    field_lens: lens,
    tf,
    excerpt_sha256: computeExcerptSha256(doc.body),
  };
}

/** Bounded LRU cache storing per-skill tokenized TF vectors keyed strictly by lock_sha256. */
export class SkillTfLruCache {
  private readonly map = new Map<string, SkillTfVector>();
  private readonly maxEntries: number;
  private hits = 0;
  private misses = 0;

  constructor(maxEntries = DEFAULT_LRU_CAPACITY) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  getOrTokenize(
    doc: Pick<SkillResolveDocument, 'lock_sha256' | 'name' | 'description' | 'triggers' | 'body'>,
  ): SkillTfVector {
    const key = doc.lock_sha256;
    const hit = this.map.get(key);
    if (hit) {
      this.hits++;
      this.map.delete(key);
      this.map.set(key, hit);
      return hit;
    }
    this.misses++;
    const vec = tokenizeSkillToTfVector(doc);
    if (this.map.size >= this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (oldest !== undefined) this.map.delete(oldest);
    }
    this.map.set(key, vec);
    return vec;
  }

  stats(): { hits: number; misses: number; size: number; maxEntries: number } {
    return { hits: this.hits, misses: this.misses, size: this.map.size, maxEntries: this.maxEntries };
  }

  clear(): void {
    this.map.clear();
    this.hits = 0;
    this.misses = 0;
  }
}

const defaultSkillTfCache = new SkillTfLruCache(DEFAULT_LRU_CAPACITY);
const FIELD_NAMES = ['name', 'description', 'triggers', 'body'] as const;

/**
 * Score ONLY the caller's authorized skills using BM25F.
 * DF, IDF, and avgdl are computed dynamically strictly over `authorizedDocs` so
 * unauthorized skills have zero influence on scores, ranks, or IDF.
 */
export function scoreAuthorizedSkills(
  query: string,
  authorizedDocs: readonly SkillResolveDocument[],
  opts: { limit?: number; includeExplain?: boolean; cache?: SkillTfLruCache } = {},
): ResolveSkillsOutput {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(opts.limit ?? DEFAULT_LIMIT)));
  const cache = opts.cache ?? defaultSkillTfCache;
  const n = authorizedDocs.length;
  const qTerms = queryTerms(query).slice(0, RESOLVE_SKILLS_MAX_QUERY_TERMS);
  if (n === 0 || qTerms.length === 0) {
    return { ranker: RANKER_ID, tokenizer: TOKENIZER_ID, query, corpus_size: n, results: [] };
  }

  const vectors = authorizedDocs.map(doc => cache.getOrTokenize(doc));
  const avgLen = [0, 0, 0, 0];
  const df = new Map<string, number>();
  for (const vec of vectors) {
    for (let f = 0; f < 4; f++) avgLen[f]! += vec.field_lens[f]!;
    for (const q of qTerms) {
      if (vec.tf.has(q.term)) df.set(q.term, (df.get(q.term) ?? 0) + 1);
    }
  }
  for (let f = 0; f < 4; f++) avgLen[f] = avgLen[f]! > 0 ? avgLen[f]! / n : 1;

  const p = VARIANT_PARAMS.D;
  const weights = [p.w.name, p.w.description, p.w.triggers, p.w.body] as const;
  const bVals = CORE_B_SCALE.map(s => p.b * s);

  const scored: SkillResolveMatch[] = [];
  for (let i = 0; i < n; i++) {
    const doc = authorizedDocs[i]!;
    const vec = vectors[i]!;
    const matchedDirect = new Set<string>();
    for (const q of qTerms) {
      if (q.direct && vec.tf.has(q.term)) matchedDirect.add(q.term);
    }
    let score = 0;
    const matchedFields = new Set<string>();
    const matchedTerms: string[] = [];
    const idfTerms: Record<string, number> = {};

    for (const q of qTerms) {
      if (!q.direct && q.expandedFrom?.some(parent => matchedDirect.has(parent))) continue;
      const counts = vec.tf.get(q.term);
      if (!counts) continue;
      const termDf = df.get(q.term) ?? 0;
      if (termDf <= 0) continue;
      const idf = Math.log(1 + (n - termDf + 0.5) / (termDf + 0.5));
      let weightedTf = 0;
      for (let f = 0; f < 4; f++) {
        const tfVal = counts[f]!;
        if (tfVal === 0) continue;
        const ratio = vec.field_lens[f]! / avgLen[f]!;
        const dampRatio = ratio > 1 ? 1 + Math.log(ratio) : ratio;
        weightedTf += (weights[f]! * tfVal) / (1 - bVals[f]! + bVals[f]! * dampRatio);
        matchedFields.add(FIELD_NAMES[f]!);
      }
      if (weightedTf > 0) {
        score += (q.weight * idf * weightedTf) / (p.k1 + weightedTf);
        matchedTerms.push(q.term);
        idfTerms[q.term] = idf;
      }
    }

    if (score > 0) {
      scored.push({
        qualified_id: doc.qualified_id,
        name: doc.name,
        source_id: doc.source_id,
        ...(doc.pack_id !== undefined ? { pack_id: doc.pack_id } : {}),
        ...(doc.revision !== undefined ? { revision: doc.revision } : {}),
        lock_sha256: doc.lock_sha256,
        description: doc.description,
        triggers: [...doc.triggers],
        score,
        excerpt_sha256: vec.excerpt_sha256,
        ...(opts.includeExplain ? { matched_fields: [...matchedFields].sort(), matched_terms: matchedTerms, idf_terms: idfTerms } : {}),
      });
    }
  }

  scored.sort((a, b) =>
    b.score !== a.score ? b.score - a.score : a.name < b.name ? -1 : a.name > b.name ? 1 : a.qualified_id < b.qualified_id ? -1 : a.qualified_id > b.qualified_id ? 1 : 0,
  );
  return { ranker: RANKER_ID, tokenizer: TOKENIZER_ID, query, corpus_size: n, results: scored.slice(0, limit) };
}

function matchesAllowedSkills(doc: Pick<SkillResolveDocument, 'qualified_id' | 'name' | 'pack_id'>, allowed: ReadonlySet<string> | null): boolean {
  if (!allowed) return true;
  if (allowed.has(doc.qualified_id) || allowed.has(doc.name)) return true;
  if (doc.pack_id && allowed.has(`${doc.pack_id}/${doc.name}`)) return true;
  return false;
}

async function loadSharedCatalogSkills(
  ctx: OperationContext,
  opts: { sourceFilter?: string; allowedSources: ReadonlySet<string> | null; allowedSkillIds: ReadonlySet<string> | null; audience: 'others' | 'readers' | 'all'; allowOwnerOnly: boolean },
): Promise<SkillResolveDocument[]> {
  const { listAuthorizedSkillsForResolve } = await import('../../core/shared-skills/catalog.ts');
  const { publicationEnabled } = await import('../../core/shared-skills/policy.ts');

  const enabled = await publicationEnabled(ctx);
  if (ctx.remote !== false && !enabled) {
    throw opError('permission_denied', 'Shared skills are not published by this brain.',
      'Enable mcp.publish_skills on the brain host before resolving published skills remotely.',
      { detail: 'config_key=mcp.publish_skills', fix: hostFix(ctx, ['gbrain', 'config', 'set', 'mcp.publish_skills', 'true'], 'Publishes owner-approved shared skills to authenticated MCP connections.', { consent: ['egress'] }) });
  }

  const details = await listAuthorizedSkillsForResolve(ctx, { source_id: opts.sourceFilter });

  const docs: SkillResolveDocument[] = [];
  for (const row of details) {
    if (opts.allowedSources && !opts.allowedSources.has(row.source_id)) continue;
    if ((opts.audience === 'others' || opts.audience === 'readers') && !row.audience.some(a => a === 'readers' || a === 'others')) continue;
    if (opts.allowedSkillIds !== null && !matchesScopedSkillId({ qualified_id: row.qualified_id, source_id: row.source_id, pack_id: row.pack_id, name: row.name }, opts.allowedSkillIds)) continue;
    const lock_sha256 = computeSkillLockSha256({
      qualified_id: row.qualified_id,
      name: row.name,
      revision: row.revision,
      description: row.description,
      triggers: row.triggers,
      body: row.body,
    });
    docs.push({
      qualified_id: row.qualified_id,
      name: row.name,
      source_id: row.source_id,
      pack_id: row.pack_id,
      revision: row.revision,
      lock_sha256,
      description: row.description,
      triggers: row.triggers,
      body: row.body,
      audience: row.audience,
      private: false,
      owner_only: false,
    });
  }
  return docs;
}

async function loadHostCatalogSkills(
  ctx: OperationContext,
  opts: { sourceFilter?: string; allowedSources: ReadonlySet<string> | null; allowedSkillIds: ReadonlySet<string> | null },
): Promise<SkillResolveDocument[]> {
  const sc = await import('../../core/skill-catalog.ts');
  const publish = await sc.readMcpPublishSkills(ctx);
  sc.assertPublishEnabled(ctx, publish);
  const hostSource = 'default';
  if (opts.allowedSources !== null && (opts.allowedSources.size === 0 || !opts.allowedSources.has(hostSource))) {
    return [];
  }
  if (opts.sourceFilter && opts.sourceFilter !== hostSource) {
    return [];
  }
  const override = await sc.readMcpSkillsDir(ctx);
  const { dir } = sc.resolveSkillsDir(ctx, override);
  const { loadOrDeriveManifest } = await import('../../core/skill-manifest.ts');
  const { parseSkillFrontmatter } = await import('../../core/skill-frontmatter.ts');
  const { oneLineDescription } = await import('../../core/skill-description.ts');
  const { skills } = loadOrDeriveManifest(dir);

  const docs: SkillResolveDocument[] = [];
  for (const entry of skills) {
    const qualified_id = `host:${entry.name}`;
    if (opts.allowedSkillIds !== null && !matchesScopedSkillId({ qualified_id, source_id: hostSource, name: entry.name }, opts.allowedSkillIds)) continue;
    let raw: string;
    try {
      const filePath = sc.confineManifestPath(dir, entry);
      if (statSync(filePath).size > sc.MAX_SKILL_MD_BYTES) continue;
      raw = readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    if (Buffer.byteLength(raw, 'utf8') > sc.MAX_SKILL_MD_BYTES) continue;
    const fm = parseSkillFrontmatter(raw);
    if (ctx.remote !== false && fm?.private === true) continue;
    const body = sc.stripFrontmatterFence(raw);
    const description = oneLineDescription(fm?.raw ?? '', body);
    const triggers = Array.isArray(fm?.triggers) ? fm.triggers.filter((t): t is string => typeof t === 'string') : [];
    const lock_sha256 = computeSkillLockSha256({ qualified_id, name: entry.name, description, triggers, body });
    docs.push({
      qualified_id,
      name: entry.name,
      source_id: hostSource,
      lock_sha256,
      description,
      triggers,
      body,
    });
  }
  return docs;
}

/** MCP operation handler for `resolve_skills`. */
export async function resolveSkillsToolHandler(
  ctx: OperationContext,
  params: Record<string, unknown>,
  overrides: ResolveSkillsScopeOverrides = {},
): Promise<ResolveSkillsOutput> {
  if (typeof params.query !== 'string' || params.query.trim().length === 0) {
    throw invalidParam(ctx, 'resolve_skills', 'query', 'query must be a non-empty string describing the task.', { example: 'observatory dome calibration' });
  }
  const query = params.query.trim();
  if (query.length > RESOLVE_SKILLS_MAX_QUERY_CHARS) {
    throw invalidParam(ctx, 'resolve_skills', 'query', `query must be at most ${RESOLVE_SKILLS_MAX_QUERY_CHARS} characters.`, { example: 'observatory dome calibration' });
  }
  const limitRaw = params.limit === undefined ? DEFAULT_LIMIT : params.limit;
  if (typeof limitRaw !== 'number' || !Number.isSafeInteger(limitRaw) || limitRaw < 1 || limitRaw > MAX_LIMIT) {
    throw invalidParam(ctx, 'resolve_skills', 'limit', `limit must be an integer between 1 and ${MAX_LIMIT}.`, { example: 5 });
  }
  const sourceFilter = typeof params.source_id === 'string' && params.source_id.trim().length > 0 ? params.source_id.trim() : undefined;
  const includeExplain = params.include_explain === true;

  const grant = currentScopedGrant();
  const allowedSources = overrides.allowedSourceIds ?? (grant ? grantAllowedSources(grant) : null);
  const allowedSkillIds = overrides.allowedSkillIds ?? (grant?.allowed_skill_ids !== undefined ? new Set(grant.allowed_skill_ids) : null);
  const allowOwnerOnly = overrides.allowOwnerOnly ?? (grant ? grant.allow_owner_only === true : ctx.remote === false);
  const requestedAudience = params.audience === 'others' || params.audience === 'readers' || params.audience === 'all' ? params.audience : undefined;
  const grantAudience = grant ? (grant.skill_audience ?? 'others') : undefined;
  const audience: 'others' | 'readers' | 'all' = overrides.audience
    ?? (grantAudience !== undefined
      ? (requestedAudience === 'others' ? 'others' : grantAudience)
      : requestedAudience ?? 'readers');

  const compatibility = await import('../../core/shared-skills/compatibility.ts');
  const sharedActive = await compatibility.sharedCatalogActive(ctx);
  const authorizedDocs = sharedActive
    ? await loadSharedCatalogSkills(ctx, { sourceFilter, allowedSources, allowedSkillIds, audience, allowOwnerOnly })
    : await loadHostCatalogSkills(ctx, { sourceFilter, allowedSources, allowedSkillIds });

  return scoreAuthorizedSkills(query, authorizedDocs, { limit: limitRaw, includeExplain, cache: overrides.cache });
}
