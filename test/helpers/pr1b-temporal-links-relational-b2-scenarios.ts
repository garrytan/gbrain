/**
 * GST-6937 / GBFIX-281446 PR 1b dual-engine scenarios (PGLite + Docker PG16):
 *   1. B2 shared entity resolver cutoff + ACL/visibility + alias precedence + title shadowing + retirement chains
 *   2. link-validity temporalRelationshipFilterSql Findings #1 & #2 (>=360 differential fuzz cases vs JS oracle,
 *      0 mismatches, owner/member/labelledOnly ACL fast-path vs fallback invariance, years 0001..0999)
 *   3. relational-recall Findings #4 & #5 routed through B2 shared entity resolver
 *   4. think/gather until/beforeDate propagation (pages, undated pages, takes, anchor, graph, remote ACL)
 *   5. persistence/held-reads p1/red-team#6 cutoff-aware held checks
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import * as entitiesResolve from '../../src/core/entities/resolve.ts';
import * as linkValidity from '../../src/core/link-validity.ts';
import {
  buildRelationshipState, edgeMatchesTemporal, parseDuring, parseStrictUtcMicros, relationSemantics, setPackRelationSemantics, statusAt, strictUtcCutoffDay,
  type AssertionEvidence, type EdgeStatusFilter, type TransitionEvidence, type TransitionProducer,
} from '../../src/core/link-validity.ts';
import { capabilityMissing } from '../../src/core/engine-capability-errors.ts';
import { refreshRelationships } from '../../src/core/link-relationships.ts';
import { buildRelationalArm, searchTakesWithTemporalBounds, traversePathsWithTemporalBounds } from '../../src/core/search/relational-recall.ts';
import { runGather } from '../../src/core/think/gather.ts';
import { parseTemporalWindow } from '../../src/core/think/temporal-window.ts';
import { readHeldCoverage, readHeldPages, stampHeldHits } from '../../src/core/persistence/held-reads.ts';
import { GIT_HOLD_OP, GIT_HOLD_SUMMARY_OP, type GitHoldRecord } from '../../src/core/persistence/sync-holds.ts';
import { privatePagesFilterForCaller, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { isEngineCapabilityRefusal } from '../../src/core/engine-capability-refusal.ts';
import { coverageRelevance } from '../../src/core/search/retrieval-coverage.ts';
import { importFromContent } from '../../src/core/import-file.ts';

const CUTOFF = '2026-01-15T23:59:59.999Z';
const PRE_DATE = '2026-01-10T12:00:00Z';
const POST_DATE = '2026-02-10T12:00:00Z';

async function seedPage(
  engine: BrainEngine,
  slug: string,
  opts: {
    sourceId?: string;
    type?: string;
    title?: string;
    body?: string;
    effectiveDate?: string | null;
    updatedAt?: string;
    frontmatter?: Record<string, unknown>;
  } = {},
): Promise<number> {
  const sourceId = opts.sourceId ?? 'default';
  const page = await engine.putPage(
    slug,
    {
      type: opts.type ?? 'company',
      title: opts.title ?? slug.split('/').pop() ?? slug,
      compiled_truth: opts.body ?? `Notes about ${opts.title ?? slug}.`,
      timeline: '',
      frontmatter: opts.frontmatter ?? {},
    },
    { sourceId },
  );
  if (opts.effectiveDate === null) {
    const ts = opts.updatedAt ?? PRE_DATE;
    await engine.executeRaw(
      'UPDATE pages SET effective_date = NULL, effective_date_source = NULL, updated_at = $3::text::timestamptz, created_at = $3::text::timestamptz, text_projection_revision = knowledge_revision WHERE source_id = $1 AND slug = $2',
      [sourceId, slug, ts],
    );
  } else {
    const ts = opts.effectiveDate ?? PRE_DATE;
    await engine.executeRaw(
      'UPDATE pages SET effective_date = $3::text::timestamptz, updated_at = $3::text::timestamptz, created_at = $3::text::timestamptz, text_projection_revision = knowledge_revision WHERE source_id = $1 AND slug = $2',
      [sourceId, slug, ts],
    );
  }
  return page.id;
}

const withSessionTz = <T>(engine: BrainEngine, tz: string, fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
  engine.transaction(async tx => { await tx.executeRaw(`SET LOCAL TIME ZONE '${tz}'`); return fn(tx); });

async function ensureSource(engine: BrainEngine, id: string): Promise<void> {
  await engine.executeRaw(
    "INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}') ON CONFLICT (id) DO NOTHING",
    [id, `/tmp/${id}`],
  );
}

/** Deterministic PRNG (Mulberry32) so >=360 fuzz cases are reproducible across PGLite & PG16. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function getTemporalFilterFn() {
  const fn = (linkValidity as Record<string, unknown>).temporalRelationshipFilterSql;
  expect(typeof fn).toBe('function');
  return fn as (
    linkAlias: string,
    opts: Record<string, unknown>,
    params: unknown[],
  ) => string;
}

export async function scenarioB2EntityResolverCutoffAndPrivacy(engine: BrainEngine): Promise<void> {
  const src = 'b2-resolve-src';
  await ensureSource(engine, src);
  // Finding #4: post-cutoff and private retired pages pointing superseded_by to a pre-cutoff public page
  await seedPage(engine, 'companies/acme-live', { sourceId: src, type: 'company', title: 'Acme Live', effectiveDate: PRE_DATE });
  await seedPage(engine, 'companies/acme-post-ret', {
    sourceId: src, type: 'company', title: 'Acme Post Ret', effectiveDate: POST_DATE,
    frontmatter: { superseded_by: 'companies/acme-live' },
  });
  await seedPage(engine, 'companies/acme-priv-ret', {
    sourceId: src, type: 'company', title: 'Acme Priv Ret', effectiveDate: PRE_DATE,
    frontmatter: { visibility: 'private', superseded_by: 'companies/acme-live' },
  });
  await seedPage(engine, 'companies/acme-pre-to-post', {
    sourceId: src, type: 'company', title: 'Acme Pre To Post', effectiveDate: PRE_DATE,
    frontmatter: { superseded_by: 'companies/acme-future-target' },
  });
  await seedPage(engine, 'companies/acme-future-target', {
    sourceId: src, type: 'company', title: 'Acme Future Target', effectiveDate: POST_DATE,
  });
  await seedPage(engine, 'companies/acme-pre-to-priv', {
    sourceId: src, type: 'company', title: 'Acme Pre To Priv', effectiveDate: PRE_DATE,
    frontmatter: { superseded_by: 'companies/acme-priv-target' },
  });
  await seedPage(engine, 'companies/acme-priv-target', {
    sourceId: src, type: 'company', title: 'Acme Priv Target', effectiveDate: PRE_DATE,
    frontmatter: { visibility: 'private' },
  });
  await seedPage(engine, 'companies/acme-pre-to-pre', {
    sourceId: src, type: 'company', title: 'Acme Pre To Pre', effectiveDate: PRE_DATE,
    frontmatter: { superseded_by: 'companies/acme-live' },
  });
  const resolveWithOpts = entitiesResolve.resolveEntitySlugWithSource as (
    eng: BrainEngine, sid: string, raw: string, opts?: Record<string, unknown>,
  ) => Promise<entitiesResolve.ResolveResult | null>;
  const followRet = entitiesResolve.followRetirement as (
    eng: BrainEngine, sid: string, slug: string, privacy?: string, opts?: Record<string, unknown>,
  ) => Promise<{ slug: string; type: string | null } | null>;
  // Post-cutoff retired page MUST NOT resolve to pre-cutoff target under beforeDate
  const postRet = await resolveWithOpts(engine, src, 'companies/acme-post-ret', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(postRet?.source).toBe('fallback_slugify');
  expect(await followRet(engine, src, 'companies/acme-post-ret', 'none', { beforeDate: CUTOFF, beforeDateInclusive: true })).toBeNull();
  // Private retired page MUST NOT resolve under excludePrivate: true
  const privRet = await resolveWithOpts(engine, src, 'companies/acme-priv-ret', { beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true });
  expect(privRet?.source).toBe('fallback_slugify');
  expect(await followRet(engine, src, 'companies/acme-priv-ret', 'caller', { beforeDate: CUTOFF, beforeDateInclusive: true })).toBeNull();
  // Pre-cutoff retired page pointing to post-cutoff target MUST NOT leak target
  const preToPost = await resolveWithOpts(engine, src, 'companies/acme-pre-to-post', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(preToPost?.source).toBe('fallback_slugify');
  // Pre-cutoff retired page pointing to private target MUST NOT leak target under excludePrivate: true
  const preToPriv = await resolveWithOpts(engine, src, 'companies/acme-pre-to-priv', { beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true });
  expect(preToPriv?.source).toBe('fallback_slugify');
  // Positive control: pre-cutoff public retired page -> pre-cutoff public target DOES resolve
  const preToPre = await resolveWithOpts(engine, src, 'companies/acme-pre-to-pre', { beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true });
  expect(preToPre).toEqual({ slug: 'companies/acme-live', source: 'exact_page' });
  // Finding #5: page_aliases origin precedence (frontmatter > declared > subject) & title shadowing
  await seedPage(engine, 'companies/orbit-declared', { sourceId: src, type: 'company', title: 'Orbit Declared', effectiveDate: PRE_DATE });
  await seedPage(engine, 'companies/orbit-post-fm', { sourceId: src, type: 'company', title: 'Orbit Post Frontmatter', effectiveDate: POST_DATE });
  await engine.replaceDerivedAliases('companies/orbit-declared', src, [
    { alias_norm: 'orbit', origin: 'declared', case_sensitive: false, alias_text: 'Orbit' },
  ]);
  await engine.setPageAliases('companies/orbit-post-fm', src, ['orbit']);
  // Without cutoff, post-cutoff frontmatter alias wins over declared alias
  const noCutoffAlias = await resolveWithOpts(engine, src, 'Orbit');
  expect(noCutoffAlias).toEqual({ slug: 'companies/orbit-post-fm', source: 'alias_exact' });
  // With cutoff, post-cutoff frontmatter alias is excluded so pre-cutoff declared alias wins!
  const cutoffAlias = await resolveWithOpts(engine, src, 'Orbit', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(cutoffAlias).toEqual({ slug: 'companies/orbit-declared', source: 'alias_exact' });
  // Title-shadowing: post-cutoff page titled "Beacon" MUST NOT shadow pre-cutoff declared alias "beacon"
  await seedPage(engine, 'companies/beacon-crm', { sourceId: src, type: 'company', title: 'CRM record: Beacon', effectiveDate: PRE_DATE });
  await engine.replaceDerivedAliases('companies/beacon-crm', src, [
    { alias_norm: 'beacon', origin: 'subject', case_sensitive: false, alias_text: 'Beacon' },
  ]);
  await seedPage(engine, 'companies/beacon-future-title', { sourceId: src, type: 'company', title: 'Beacon', effectiveDate: POST_DATE });
  const beaconCutoff = await resolveWithOpts(engine, src, 'Beacon', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(beaconCutoff).toEqual({ slug: 'companies/beacon-crm', source: 'alias_exact' });
  // Pre-cutoff public title shadowing STILL shadows pre-cutoff subject alias
  await seedPage(engine, 'companies/horizon-crm', { sourceId: src, type: 'company', title: 'CRM record: Horizon', effectiveDate: PRE_DATE });
  await engine.replaceDerivedAliases('companies/horizon-crm', src, [
    { alias_norm: 'horizon', origin: 'subject', case_sensitive: false, alias_text: 'Horizon' },
  ]);
  await seedPage(engine, 'companies/horizon-main', { sourceId: src, type: 'company', title: 'Horizon', effectiveDate: PRE_DATE });
  const horizonCutoff = await resolveWithOpts(engine, src, 'Horizon', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(horizonCutoff?.slug).toBe('companies/horizon-main');
  // Private page titled "Stealth" MUST NOT shadow pre-cutoff public subject alias under excludePrivate: true
  await seedPage(engine, 'companies/stealth-crm', { sourceId: src, type: 'company', title: 'CRM record: Stealth', effectiveDate: PRE_DATE });
  await engine.replaceDerivedAliases('companies/stealth-crm', src, [
    { alias_norm: 'stealth', origin: 'subject', case_sensitive: false, alias_text: 'Stealth' },
  ]);
  await seedPage(engine, 'companies/stealth-priv', {
    sourceId: src, type: 'company', title: 'Stealth', effectiveDate: PRE_DATE, frontmatter: { visibility: 'private' },
  });
  const stealthRemote = await resolveWithOpts(engine, src, 'Stealth', { beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true });
  expect(stealthRemote).toEqual({ slug: 'companies/stealth-crm', source: 'alias_exact' });
  // B2 namesake isolation: post-cutoff namesake MUST NOT turn unambiguous pre-cutoff bare name or basename into ambiguity
  await seedPage(engine, 'people/carol-example', { sourceId: src, type: 'person', title: 'Carol Example', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/carol-future', { sourceId: src, type: 'person', title: 'Carol Future', effectiveDate: POST_DATE });
  await seedPage(engine, 'companies/carol-example', { sourceId: src, type: 'company', title: 'Carol Example', effectiveDate: POST_DATE });
  expect(await resolveWithOpts(engine, src, 'Carol', { beforeDate: CUTOFF, beforeDateInclusive: true }))
    .toEqual({ slug: 'people/carol-example', source: 'prefix_expansion' });
  expect(await resolveWithOpts(engine, src, 'Carol Example', { beforeDate: CUTOFF, beforeDateInclusive: true }))
    .toEqual({ slug: 'people/carol-example', source: 'fuzzy_match' });
  // Non-entity hijack: meeting/memo titled "Nimbus Example" MUST NOT hijack entity resolution under cutoff
  await seedPage(engine, 'meetings/nimbus-example', { sourceId: src, type: 'meeting', title: 'Nimbus Example', effectiveDate: PRE_DATE });
  const meetingHijack = await resolveWithOpts(engine, src, 'Nimbus Example', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(meetingHijack?.source).toBe('fallback_slugify');
  // Member ACL isolation: readable_by page visible to authorized member, hidden from unauthorized member
  await seedPage(engine, 'companies/vault-example', {
    sourceId: src, type: 'company', title: 'Vault Example', effectiveDate: PRE_DATE,
    frontmatter: { readable_by: ['member:alice-example'] },
  });
  const asAlice = await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true, restricted: true }, () =>
    resolveWithOpts(engine, src, 'Vault Example', { beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true }));
  expect(asAlice?.slug).toBe('companies/vault-example');
  const asBob = await withCallerAccess({ identity: ['member:bob-example'], hidePrivate: true, restricted: true }, () =>
    resolveWithOpts(engine, src, 'Vault Example', { beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true }));
  expect(asBob?.source).toBe('fallback_slugify');
  // Missing page_aliases table guard under beforeDate: falls through cleanly without throwing
  const missingAliasEngine = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes('page_aliases')) {
            const err = new Error('relation "page_aliases" does not exist') as Error & { code: string };
            err.code = '42P01';
            throw err;
          }
          return target.executeRaw(sql, params);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const survivedMissingTable = await resolveWithOpts(missingAliasEngine, src, 'Carol Example', { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(survivedMissingTable).toEqual({ slug: 'people/carol-example', source: 'fuzzy_match' });
  // until convenience option (including empty string & max year 9999-12-31)
  expect(await resolveWithOpts(engine, src, 'Carol', { until: '2026-01-15' }))
    .toEqual({ slug: 'people/carol-example', source: 'prefix_expansion' });
  expect(await resolveWithOpts(engine, src, 'companies/acme-live', { until: '' }))
    .toEqual({ slug: 'companies/acme-live', source: 'exact_page' });
  expect(await resolveWithOpts(engine, src, 'companies/acme-live', { until: '9999-12-31' }))
    .toEqual({ slug: 'companies/acme-live', source: 'exact_page' });
  // An engine without raw SQL fails closed across all B2 entry points (specialist-batched#6)
  const noSqlEngine = {
    capabilities: new Set(['pages', 'links']),
    executeRaw: async () => { throw capabilityMissing('raw_sql', 'executeRaw'); },
  } as unknown as BrainEngine;
  for (const fn of [
    () => resolveWithOpts(noSqlEngine, src, 'Carol', { beforeDate: CUTOFF }),
    () => entitiesResolve.findPrefixCandidates(noSqlEngine, src, 'carol', { beforeDate: CUTOFF, beforeDateInclusive: true }),
    () => followRet(noSqlEngine, src, 'companies/acme-live', 'none', { liveReadPolicy: true }),
    () => entitiesResolve.entityReferenceCandidates(noSqlEngine, src, 'Carol', { beforeDate: CUTOFF, beforeDateInclusive: true }),
  ]) {
    let refusal: unknown;
    try { await fn(); } catch (e) { refusal = e; }
    expect(isEngineCapabilityRefusal(refusal)).toBe(true);
  }
  const throwingExecEngine = {
    executeRaw: async () => { throw capabilityMissing('raw_sql', 'executeRaw'); },
  } as unknown as BrainEngine;
  let prefixThrowErr: unknown;
  try {
    await entitiesResolve.findPrefixCandidates(throwingExecEngine, src, 'carol', { beforeDate: CUTOFF, beforeDateInclusive: true });
  } catch (e) { prefixThrowErr = e; }
  expect(isEngineCapabilityRefusal(prefixThrowErr)).toBe(true);
  // red-team#7: findPrefixCandidates connection_count excludes post-cutoff & private neighbors/origins
  await seedPage(engine, 'people/zoe-one', { sourceId: src, type: 'person', title: 'Zoe One', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/zoe-two', { sourceId: src, type: 'person', title: 'Zoe Two', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/zoe-post-nb', { sourceId: src, type: 'person', title: 'Zoe Post Neighbor', effectiveDate: POST_DATE });
  await seedPage(engine, 'notes/zoe-priv-nb', { sourceId: src, type: 'note', title: 'Zoe Priv Note', effectiveDate: PRE_DATE, frontmatter: { visibility: 'private' } });
  await engine.addLink('people/zoe-two', 'people/zoe-post-nb', 'post link', 'related', 'markdown', 'people/zoe-post-nb', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('people/zoe-two', 'notes/zoe-priv-nb', 'priv link', 'related', 'markdown', 'notes/zoe-priv-nb', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const zoeCands = await entitiesResolve.findPrefixCandidates(engine, src, 'zoe', {
    beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true,
  });
  expect(zoeCands.map(c => ({ slug: c.slug, count: Number(c.connection_count) }))).toEqual([
    { slug: 'people/zoe-one', count: 0 },
    { slug: 'people/zoe-two', count: 0 },
  ]);
  // specialist-batched#8: resolveStrictEntityReference, entityReferenceCandidates, followRetirement under minTrust, quarantine, archived source
  await seedPage(engine, 'people/quar-entity', {
    sourceId: src, type: 'person', title: 'Quar Entity', effectiveDate: PRE_DATE,
    frontmatter: { quarantine: true },
  });
  await seedPage(engine, 'people/low-trust-entity', {
    sourceId: src, type: 'person', title: 'Low Trust Entity', effectiveDate: PRE_DATE,
  });
  await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE source_id = $1 AND slug = 'people/low-trust-entity'`, [src]);
  expect((await entitiesResolve.resolveStrictEntityReference(engine, src, 'people/quar-entity', { liveReadPolicy: true })).slug).toBeNull();
  expect((await entitiesResolve.resolveStrictEntityReference(engine, src, 'people/low-trust-entity', { minTrust: 'operator_curated' })).slug).toBeNull();
  expect(await entitiesResolve.entityReferenceCandidates(engine, src, 'Quar Entity', { liveReadPolicy: true })).not.toContain('people/quar-entity');
  expect(await entitiesResolve.entityReferenceCandidates(engine, src, 'Low Trust Entity', { minTrust: 'operator_curated' })).not.toContain('people/low-trust-entity');
  expect(await followRet(engine, src, 'people/quar-entity', 'none', { liveReadPolicy: true })).toBeNull();
  expect(await followRet(engine, src, 'people/low-trust-entity', 'none', { minTrust: 'operator_curated' })).toBeNull();
  const archSrc = 'b2-archived-src';
  await ensureSource(engine, archSrc);
  await seedPage(engine, 'people/arch-person', { sourceId: archSrc, type: 'person', title: 'Arch Person', effectiveDate: PRE_DATE });
  await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [archSrc]);
  expect(await followRet(engine, archSrc, 'people/arch-person', 'none', { liveReadPolicy: true })).toBeNull();
  expect((await entitiesResolve.resolveStrictEntityReference(engine, archSrc, 'people/arch-person', { liveReadPolicy: true })).slug).toBeNull();
  // p2/specialist-batched#7 + adversarial-native#6: malformed beforeDate throws TypeError up front; bare YYYY-MM-DD stays UTC under non-UTC session TZ
  for (const bad of ['not-a-date', '2026-02-30', '0000-01-01']) {
    await expect(resolveWithOpts(engine, src, 'Carol', { beforeDate: bad })).rejects.toThrow(TypeError);
  }
  await seedPage(engine, 'people/tz-early-b2', { sourceId: src, type: 'person', title: 'Tz Early B2', effectiveDate: '2026-01-15T02:00:00Z' });
  await withSessionTz(engine, 'America/Los_Angeles', async tx => {
    expect((await resolveWithOpts(tx, src, 'Tz Early B2', { beforeDate: '2026-01-15', beforeDateInclusive: false }))?.source).toBe('fallback_slugify');
  });
  expect((await resolveWithOpts(engine, src, 'Tz Early B2', { beforeDate: '2026-01-14T00:00:00Z', beforeDateInclusive: true, until: '2026-12-31' }))?.source).toBe('fallback_slugify');
  // outside-voice#2: internal world-visibility strict resolution (forCaller=false) keeps private title shadowing so facts never misattach to a CRM alias
  await seedPage(engine, 'companies/shadow-vault-priv', {
    sourceId: src, type: 'company', title: 'Shadow Vault Co', effectiveDate: PRE_DATE,
    frontmatter: { visibility: 'private' },
  });
  await seedPage(engine, 'companies/crm-shadow-vault', {
    sourceId: src, type: 'company', title: 'CRM Record Shadow Vault', effectiveDate: PRE_DATE,
  });
  await engine.executeRaw(
    `INSERT INTO page_aliases (source_id, slug, alias_norm, alias_text, origin) VALUES ($1, 'companies/crm-shadow-vault', 'shadow vault co', 'Shadow Vault Co', 'declared') ON CONFLICT DO NOTHING`,
    [src],
  );
  const worldStrict = await entitiesResolve.resolveStrictEntityReference(engine, src, 'Shadow Vault Co', { excludePrivate: true });
  expect(worldStrict.slug).toBeNull();
  const callerRemote = await resolveWithOpts(engine, src, 'Shadow Vault Co', { excludePrivate: true, forCaller: true, beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(callerRemote?.slug).toBe('companies/crm-shadow-vault');
}

export async function scenarioLinkValidityFinding1AclAndYear0001(engine: BrainEngine): Promise<void> {
  const temporalFilterSql = getTemporalFilterFn();
  const src = 'lv-acl-src';
  await ensureSource(engine, src);
  // Finding #6: dateLiteral handles years 0001..0999 safely without TypeError, rejects invalid/injection dates
  const p0 = [] as unknown[];
  const sql500 = temporalFilterSql('l', { status: 'live', asOf: '0500-06-15', beforeDate: '0500-06-15T23:59:59Z', beforeDateInclusive: true }, p0);
  expect(sql500).toContain("DATE '0500-06-15'");
  expect(temporalFilterSql('l', { status: 'live', asOf: '0400-02-29', beforeDate: '0400-02-29T23:59:59Z', beforeDateInclusive: true }, [])).toContain("DATE '0400-02-29'");
  expect(temporalFilterSql('l', { status: 'live', asOf: '0001-01-01', beforeDate: '0001-01-01T23:59:59Z', beforeDateInclusive: true }, [])).toContain("DATE '0001-01-01'");
  expect(() => temporalFilterSql('l', { status: 'live', asOf: '0000-01-01', beforeDate: CUTOFF }, [])).toThrow(TypeError);
  expect(() => temporalFilterSql('l', { status: 'live', asOf: '0500-02-29', beforeDate: CUTOFF }, [])).toThrow(TypeError);
  expect(() => temporalFilterSql('l', { status: 'live', asOf: "0500-01-01'; DROP TABLE links; --", beforeDate: CUTOFF }, [])).toThrow(TypeError);
  // Execute year-0500 filter against real DB (PGLite + PG16)
  const fromId = await seedPage(engine, 'people/alice-acl', { sourceId: src, type: 'person', title: 'Alice ACL', effectiveDate: PRE_DATE });
  const toId = await seedPage(engine, 'companies/acme-acl', { sourceId: src, type: 'company', title: 'Acme ACL', effectiveDate: PRE_DATE });
  const privOriginId = await seedPage(engine, 'notes/priv-origin-acl', {
    sourceId: src, type: 'note', title: 'Private Origin', effectiveDate: PRE_DATE,
    frontmatter: { visibility: 'private', readable_by: ['member:alice-example'] },
  });
  const postPubOriginId = await seedPage(engine, 'notes/post-pub-origin-acl', {
    sourceId: src, type: 'note', title: 'Post Public Origin', effectiveDate: POST_DATE,
  });
  // Pre-cutoff: public present assertion on alice->acme + private (member:alice-example) end transition 2025-06-01
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'works_at', 'works at acme', 'markdown', $1, 'present')`,
    [fromId, toId],
  );
  await engine.executeRaw(
    `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id, created_at)
     VALUES ($1, $2, $3, 'works_at', 'end', DATE '2025-06-01', 'explicit', $4, $5::timestamptz)`,
    [src, fromId, toId, privOriginId, PRE_DATE],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: toId, link_type: 'works_at' }]);
  const evalFilter = async (opts: Record<string, unknown>): Promise<boolean> => {
    const params: unknown[] = [fromId, toId];
    const pred = temporalFilterSql('l', opts, params);
    const rows = await engine.executeRaw<{ ok: boolean }>(
      `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' AND l.origin_page_id = $1 LIMIT 1`,
      params,
    );
    return rows[0]?.ok === true;
  };
  // Verify year 0500 executes cleanly on live DB
  expect(typeof await evalFilter({ status: 'live', asOf: '0500-06-15', beforeDate: CUTOFF, beforeDateInclusive: true })).toBe('boolean');
  const callers: Array<{ name: string; access: Parameters<typeof withCallerAccess>[0] }> = [
    { name: 'anonymous', access: { identity: [], hidePrivate: true, restricted: true } },
    { name: 'owner', access: { identity: ['member:alice-example'], owner: true, lineage: true, hidePrivate: false, restricted: true } },
    { name: 'member', access: { identity: ['member:alice-example'], hidePrivate: false, restricted: true } },
    { name: 'labelledOnly', access: { identity: ['member:alice-example'], labelledOnly: true, hidePrivate: true, restricted: true } },
  ];
  // Record BEFORE post-cutoff public write for both default (world) and explicit caller-scoped originPublicFilter
  const beforeDefault = new Map<string, boolean>();
  const beforeCaller = new Map<string, boolean>();
  for (const c of callers) {
    beforeDefault.set(c.name, await withCallerAccess(c.access, () =>
      evalFilter({ status: 'live', asOf: '2026-01-15', excludePrivate: true, beforeDate: CUTOFF, beforeDateInclusive: true })));
    beforeCaller.set(c.name, await withCallerAccess(c.access, () =>
      evalFilter({ status: 'live', asOf: '2026-01-15', excludePrivate: true, beforeDate: CUTOFF, beforeDateInclusive: true, originPublicFilter: privatePagesFilterForCaller })));
  }
  // Now perform a POST-CUTOFF public write on the same relationship + refresh link_relationships!
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'works_at', 'post cutoff note', 'markdown', $3, 'present')`,
    [fromId, toId, postPubOriginId],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: toId, link_type: 'works_at' }]);
  // Finding #1 invariant: post-cutoff public write MUST NOT flip pre-cutoff answer for ANY caller (default OR caller-scoped)!
  for (const c of callers) {
    const afterDefault = await withCallerAccess(c.access, () =>
      evalFilter({ status: 'live', asOf: '2026-01-15', excludePrivate: true, beforeDate: CUTOFF, beforeDateInclusive: true }));
    expect(afterDefault).toBe(beforeDefault.get(c.name)!);
    const afterCaller = await withCallerAccess(c.access, () =>
      evalFilter({ status: 'live', asOf: '2026-01-15', excludePrivate: true, beforeDate: CUTOFF, beforeDateInclusive: true, originPublicFilter: privatePagesFilterForCaller }));
    expect(afterCaller).toBe(beforeCaller.get(c.name)!);
  }
  // And verify owner/member caller-scoped filter actually honored the readable private end transition (so it is false, not live)
  expect(beforeCaller.get('owner')).toBe(false);
  expect(beforeCaller.get('anonymous')).toBe(true);
  // red-team#8: SQL size with excludePrivate + privatePagesFilterForCaller stays compact (< 60 KB)
  const sizeParams: unknown[] = [];
  const compactSql = withCallerAccess(callers[2]!.access, () =>
    temporalFilterSql('l', {
      status: 'live', asOf: '2026-01-15', excludePrivate: true,
      beforeDate: CUTOFF, beforeDateInclusive: true, originPublicFilter: privatePagesFilterForCaller,
    }, sizeParams));
  expect(compactSql.length).toBeLessThan(60_000);
  // red-team#6 (a): link whose sole origin_page_id is post-cutoff MUST NOT match temporalRelationshipFilterSql (live or all)
  const postOnlyTargetId = await seedPage(engine, 'companies/post-only-origin-co', {
    sourceId: src, type: 'company', title: 'Post Only Origin Co', effectiveDate: PRE_DATE,
  });
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'works_at', 'sole post origin', 'markdown', $3, 'present')`,
    [fromId, postOnlyTargetId, postPubOriginId],
  );
  for (const st of ['live', 'all'] as const) {
    const p: unknown[] = [fromId, postOnlyTargetId];
    const pred = temporalFilterSql('l', { status: st, beforeDate: CUTOFF, beforeDateInclusive: true }, p);
    const rows = await engine.executeRaw<{ ok: boolean }>(
      `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at'`,
      p,
    );
    expect(rows.every(r => r.ok === false)).toBe(true);
  }
  // red-team#6 (b): unset beforeDate with custom originPublicFilter MUST preserve caller ACL (never silently drop to world-only)
  const ownerNoCutoff = await withCallerAccess(callers[1]!.access, async () => {
    const p: unknown[] = [fromId, toId];
    const pred = temporalFilterSql('l', { status: 'live', asOf: '2026-01-15', excludePrivate: true, originPublicFilter: privatePagesFilterForCaller }, p);
    const rows = await engine.executeRaw<{ ok: boolean }>(
      `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' AND l.origin_page_id = $1 LIMIT 1`,
      p,
    );
    return rows[0]?.ok === true;
  });
  expect(ownerNoCutoff).toBe(false);
  // specialist-batched#1: pack-declared link type with quotes MUST be parameterized, never SQL-interpolated
  try {
    setPackRelationSemantics(new Map([["x']) OR TRUE --", 'state']]));
    const p: unknown[] = [];
    const pred = temporalFilterSql('l', { status: 'live', beforeDate: CUTOFF, beforeDateInclusive: true }, p);
    expect(pred).not.toContain('OR TRUE');
    expect(p.some(v => Array.isArray(v) && v.includes("x']) OR TRUE --"))).toBe(true);
    const pExec: unknown[] = [fromId, toId];
    const predExec = temporalFilterSql('l', { status: 'live', beforeDate: CUTOFF, beforeDateInclusive: true }, pExec);
    const execRows = await engine.executeRaw<{ ok: boolean }>(
      `SELECT (${predExec}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' AND l.origin_page_id = $1 LIMIT 1`,
      pExec,
    );
    expect(execRows.length).toBe(1);
  } finally {
    setPackRelationSemantics(new Map());
  }
  // specialist-batched#2: unprimed read preserves pack-declared state semantics ('board_member') across post-cutoff writes
  const bmTargetId = await seedPage(engine, 'companies/pack-board-co', {
    sourceId: src, type: 'company', title: 'Pack Board Co', effectiveDate: PRE_DATE,
  });
  try {
    setPackRelationSemantics(new Map([['board_member', 'state']]));
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
       VALUES ($1, $2, 'board_member', 'was board member', 'markdown', $1, 'past')`,
      [fromId, bmTargetId],
    );
    await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: bmTargetId, link_type: 'board_member' }]);
  } finally {
    setPackRelationSemantics(new Map());
  }
  const evalBm = async () => {
    const p: unknown[] = [fromId, bmTargetId];
    const pred = temporalFilterSql('l', { status: 'live', asOf: '2026-01-15', beforeDate: CUTOFF, beforeDateInclusive: true }, p);
    const rows = await engine.executeRaw<{ ok: boolean }>(
      `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'board_member' AND l.origin_page_id = $1 LIMIT 1`,
      p,
    );
    return rows[0]?.ok === true;
  };
  expect(await evalBm()).toBe(false);
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'board_member', 'post rejoined', 'markdown', $3, 'present')`,
    [fromId, bmTargetId, postPubOriginId],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: bmTargetId, link_type: 'board_member' }]);
  expect(await evalBm()).toBe(false);
  // specialist-batched#7: omitted asOf UTC midnight inclusive vs exclusive boundary for live & ended
  const midTargetId = await seedPage(engine, 'companies/midnight-co', {
    sourceId: src, type: 'company', title: 'Midnight Co', effectiveDate: PRE_DATE,
  });
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'works_at', 'worked until 2026-01-16', 'markdown', $1, 'present')`,
    [fromId, midTargetId],
  );
  await engine.executeRaw(
    `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id, created_at)
     VALUES ($1, $2, $3, 'works_at', 'end', DATE '2026-01-16', 'explicit', $2, $4::timestamptz)`,
    [src, fromId, midTargetId, PRE_DATE],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: midTargetId, link_type: 'works_at' }]);
  const evalMidnight = async (status: EdgeStatusFilter, inclusive: boolean) => {
    const p: unknown[] = [fromId, midTargetId];
    const pred = temporalFilterSql('l', { status, beforeDate: '2026-01-16T00:00:00.000Z', beforeDateInclusive: inclusive }, p);
    const rows = await engine.executeRaw<{ ok: boolean }>(
      `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' AND l.origin_page_id = $1 LIMIT 1`,
      p,
    );
    return rows[0]?.ok === true;
  };
  expect(await evalMidnight('live', false)).toBe(true);
  expect(await evalMidnight('live', true)).toBe(false);
  expect(await evalMidnight('ended', false)).toBe(false);
  expect(await evalMidnight('ended', true)).toBe(true);
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'works_at', 'post note', 'markdown', $3, 'present')`,
    [fromId, midTargetId, postPubOriginId],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: midTargetId, link_type: 'works_at' }]);
  expect(await evalMidnight('live', false)).toBe(true);
  expect(await evalMidnight('live', true)).toBe(false);
  expect(await evalMidnight('ended', false)).toBe(false);
  expect(await evalMidnight('ended', true)).toBe(true);
  // red-team#10: parseDuring year 9999 boundary (9999, 9999-12, 9999-12-31) + live SQL evaluation
  expect(parseDuring('9999-12-31')).toEqual({ from: '9999-12-31', until: '10000-01-01' });
  expect(parseDuring('9999-12')).toEqual({ from: '9999-12-01', until: '10000-01-01' });
  expect(parseDuring('9999')).toEqual({ from: '9999-01-01', until: '10000-01-01' });
  const d9999Params: unknown[] = [fromId, toId];
  const d9999Pred = temporalFilterSql('l', { during: parseDuring('9999-12-31')!, beforeDate: CUTOFF, beforeDateInclusive: true }, d9999Params);
  const d9999Rows = await engine.executeRaw<{ ok: boolean }>(
    `SELECT (${d9999Pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' AND l.origin_page_id = $1 LIMIT 1`,
    d9999Params,
  );
  expect(d9999Rows.length).toBe(1);
  // p2/specialist-batched#4: event link ('founded') with dream end + later explicit end stays invariant across post-cutoff writes
  const evTargetId = await seedPage(engine, 'companies/founded-dream-co', { sourceId: src, type: 'company', title: 'Founded Dream Co', effectiveDate: PRE_DATE });
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'founded', 'founded company', 'markdown', $1, 'present')`,
    [fromId, evTargetId],
  );
  await engine.executeRaw(
    `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id, created_at)
     VALUES ($1, $2, $3, 'founded', 'end', DATE '2021-01-01', 'dream', $2, $4::timestamptz),
            ($1, $2, $3, 'founded', 'end', DATE '2024-01-01', 'explicit', $2, $4::timestamptz)`,
    [src, fromId, evTargetId, PRE_DATE],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: evTargetId, link_type: 'founded' }]);
  const evalEv = async () => {
    const p: unknown[] = [fromId, evTargetId];
    const pred = temporalFilterSql('l', { status: 'live', asOf: '2022-01-01', beforeDate: CUTOFF, beforeDateInclusive: true }, p);
    const r = await engine.executeRaw<{ ok: boolean }>(`SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'founded' AND l.origin_page_id = $1 LIMIT 1`, p);
    return r[0]?.ok === true;
  };
  expect(await evalEv()).toBe(true);
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'founded', 'post note', 'markdown', $3, 'present')`,
    [fromId, evTargetId, postPubOriginId],
  );
  await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: evTargetId, link_type: 'founded' }]);
  expect(await evalEv()).toBe(true);
  // adversarial-native#6 & #7: bare YYYY-MM-DD stays UTC under America/Los_Angeles; sub-ms exclusive cutoff day matches Postgres
  expect(strictUtcCutoffDay('2025-06-02T00:00:00.000500Z', false)).toBe('2025-06-02');
  expect(strictUtcCutoffDay('2025-06-02T00:00:00Z', false)).toBe('2025-06-01');
  expect(parseStrictUtcMicros('0400-02-29').iso).toBe('0400-02-29T00:00:00Z');
  expect(() => parseStrictUtcMicros('2026-02-30')).toThrow(TypeError);
  await withSessionTz(engine, 'America/Los_Angeles', async tx => {
    const p: unknown[] = [fromId, midTargetId];
    const pred = temporalFilterSql('l', { status: 'live', beforeDate: '2026-01-16', beforeDateInclusive: false }, p);
    const r = await tx.executeRaw<{ ok: boolean }>(`SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' AND l.origin_page_id = $1 LIMIT 1`, p);
    expect(r[0]?.ok).toBe(true);
  });
  // red-team#2 (cross-source origin) & red-team#4 (anonymous withCallerAccess fast path)
  await ensureSource(engine, 'lv-xsrc-a');
  await ensureSource(engine, 'lv-xsrc-b');
  const xFrom = await seedPage(engine, 'people/x-alice', { sourceId: 'lv-xsrc-a', type: 'person', title: 'X Alice', effectiveDate: PRE_DATE });
  const xMeet = await seedPage(engine, 'meetings/x-sync', { sourceId: 'lv-xsrc-b', type: 'meeting', title: 'X Sync', effectiveDate: PRE_DATE });
  await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense) VALUES ($1, $2, 'attended', 'met', 'markdown', $2, 'present')`, [xFrom, xMeet]);
  for (const o of [{ status: 'live' as const }, { status: 'all' as const }, { disabled: true }]) {
    const xp: unknown[] = [xFrom, xMeet];
    const r = await engine.executeRaw<{ ok: boolean }>(`SELECT (${temporalFilterSql('l', { ...o, beforeDate: CUTOFF, beforeDateInclusive: true }, xp)}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'attended'`, xp);
    expect(r[0]?.ok).toBe(true);
  }
  expect(withCallerAccess({}, () => temporalFilterSql('l', { status: 'live', beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true, originPublicFilter: privatePagesFilterForCaller }, []))).toContain('FROM link_relationships lr');
}

export async function scenarioLinkValidityDifferentialFuzz360(engine: BrainEngine): Promise<void> {
  const temporalFilterSql = getTemporalFilterFn();
  const src = 'lv-fuzz-src';
  await ensureSource(engine, src);
  const fromId = await seedPage(engine, 'people/fuzz-from', { sourceId: src, type: 'person', title: 'Fuzz From', effectiveDate: PRE_DATE });
  const toId = await seedPage(engine, 'companies/fuzz-to', { sourceId: src, type: 'company', title: 'Fuzz To', effectiveDate: PRE_DATE });
  const prePub1 = await seedPage(engine, 'notes/fuzz-pre-pub-1', { sourceId: src, type: 'note', title: 'Pre Pub 1', effectiveDate: PRE_DATE });
  const prePub2 = await seedPage(engine, 'notes/fuzz-pre-pub-2', { sourceId: src, type: 'note', title: 'Pre Pub 2', effectiveDate: PRE_DATE });
  const prePriv = await seedPage(engine, 'notes/fuzz-pre-priv', {
    sourceId: src, type: 'note', title: 'Pre Priv', effectiveDate: PRE_DATE, frontmatter: { visibility: 'private' },
  });
  const postPub = await seedPage(engine, 'notes/fuzz-post-pub', { sourceId: src, type: 'note', title: 'Post Pub', effectiveDate: POST_DATE });
  const postPriv = await seedPage(engine, 'notes/fuzz-post-priv', {
    sourceId: src, type: 'note', title: 'Post Priv', effectiveDate: POST_DATE, frontmatter: { visibility: 'private' },
  });
  const rng = mulberry32(0x6937_1b01);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)]!;
  const linkTypes = ['works_at', 'works_at', 'works_at', 'advises', 'founded', 'mentions', 'amends'] as const;
  const statuses: readonly EdgeStatusFilter[] = ['live', 'ended', 'all'];
  const dates = ['2021-01-01', '2022-01-01', '2022-06-15', '2023-01-01', '2023-06-15', '2024-01-01', '2025-01-01', '2026-01-15'] as const;
  const producers: readonly TransitionProducer[] = ['explicit', 'timeline', 'dream', 'frontmatter'];
  const preOriginIds = [prePub1, prePub2, prePriv] as const;
  const preTransOrigins: readonly (number | null)[] = [prePub1, prePub2, prePriv, null];
  const CASES = 360;
  const mismatches: string[] = [];
  for (let i = 0; i < CASES; i++) {
    await engine.executeRaw('DELETE FROM link_transitions WHERE from_page_id = $1 AND to_page_id = $2', [fromId, toId]);
    await engine.executeRaw('DELETE FROM links WHERE from_page_id = $1 AND to_page_id = $2', [fromId, toId]);
    await engine.executeRaw('DELETE FROM link_relationships WHERE from_page_id = $1 AND to_page_id = $2', [fromId, toId]);
    const linkType = pick(linkTypes);
    const status = pick(statuses);
    const useDuring = rng() < 0.2;
    const asOf = pick(dates);
    const dIdx1 = Math.floor(rng() * (dates.length - 1));
    const dIdx2 = dIdx1 + 1 + Math.floor(rng() * (dates.length - 1 - dIdx1));
    const during = useDuring ? { from: dates[dIdx1]!, until: dates[dIdx2]! } : undefined;
    const excludePrivate = rng() < 0.45;
    // Seed 1..3 pre-cutoff assertions (guaranteed at least 1 link row for the SQL query to test)
    const preAsserts: Array<{ originId: number; tense: 'present' | 'past'; isPublic: boolean }> = [];
    const usedOrigins = new Set<number>();
    const nPreA = 1 + Math.floor(rng() * 3);
    for (let j = 0; j < nPreA; j++) {
      const originId = pick(preOriginIds);
      if (usedOrigins.has(originId)) continue;
      usedOrigins.add(originId);
      const tense = rng() < 0.5 ? 'present' : 'past';
      preAsserts.push({ originId, tense, isPublic: originId !== prePriv });
      await engine.executeRaw(
        `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
         VALUES ($1, $2, $3, 'fuzz', 'markdown', $4, $5)`,
        [fromId, toId, linkType, originId, tense],
      );
    }
    // Seed 0..5 pre-cutoff transitions (including before, on, and AFTER asOf!)
    const preTrans: Array<{ kind: 'start' | 'end'; date: string; producer: TransitionProducer; originId: number | null; isPublic: boolean }> = [];
    const nPreT = Math.floor(rng() * 6);
    for (let j = 0; j < nPreT; j++) {
      const kind = rng() < 0.5 ? 'start' : 'end';
      const date = pick(dates);
      const producer = kind === 'end' ? pick(producers) : (rng() < 0.5 ? 'explicit' : 'timeline');
      const originId = pick(preTransOrigins);
      const isPublic = originId !== prePriv;
      const dup = preTrans.some(t => t.originId === originId && t.kind === kind && t.date === date && t.producer === producer);
      if (dup) continue;
      preTrans.push({ kind, date, producer, originId, isPublic });
      await engine.executeRaw(
        `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9::timestamptz) ON CONFLICT DO NOTHING`,
        [src, fromId, toId, linkType, kind, date, producer, originId, PRE_DATE],
      );
    }
    await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: toId, link_type: linkType }]);
    // Compute canonical JS oracle from visible pre-cutoff evidence alone
    const visA: AssertionEvidence[] = preAsserts.filter(a => !excludePrivate || a.isPublic).map(a => ({ tense: a.tense, originPageId: a.originId }));
    const visT: TransitionEvidence[] = preTrans.filter(t => !excludePrivate || t.isPublic).map(t => ({ kind: t.kind, occurredOn: t.date, producer: t.producer, originPageId: t.originId }));
    const sem = relationSemantics(linkType);
    let expected: boolean;
    if (sem === 'reference' || (visA.length === 0 && visT.length === 0)) {
      expected = during ? true : status !== 'ended';
    } else {
      const state = buildRelationshipState(sem, visA, visT);
      const st = statusAt(state, asOf);
      expected = edgeMatchesTemporal(
        { status: st, stints: state.stints, first_start: state.firstStart, link_type: linkType },
        { status, asOf, during },
      );
    }
    const visiblePreOrigin = preAsserts.find(a => !excludePrivate || a.isPublic);
    const expectedVisible = visiblePreOrigin ? expected : false;
    const runSql = async () => {
      const params: unknown[] = [fromId, toId, linkType];
      const pred = temporalFilterSql('l', { status, asOf, during, excludePrivate, beforeDate: CUTOFF, beforeDateInclusive: true }, params);
      const rows = await engine.executeRaw<{ origin_page_id: number | null; ok: boolean }>(
        `SELECT l.origin_page_id, (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = $3`,
        params,
      );
      for (const r of rows) {
        const oid = r.origin_page_id;
        const isPostOrigin = oid === postPub || oid === postPriv;
        const isPrivOrigin = excludePrivate && (oid === prePriv || oid === postPriv);
        if ((isPostOrigin || isPrivOrigin) && r.ok) {
          return !expectedVisible;
        }
      }
      if (!visiblePreOrigin) return rows.some(r => r.ok);
      const visRow = rows.find(r => r.origin_page_id === visiblePreOrigin.originId);
      return visRow?.ok === true;
    };
    expected = expectedVisible;
    const actualBefore = await runSql();
    if (actualBefore !== expected) {
      mismatches.push(`case=${i} BEFORE linkType=${linkType} status=${status} asOf=${asOf} during=${JSON.stringify(during)} exclPriv=${excludePrivate} expected=${expected} actual=${actualBefore} preA=${JSON.stringify(preAsserts)} preT=${JSON.stringify(preTrans)}`);
      if (mismatches.length >= 10) break;
    }
    // Now inject post-cutoff polluting assertions + transitions and refresh link_relationships!
    const postOrigin = rng() < 0.7 ? postPub : postPriv;
    await engine.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
       VALUES ($1, $2, $3, 'post', 'markdown', $4, $5) ON CONFLICT DO NOTHING`,
      [fromId, toId, linkType, postOrigin, rng() < 0.5 ? 'past' : 'present'],
    );
    const nPostT = 1 + Math.floor(rng() * 2);
    for (let j = 0; j < nPostT; j++) {
      const pOrig = rng() < 0.3 ? null : postOrigin;
      const pKind = rng() < 0.5 ? 'end' : 'start';
      const pProd = pKind === 'end' ? pick(producers) : 'explicit';
      await engine.executeRaw(
        `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8, $9::timestamptz) ON CONFLICT DO NOTHING`,
        [src, fromId, toId, linkType, pKind, pick(dates), pProd, pOrig, POST_DATE],
      );
    }
    await refreshRelationships(engine, [{ from_page_id: fromId, to_page_id: toId, link_type: linkType }]);
    const actualAfter = await runSql();
    if (actualAfter !== expected) {
      mismatches.push(`case=${i} AFTER linkType=${linkType} status=${status} asOf=${asOf} during=${JSON.stringify(during)} exclPriv=${excludePrivate} expected=${expected} actual=${actualAfter} preA=${JSON.stringify(preAsserts)} preT=${JSON.stringify(preTrans)}`);
      if (mismatches.length >= 10) break;
    }
  }
  expect(mismatches).toEqual([]);
}

export async function scenarioRelationalRecallFindings4And5(engine: BrainEngine): Promise<void> {
  const src = 'rr-b2-src';
  await ensureSource(engine, src);
  // Pre-cutoff public company + worker
  await seedPage(engine, 'companies/widget-co', { sourceId: src, type: 'company', title: 'Widget Co', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/alice-example', { sourceId: src, type: 'person', title: 'Alice Example', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/bob-post', { sourceId: src, type: 'person', title: 'Bob Post', effectiveDate: POST_DATE });
  await engine.addLink('people/alice-example', 'companies/widget-co', 'Alice works at Widget Co', 'works_at', 'markdown', 'people/alice-example', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('people/bob-post', 'companies/widget-co', 'Bob joined post-cutoff', 'works_at', 'markdown', 'people/bob-post', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  // Finding #4: post-cutoff retired page + private retired page pointing superseded_by to pre-cutoff companies/widget-co
  await seedPage(engine, 'companies/widget-post-redirect', {
    sourceId: src, type: 'company', title: 'Widget Post Redirect', effectiveDate: POST_DATE,
    frontmatter: { superseded_by: 'companies/widget-co' },
  });
  await seedPage(engine, 'companies/widget-priv-redirect', {
    sourceId: src, type: 'company', title: 'Widget Priv Redirect', effectiveDate: PRE_DATE,
    frontmatter: { visibility: 'private', superseded_by: 'companies/widget-co' },
  });
  const rrOpts = { sourceId: src, beforeDate: CUTOFF, beforeDateInclusive: true } as Record<string, unknown>;
  const fromPostRet = await buildRelationalArm(engine, 'Who works at companies/widget-post-redirect?', rrOpts);
  expect(fromPostRet).toEqual([]);
  const fromPrivRet = await buildRelationalArm(engine, 'Who works at companies/widget-priv-redirect?', { ...rrOpts, excludePrivate: true });
  expect(fromPrivRet).toEqual([]);
  // Positive control + hydrate cutoff: pre-cutoff neighbor Alice returned, post-cutoff neighbor Bob excluded
  const directPre = await buildRelationalArm(engine, 'Who works at widget-co?', rrOpts);
  expect(directPre.map(r => r.slug)).toEqual(['people/alice-example']);
  // Finding #5: post-cutoff frontmatter alias must not hijack pre-cutoff declared alias in relational recall
  await seedPage(engine, 'companies/fund-a-declared', { sourceId: src, type: 'company', title: 'Fund A Declared', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/dana-example', { sourceId: src, type: 'person', title: 'Dana Example', effectiveDate: PRE_DATE });
  await engine.addLink('people/dana-example', 'companies/fund-a-declared', 'Dana works at Fund A', 'works_at', 'markdown', 'people/dana-example', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.replaceDerivedAliases('companies/fund-a-declared', src, [
    { alias_norm: 'funda', origin: 'declared', case_sensitive: false, alias_text: 'FundA' },
  ]);
  await seedPage(engine, 'companies/fund-a-post-fm', { sourceId: src, type: 'company', title: 'Fund A Post', effectiveDate: POST_DATE });
  await engine.setPageAliases('companies/fund-a-post-fm', src, ['funda']);
  const viaAlias = await buildRelationalArm(engine, 'Who works at FundA?', rrOpts);
  expect(viaAlias.map(r => r.slug)).toEqual(['people/dana-example']);
  // Non-entity hijack: meeting titled "Solstice Corp" MUST NOT answer "Who works at Solstice Corp?"
  await seedPage(engine, 'meetings/solstice-corp', { sourceId: src, type: 'meeting', title: 'Solstice Corp', effectiveDate: PRE_DATE });
  await engine.addLink('people/alice-example', 'meetings/solstice-corp', 'linked', 'works_at', 'markdown', 'people/alice-example', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  expect(await buildRelationalArm(engine, 'Who works at Solstice Corp?', rrOpts)).toEqual([]);
  // Attendance meeting title tier still works for pre-cutoff meeting and excludes post-cutoff meeting
  await seedPage(engine, 'meetings/q1-kickoff-pre', { sourceId: src, type: 'meeting', title: 'Q1 Kickoff', effectiveDate: PRE_DATE });
  await seedPage(engine, 'meetings/q1-kickoff-post', { sourceId: src, type: 'meeting', title: 'Q1 Kickoff', effectiveDate: POST_DATE });
  await engine.addLink('people/alice-example', 'meetings/q1-kickoff-pre', 'attended', 'attended', 'markdown', 'meetings/q1-kickoff-pre', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const attendedPre = await buildRelationalArm(engine, 'Who attended Q1 Kickoff?', rrOpts);
  expect(attendedPre.map(r => r.slug)).toEqual(['people/alice-example']);
  // Finding #6: year 0500 cutoff in relational recall must not throw TypeError
  let metaErrored = false;
  await buildRelationalArm(engine, 'Who works at widget-co?', {
    sourceId: src, beforeDate: '0500-06-15T23:59:59Z', beforeDateInclusive: true,
    onMeta: (m: { errored: boolean }) => { metaErrored = m.errored; },
  } as Record<string, unknown>);
  expect(metaErrored).toBe(false);
  // specialist-batched#3: block post-cutoff link origins, 2-hop post-cutoff bridges, and post-cutoff end transitions
  await seedPage(engine, 'people/carol-pre', { sourceId: src, type: 'person', title: 'Carol Pre', effectiveDate: PRE_DATE });
  await seedPage(engine, 'notes/post-origin-rr', { sourceId: src, type: 'note', title: 'Post Origin RR', effectiveDate: POST_DATE });
  await engine.addLink('people/carol-pre', 'companies/widget-co', 'post-origin link', 'works_at', 'markdown', 'notes/post-origin-rr', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await seedPage(engine, 'people/bridge-post', { sourceId: src, type: 'person', title: 'Bridge Post', effectiveDate: POST_DATE });
  await seedPage(engine, 'people/hop2-pre', { sourceId: src, type: 'person', title: 'Hop2 Pre', effectiveDate: PRE_DATE });
  await engine.addLink('companies/widget-co', 'people/bridge-post', 'hop1', 'works_at', 'markdown', 'people/bridge-post', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('people/bridge-post', 'people/hop2-pre', 'hop2', 'works_at', 'markdown', 'people/bridge-post', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const davePreId = await seedPage(engine, 'people/dave-pre', { sourceId: src, type: 'person', title: 'Dave Pre', effectiveDate: PRE_DATE });
  const [{ id: widgetCoId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'companies/widget-co'`, [src]);
  const [{ id: postOriginRrId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'notes/post-origin-rr'`, [src]);
  await engine.addLink('people/dave-pre', 'companies/widget-co', 'Dave works at Widget Co', 'works_at', 'markdown', 'people/dave-pre', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.executeRaw(
    `INSERT INTO link_transitions (source_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer, origin_page_id, created_at)
     VALUES ($1, $2, $3, 'works_at', 'end', DATE '2026-01-10', 'explicit', $4, $5::timestamptz)`,
    [src, davePreId, widgetCoId, postOriginRrId, POST_DATE],
  );
  await refreshRelationships(engine, [{ from_page_id: davePreId, to_page_id: widgetCoId, link_type: 'works_at' }]);
  const guardedArm = await buildRelationalArm(engine, 'Who works at widget-co?', { ...rrOpts, depth: 2 });
  const guardedSlugs = guardedArm.map(r => r.slug);
  expect(guardedSlugs).toContain('people/alice-example');
  expect(guardedSlugs).toContain('people/dave-pre');
  expect(guardedSlugs).not.toContain('people/carol-pre');
  expect(guardedSlugs).not.toContain('people/hop2-pre');
  expect(guardedArm.flatMap(r => r.relational_path ?? [])).not.toContain('people/bridge-post');
  // specialist-batched#5: Postgres +00 two-digit offset parses cleanly in cutoffAsOfDay
  const plusZeroArm = await buildRelationalArm(engine, 'Who works at widget-co?', {
    sourceId: src, beforeDate: '2026-01-15 23:59:59+00', beforeDateInclusive: true,
  });
  expect(plusZeroArm.map(r => r.slug)).toContain('people/alice-example');
  expect(plusZeroArm.map(r => r.slug)).not.toContain('people/bob-post');
  // specialist-batched#11: planner: true (multi-hop chain), orientOneHop: true, connects, afterDate, and planChain An engine without raw SQL fails closed
  await seedPage(engine, 'people/elena-pre', { sourceId: src, type: 'person', title: 'Elena Pre', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/elena-post', { sourceId: src, type: 'person', title: 'Elena Post', effectiveDate: POST_DATE });
  await seedPage(engine, 'companies/startup-pre', { sourceId: src, type: 'company', title: 'Startup Pre', effectiveDate: PRE_DATE });
  await seedPage(engine, 'companies/startup-post', { sourceId: src, type: 'company', title: 'Startup Post', effectiveDate: POST_DATE });
  await seedPage(engine, 'people/clara-pre', { sourceId: src, type: 'person', title: 'Clara Pre', effectiveDate: PRE_DATE });
  await engine.addLink('people/clara-pre', 'companies/startup-pre', 'invested pre', 'invested_in', 'markdown', 'people/clara-pre', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('people/clara-pre', 'companies/startup-post', 'invested post', 'invested_in', 'markdown', 'companies/startup-post', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('companies/startup-pre', 'people/elena-pre', 'founded by Elena Pre', 'founded', 'markdown', 'companies/startup-pre', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('companies/startup-pre', 'people/elena-post', 'founded by Elena Post', 'founded', 'markdown', 'people/elena-post', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('companies/startup-post', 'people/elena-pre', 'post bridge', 'founded', 'markdown', 'companies/startup-post', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const chainRes = await buildRelationalArm(engine, 'Who founded the companies that Clara Pre invested in?', {
    ...rrOpts, planner: true,
  });
  expect(chainRes.map(r => r.slug)).toContain('people/elena-pre');
  expect(chainRes.map(r => r.slug)).not.toContain('people/elena-post');
  expect(chainRes.map(r => r.slug)).not.toContain('companies/startup-post');
  const orientRes = await buildRelationalArm(engine, 'Who founded Startup Pre?', {
    ...rrOpts, orientOneHop: true,
  });
  expect(orientRes.map(r => r.slug)).toContain('people/elena-pre');
  expect(orientRes.map(r => r.slug)).not.toContain('people/elena-post');
  const connectsRes = await buildRelationalArm(engine, 'How is Elena Pre connected to Clara Pre?', rrOpts);
  expect(connectsRes.map(r => r.slug)).toContain('companies/startup-pre');
  expect(connectsRes.map(r => r.slug)).not.toContain('companies/startup-post');
  const afterFiltered = await buildRelationalArm(engine, 'Who works at widget-co?', {
    ...rrOpts, afterDate: '2026-01-12T00:00:00Z', afterDateInclusive: true,
  });
  expect(afterFiltered).toEqual([]);
  // p2/specialist-batched#5 & outside-voice#6: graph.edge_validity='off' preserves ended links under beforeDate
  await seedPage(engine, 'people/evoff-alice', { sourceId: src, type: 'person', title: 'Evoff Alice', effectiveDate: PRE_DATE });
  const evoffCoId = await seedPage(engine, 'companies/evoff-co', { sourceId: src, type: 'company', title: 'Evoff Co', effectiveDate: PRE_DATE });
  const [{ id: evoffAliceId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = $1 AND slug = 'people/evoff-alice'`, [src]);
  await engine.executeRaw(
    `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id, assertion_tense)
     VALUES ($1, $2, 'works_at', 'formerly worked', 'markdown', $1, 'past')`,
    [evoffAliceId, evoffCoId],
  );
  await refreshRelationships(engine, [{ from_page_id: evoffAliceId, to_page_id: evoffCoId, link_type: 'works_at' }]);
  await engine.setConfig('graph.edge_validity', 'off');
  try {
    const evOffCutoff = await buildRelationalArm(engine, 'Who works at evoff-co?', rrOpts);
    expect(evOffCutoff.map(r => r.slug)).toContain('people/evoff-alice');
  } finally {
    await engine.setConfig('graph.edge_validity', 'on');
  }
  // p2/specialist-batched#3: restricted Postgres role without SELECT on page_body_manifest succeeds via chunkManifestReads(engine)
  const restrictedManifestEngine = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'kind') return 'postgres';
      if (prop === 'executeRaw') {
        return async (sql: string, params?: unknown[]) => {
          if (sql.includes('has_table_privilege') && sql.includes('page_body_manifest')) {
            return [{ readable: false, segmented: false }];
          }
          if (sql.includes('page_body_manifest')) {
            const e = new Error('permission denied for table page_body_manifest') as Error & { code: string };
            e.code = '42501';
            throw e;
          }
          return target.executeRaw(sql, params);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  expect((await buildRelationalArm(restrictedManifestEngine, 'Who works at widget-co?', rrOpts)).map(r => r.slug)).toContain('people/alice-example');
  expect((await buildRelationalArm(restrictedManifestEngine, 'Who founded the companies that Clara Pre invested in?', { ...rrOpts, planner: true })).map(r => r.slug)).toContain('people/elena-pre');
  // p2/specialist-batched#9: older seed (2024) still returns in-window neighbor (2026-01-13) under afterDate
  await seedPage(engine, 'companies/early-seed-co', { sourceId: src, type: 'company', title: 'Early Seed Co', effectiveDate: '2024-01-01T00:00:00Z' });
  await seedPage(engine, 'people/new-hire-win', { sourceId: src, type: 'person', title: 'New Hire Win', effectiveDate: '2026-01-13T12:00:00Z' });
  await engine.addLink('people/new-hire-win', 'companies/early-seed-co', 'joined Jan 13', 'works_at', 'markdown', 'people/new-hire-win', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const earlySeedRes = await buildRelationalArm(engine, 'Who works at early-seed-co?', {
    ...rrOpts, afterDate: '2026-01-12T00:00:00Z', afterDateInclusive: true,
  });
  expect(earlySeedRes.map(r => r.slug)).toContain('people/new-hire-win');
  // p2/specialist-batched#8: invalid calendar date rejects up front with TypeError
  await expect(buildRelationalArm(engine, 'Who works at widget-co?', { sourceId: src, beforeDate: '2026-02-30' })).rejects.toThrow(TypeError);
  // p2/specialist-batched#1 & #2: free-form/invalid takes dates never crash SQL, YYYY-MM stays UTC under LA TZ, and take minTrust/suppressFlagged apply
  const takeSrc = 'rr-takes-policy-src';
  await ensureSource(engine, takeSrc);
  const takePageId = await seedPage(engine, 'notes/take-policy-page', { sourceId: takeSrc, type: 'note', title: 'Take Policy Page', effectiveDate: PRE_DATE });
  await engine.addTakesBatch([
    { page_id: takePageId, row_num: 1, claim: 'zephyr valid enduring claim', kind: 'take', holder: 'world', weight: 0.9, since_date: '2025-06-01', until_date: '2026-01' },
    { page_id: takePageId, row_num: 2, claim: 'zephyr freeform approx date claim', kind: 'take', holder: 'world', weight: 0.8, since_date: '2026-01-05 approx' },
    { page_id: takePageId, row_num: 3, claim: 'zephyr impossible feb30 claim', kind: 'take', holder: 'world', weight: 0.8, since_date: '2026-02-30', until_date: '2026-13' },
    { page_id: takePageId, row_num: 4, claim: 'zephyr untrusted low tier take', kind: 'take', holder: 'world', weight: 0.9, since_date: '2025-06-01' },
    { page_id: takePageId, row_num: 5, claim: 'zephyr flagged suppressed take', kind: 'take', holder: 'world', weight: 0.9, since_date: '2025-06-01' },
    { page_id: takePageId, row_num: 6, claim: 'zephyr comma decimal bad tz', kind: 'take', holder: 'world', weight: 0.8, since_date: '2026-01-10T12:00:00,5Z', until_date: '2026-01-10T12:00:00+20:00' },
    { page_id: takePageId, row_num: 7, claim: 'zephyr overrange tz offset', kind: 'take', holder: 'world', weight: 0.8, since_date: '2026-01-10T12:00:00+16:00', until_date: '2026-01-10T12:00:00+99999' },
  ]);
  await engine.executeRaw(`UPDATE takes SET created_at = $2::timestamptz WHERE page_id = $1 AND row_num IN (2, 3, 6, 7)`, [takePageId, PRE_DATE]);
  await engine.executeRaw(`UPDATE takes SET trust_tier = 'external_untrusted' WHERE page_id = $1 AND row_num = 4`, [takePageId]);
  const [{ id: flaggedTakeId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE page_id = $1 AND row_num = 5`, [takePageId]);
  await engine.executeRaw(`INSERT INTO write_gate_receipts (target_table, target_id, source_id, content_hash, tier, detector_version, verdict, reason_families) VALUES ('takes', $1, $2, 'h', 'unknown', '1', 'flag', ARRAY['exfiltration'])`, [String(flaggedTakeId), takeSrc]);
  await withSessionTz(engine, 'America/Los_Angeles', async tx => {
    const safeTakes = (await searchTakesWithTemporalBounds(tx, { kind: 'keyword', query: 'zephyr' }, { sourceId: takeSrc, beforeDate: CUTOFF, beforeDateInclusive: true, afterDate: '2025-01-01T00:00:00Z', afterDateInclusive: true, minTrust: 'unknown', suppressFlagged: true })).map(t => t.claim);
    expect(safeTakes).toContain('zephyr valid enduring claim');
    expect(safeTakes).toContain('zephyr comma decimal bad tz');
    expect(safeTakes).toContain('zephyr overrange tz offset');
    expect(safeTakes).not.toContain('zephyr untrusted low tier take');
    expect(safeTakes).not.toContain('zephyr flagged suppressed take');
    expect((await searchTakesWithTemporalBounds(tx, { kind: 'keyword', query: 'zephyr valid' }, { sourceId: takeSrc, beforeDate: '2026-02-05T00:00:00Z', beforeDateInclusive: true, afterDate: '2026-01-31T23:59:59Z', afterDateInclusive: true })).map(t => t.claim)).toContain('zephyr valid enduring claim');
    expect((await searchTakesWithTemporalBounds(tx, { kind: 'keyword', query: 'zephyr valid' }, { sourceId: takeSrc, beforeDate: '2026-02-05T00:00:00Z', beforeDateInclusive: true, afterDate: '2026-02-01T01:00:00Z', afterDateInclusive: true })).map(t => t.claim)).not.toContain('zephyr valid enduring claim');
  });
  // red-team#3: final-hop afterDate applies before neighborCap & limit slice
  await seedPage(engine, 'people/founder-win-late', { sourceId: src, type: 'person', title: 'Founder Win Late', effectiveDate: '2026-01-13T12:00:00Z' });
  await engine.addLink('people/founder-win-late', 'companies/startup-pre', 'co-founded', 'founded', 'markdown', 'people/founder-win-late', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  let chainWinMeta: { plan?: { answers?: number } } | undefined;
  const chainWin = await buildRelationalArm(engine, 'Who founded the companies that Clara Pre invested in?', { ...rrOpts, planner: true, limit: 1, afterDate: '2026-01-12T00:00:00Z', afterDateInclusive: true, onMeta: m => { chainWinMeta = m; } });
  expect(chainWin.map(r => r.slug)).toEqual(['people/founder-win-late']);
  expect(chainWinMeta?.plan?.answers).toBe(1);
  // p2/red-team#2 (v2): cutoffRelationalFanout traverses pre-afterDate intermediate bridge (connects + intro) without leaking bridge
  await seedPage(engine, 'people/br-alice', { sourceId: src, type: 'person', title: 'Bridge Alice', effectiveDate: '2024-01-01T00:00:00Z' });
  await seedPage(engine, 'companies/br-acme', { sourceId: src, type: 'company', title: 'Bridge Acme', effectiveDate: '2024-06-01T00:00:00Z' });
  await seedPage(engine, 'companies/br-deal', { sourceId: src, type: 'company', title: 'Bridge Deal 2026', effectiveDate: '2026-02-01T00:00:00Z' });
  await seedPage(engine, 'people/br-bob', { sourceId: src, type: 'person', title: 'Bridge Bob', effectiveDate: '2024-01-01T00:00:00Z' });
  await engine.addLink('people/br-alice', 'companies/br-acme', 'bridge1', 'works_at', 'markdown', 'people/br-alice', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('companies/br-acme', 'companies/br-deal', 'bridge2', 'invested_in', 'markdown', 'companies/br-acme', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('people/br-bob', 'companies/br-deal', 'bridge3', 'advises', 'markdown', 'people/br-bob', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const brOpts = { sourceId: src, afterDate: '2026-01-01T00:00:00Z', afterDateInclusive: true, beforeDate: '2026-06-01T00:00:00Z', beforeDateInclusive: true };
  expect((await buildRelationalArm(engine, 'What connects Bridge Alice and Bridge Bob?', brOpts)).map(r => r.slug)).toEqual(['companies/br-deal']);
  expect((await buildRelationalArm(engine, 'Who can introduce me to Bridge Alice?', brOpts)).map(r => r.slug)).toEqual(['companies/br-deal']);
  // v3/red-team#3 (INFO): exclusive minimum cutoff 0001-01-01T00:00:00Z returns [] cleanly with errored=false
  let minMeta: { errored: boolean } | undefined;
  expect(await buildRelationalArm(engine, 'Who works at widget-co?', { sourceId: src, beforeDate: '0001-01-01T00:00:00Z', beforeDateInclusive: false, onMeta: m => { minMeta = m; } })).toEqual([]);
  expect(minMeta?.errored).toBe(false);
  // v3/specialist-batched#2 (INFO): planner cutoffChainHop redacts link context from protected-fence origin page for remote caller
  const protSrc = 'rr-prot-fence-src';
  await ensureSource(engine, protSrc);
  const pfAlice = await seedPage(engine, 'people/pf-alice', { sourceId: protSrc, type: 'person', title: 'PF Alice', effectiveDate: PRE_DATE });
  const pfCorp = await seedPage(engine, 'companies/pf-corp', { sourceId: protSrc, type: 'company', title: 'PF Corp', effectiveDate: PRE_DATE });
  const pfOrig = await seedPage(engine, 'notes/pf-origin', { sourceId: protSrc, type: 'note', title: 'PF Origin', body: '<!-- gbrain:facts:begin -->\nsecret fence\n<!-- gbrain:facts:end -->', effectiveDate: PRE_DATE });
  await engine.executeRaw('UPDATE pages SET chunker_version = -1 WHERE id = $1', [pfOrig]);
  await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id) VALUES ($1,$2,'founded','SECRET_FENCE_CTX','markdown',$3)`, [pfAlice, pfCorp, pfOrig]);
  const pfPlan = await buildRelationalArm(engine, 'Who founded PF Corp?', { sourceId: protSrc, planner: true, beforeDate: CUTOFF, beforeDateInclusive: true, excludePrivate: true, requireSafeChunks: true });
  expect(pfPlan.map(r => r.slug)).toContain('people/pf-alice');
  expect(JSON.stringify(pfPlan)).not.toContain('SECRET_FENCE_CTX');
  // p2/red-team#4 & adversarial-native#9: dense 22-node clique + 2-hop tail + amends edge in frontier-dedup BFS
  const bfsSrc = 'rr-bfs-clique-src';
  await ensureSource(engine, bfsSrc);
  const anchorId = await seedPage(engine, 'g4/anchor', { sourceId: bfsSrc, type: 'note', title: 'G4 Anchor', effectiveDate: PRE_DATE });
  const cliqueIds: number[] = [];
  for (let i = 0; i < 22; i++) {
    cliqueIds.push(await seedPage(engine, `g4/c-${i}`, { sourceId: bfsSrc, type: 'note', title: `C ${i}`, effectiveDate: PRE_DATE }));
  }
  const midZId = await seedPage(engine, 'g4/mid-z', { sourceId: bfsSrc, type: 'note', title: 'Mid Z', effectiveDate: PRE_DATE });
  const targetZId = await seedPage(engine, 'g4/target-z', { sourceId: bfsSrc, type: 'note', title: 'Target Z', effectiveDate: PRE_DATE });
  const amendId = await seedPage(engine, 'g4/amend-target', { sourceId: bfsSrc, type: 'note', title: 'Amend Target', effectiveDate: PRE_DATE });
  const linkValues: string[] = [];
  for (const cid of cliqueIds) linkValues.push(`(${anchorId},${cid},'related','c','markdown',${anchorId})`);
  for (let i = 0; i < cliqueIds.length; i++) {
    for (let j = i + 1; j < cliqueIds.length; j++) {
      linkValues.push(`(${cliqueIds[i]},${cliqueIds[j]},'related','k','markdown',${cliqueIds[i]})`);
    }
  }
  linkValues.push(`(${cliqueIds[21]},${midZId},'related','m','markdown',${cliqueIds[21]})`);
  linkValues.push(`(${midZId},${targetZId},'related','t','markdown',${midZId})`);
  linkValues.push(`(${anchorId},${amendId},'amends','a','markdown',${anchorId})`);
  await engine.executeRaw(`INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id) VALUES ${linkValues.join(',')}`);
  const bfsPaths = await traversePathsWithTemporalBounds(engine, 'g4/anchor', { sourceId: bfsSrc, depth: 3, beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(bfsPaths.some(p => p.to_slug === 'g4/target-z' || p.from_slug === 'g4/target-z')).toBe(true);
  expect(bfsPaths.some(p => p.link_type === 'amends' && p.to_slug === 'g4/amend-target')).toBe(true);
  // An engine without raw SQL fails closed on cutoff (single-hop AND planChain) + outside-voice#9 observable unbounded errored meta
  const noSqlEngine = {
    capabilities: new Set(['pages', 'links']),
    executeRaw: async () => { throw capabilityMissing('raw_sql', 'executeRaw'); },
  } as unknown as BrainEngine;
  let unboundedMeta: { errored: boolean } | undefined;
  await buildRelationalArm(noSqlEngine, 'Who works at widget-co?', { sourceId: src, onMeta: m => { unboundedMeta = m; } });
  expect(unboundedMeta?.errored).toBe(true);
  for (const q of ['Who works at widget-co?', 'Who founded the companies that Clara Pre invested in?']) {
    let refusal: unknown;
    try {
      await buildRelationalArm(noSqlEngine, q, { ...rrOpts, planner: true });
    } catch (e) {
      refusal = e;
    }
    expect(isEngineCapabilityRefusal(refusal)).toBe(true);
  }
}

export async function scenarioThinkGatherUntilPropagation(engine: BrainEngine): Promise<void> {
  const src = 'gather-until-src';
  await ensureSource(engine, src);
  const imp = async (slug: string, title: string, body: string, effective: string | null, updatedAt = PRE_DATE, visibility?: string) => {
    const fm = [`title: ${title}`, 'type: note', ...(effective ? [`date: "${effective}"`] : []), ...(visibility ? [`visibility: ${visibility}`] : [])].join('\n');
    await importFromContent(engine, slug, `---\n${fm}\n---\n\n${body}\n`, { noEmbed: true, sourceId: src });
    if (effective === null) {
      await engine.executeRaw(
        'UPDATE pages SET effective_date = NULL, effective_date_source = NULL, updated_at = $3::text::timestamptz, created_at = $3::text::timestamptz WHERE source_id = $1 AND slug = $2',
        [src, slug, updatedAt],
      );
    } else {
      await engine.executeRaw(
        'UPDATE pages SET effective_date = $3::text::timestamptz, updated_at = $3::text::timestamptz, created_at = $3::text::timestamptz WHERE source_id = $1 AND slug = $2',
        [src, slug, effective],
      );
    }
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [src, slug]);
    return Number(row!.id);
  };
  const prePageId = await imp('notes/quasar-pre', 'Quasar Pre', 'quasar launch blueprint alpha', PRE_DATE);
  const postPageId = await imp('notes/quasar-post', 'Quasar Post', 'quasar launch postmortem beta', POST_DATE);
  await imp('notes/quasar-undated-post', 'Quasar Undated Post', 'quasar launch undated future leak', null, POST_DATE);
  await imp('notes/quasar-priv-pre', 'Quasar Priv Pre', 'quasar launch private pre secret', PRE_DATE, PRE_DATE, 'private');
  await engine.addLink('notes/quasar-pre', 'notes/quasar-post', 'linked', 'related', 'markdown', 'notes/quasar-pre', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  // Seed pre-cutoff and post-cutoff takes
  await engine.addTakesBatch([
    { page_id: prePageId, row_num: 1, claim: 'quasar launch stays on schedule pre-cutoff', kind: 'take', holder: 'world', weight: 0.9, since_date: '2026-01-05' },
    { page_id: prePageId, row_num: 2, claim: 'quasar launch slipped post-cutoff revision', kind: 'take', holder: 'world', weight: 0.9, since_date: '2026-02-05' },
    { page_id: postPageId, row_num: 1, claim: 'quasar launch cancelled on post-cutoff page', kind: 'take', holder: 'world', weight: 0.9 },
  ]);
  const gathered = await runGather(engine, {
    question: 'quasar launch',
    anchor: 'notes/quasar-pre',
    sourceId: src,
    until: '2026-01-15',
    excludePrivate: true,
    remote: true,
  } as Parameters<typeof runGather>[1]);
  const slugs = gathered.pages.map(p => p.slug);
  expect(slugs).toContain('notes/quasar-pre');
  expect(slugs).not.toContain('notes/quasar-post');
  expect(slugs).not.toContain('notes/quasar-undated-post');
  expect(slugs).not.toContain('notes/quasar-priv-pre');
  // Takes MUST exclude both post-cutoff since_date AND post-cutoff owning page
  expect(gathered.takes.map(t => t.claim)).toEqual(['quasar launch stays on schedule pre-cutoff']);
  // Graph walk MUST exclude post-cutoff neighbor
  expect(gathered.graphSlugs).toContain('notes/quasar-pre');
  expect(gathered.graphSlugs).not.toContain('notes/quasar-post');
  // Post-cutoff anchor MUST be rejected cleanly
  const postAnchored = await runGather(engine, {
    question: 'quasar launch',
    anchor: 'notes/quasar-post',
    sourceId: src,
    until: '2026-01-15',
    remote: false,
  } as Parameters<typeof runGather>[1]);
  expect(postAnchored.pages.map(p => p.slug)).not.toContain('notes/quasar-post');
  expect(postAnchored.graphSlugs).not.toContain('notes/quasar-post');
  expect(postAnchored.warnings).toContain('ANCHOR_PAGE_NOT_FOUND');
  // windowSource: 'caller' derives BOTH window.startMs and window.endMs (red-team#9)
  const callerWin = parseTemporalWindow('2026-01-01', '2026-01-15')!;
  const callerWindowed = await runGather(engine, {
    question: 'quasar launch',
    sourceId: src,
    window: callerWin,
    windowSource: 'caller',
    remote: false,
  } as Parameters<typeof runGather>[1]);
  expect(callerWindowed.pages.map(p => p.slug)).not.toContain('notes/quasar-undated-post');
  expect(callerWindowed.pages.map(p => p.slug)).not.toContain('notes/quasar-post');
  // specialist-batched#4: graphDepth >= 3 blocks post-cutoff link origins and post-cutoff bridge walks
  await imp('notes/g-a', 'Graph A', 'graph seed alpha', PRE_DATE);
  await imp('notes/g-b', 'Graph B Post', 'graph post bridge', POST_DATE);
  await imp('notes/g-c', 'Graph C Pre', 'graph pre behind bridge', PRE_DATE);
  await imp('notes/g-d', 'Graph D Pre', 'graph pre hop3 behind bridge', PRE_DATE);
  await imp('notes/g-e', 'Graph E Pre', 'graph pre via post origin', PRE_DATE);
  await engine.addLink('notes/g-a', 'notes/g-e', 'post origin edge', 'related', 'markdown', 'notes/g-b', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('notes/g-a', 'notes/g-b', 'to bridge', 'related', 'markdown', 'notes/g-a', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('notes/g-b', 'notes/g-c', 'bridge hop2', 'related', 'markdown', 'notes/g-b', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addLink('notes/g-c', 'notes/g-d', 'hop3 pre', 'related', 'markdown', 'notes/g-c', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  const deepGraph = await runGather(engine, {
    question: 'graph seed alpha', anchor: 'notes/g-a', sourceId: src,
    graphDepth: 3, beforeDate: CUTOFF, beforeDateInclusive: true, remote: false,
  });
  expect(deepGraph.graphSlugs).not.toContain('notes/g-e');
  expect(deepGraph.graphSlugs).not.toContain('notes/g-b');
  expect(deepGraph.graphSlugs).not.toContain('notes/g-c');
  expect(deepGraph.graphSlugs).not.toContain('notes/g-d');
  // specialist-batched#5: Postgres +00 two-digit offset enforces cutoff AND invalid beforeDate throws fail-closed
  const plusZeroGather = await runGather(engine, {
    question: 'graph post bridge', anchor: 'notes/g-b', sourceId: src,
    beforeDate: '2026-01-15 23:59:59+00', beforeDateInclusive: true, remote: false,
  });
  expect(plusZeroGather.pages.map(p => p.slug)).not.toContain('notes/g-b');
  let badDateErr: unknown;
  try {
    await runGather(engine, { question: 'quasar', anchor: 'notes/g-b', sourceId: src, beforeDate: 'bad-date', remote: false });
  } catch (e) { badDateErr = e; }
  expect(badDateErr).toBeInstanceOf(Error);
  // red-team#3 & specialist-batched#9: pre-LIMIT takes SQL blocks undated post-cutoff takes, prevents 35-take starvation, preserves enduring takes, supports vector + the refusal
  const takeTestPageId = await imp('notes/takes-pre-page', 'Takes Pre Page', 'nebula verdict timeline', PRE_DATE);
  await engine.addTakesBatch([
    { page_id: takeTestPageId, row_num: 1, claim: 'nebula enduring active take pre-cutoff', kind: 'take', holder: 'world', weight: 0.9, since_date: '2025-06-01' },
    { page_id: takeTestPageId, row_num: 2, claim: 'nebula undated post-cutoff leak', kind: 'take', holder: 'world', weight: 0.95 },
    ...Array.from({ length: 35 }, (_, idx) => ({
      page_id: takeTestPageId, row_num: 10 + idx, claim: `nebula high-rank post-cutoff flood ${idx}`,
      kind: 'take' as const, holder: 'world', weight: 0.99, since_date: '2026-02-05',
    })),
  ]);
  await engine.executeRaw(`UPDATE takes SET created_at = $2::timestamptz WHERE page_id = $1 AND row_num = 2`, [takeTestPageId, POST_DATE]);
  const takesGather = await runGather(engine, {
    question: 'nebula enduring active', sourceId: src, takesLimit: 30,
    since: '2026-01-01', until: '2026-01-15', remote: false,
  });
  const takeClaims = takesGather.takes.map(t => t.claim);
  expect(takeClaims).toContain('nebula enduring active take pre-cutoff');
  expect(takeClaims).not.toContain('nebula undated post-cutoff leak');
  expect(takeClaims.some(c => c.includes('flood'))).toBe(false);
  const vec = new Float32Array(1536);
  vec[0] = 1;
  const [{ id: preTakeRowId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE page_id = $1 AND row_num = 1`, [takeTestPageId]);
  const [{ id: postTakeRowId }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM takes WHERE page_id = $1 AND row_num = 2`, [takeTestPageId]);
  await engine.executeRaw(`UPDATE takes SET embedding = $2::vector WHERE id IN ($1, $3)`, [preTakeRowId, `[${Array.from(vec).join(',')}]`, postTakeRowId]);
  const vecGather = await runGather(engine, {
    question: 'unrelated query text', questionEmbedding: vec, sourceId: src,
    until: '2026-01-15', remote: false,
  });
  expect(vecGather.takes.map(t => t.claim)).toContain('nebula enduring active take pre-cutoff');
  expect(vecGather.takes.map(t => t.claim)).not.toContain('nebula undated post-cutoff leak');
  // red-team#4: multi-source anchor cutoff shadowing (a-src post-cutoff must NOT shadow b-src pre-cutoff)
  const srcA = 'gather-anchor-a';
  const srcB = 'gather-anchor-b';
  await ensureSource(engine, srcA);
  await ensureSource(engine, srcB);
  await seedPage(engine, 'people/shared-anchor', { sourceId: srcA, type: 'person', title: 'Shared Anchor Post', effectiveDate: POST_DATE });
  await seedPage(engine, 'people/shared-anchor', { sourceId: srcB, type: 'person', title: 'Shared Anchor Pre', effectiveDate: PRE_DATE });
  const multiAnchor = await runGather(engine, {
    question: 'Shared Anchor Pre', anchor: 'people/shared-anchor',
    sourceIds: [srcA, srcB], until: '2026-01-15', remote: false,
  });
  expect(multiAnchor.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
  expect(multiAnchor.pages.some(p => p.slug === 'people/shared-anchor' && p.source_id === srcB)).toBe(true);
  // red-team#9: afterDate combined with until preserves BOTH bounds
  const combinedGather = await runGather(engine, {
    question: 'quasar launch', sourceId: src,
    afterDate: '2026-01-12T00:00:00Z', afterDateInclusive: true, until: '2026-01-15', remote: false,
  });
  expect(combinedGather.pages.map(p => p.slug)).not.toContain('notes/quasar-pre');
  expect(combinedGather.pages.map(p => p.slug)).not.toContain('notes/quasar-post');
  // p2/specialist-batched#6 + v2#1: wider window + 55 exact next-day midnight pages MUST NOT starve pre-cutoff page under exclusive until/afterDate
  const wfSrc = 'gather-wf-clamp-src';
  await ensureSource(engine, wfSrc);
  await seedPage(engine, 'notes/wf-pre', { sourceId: wfSrc, type: 'note', title: 'WF Pre Jan', body: 'january floor note', effectiveDate: '2026-01-05T12:00:00Z' });
  await seedPage(engine, 'notes/wf-pre-last-ms', { sourceId: wfSrc, type: 'note', title: 'WF Last MS', body: 'last ms survivor', effectiveDate: '2026-01-15T23:59:59.999500Z' });
  await seedPage(engine, 'notes/wf-after-us', { sourceId: wfSrc, type: 'note', title: 'WF After US', body: 'after microsecond survivor', effectiveDate: '2026-01-16T00:00:00.000001Z' });
  for (let i = 0; i < 55; i++) {
    await seedPage(engine, `notes/wf-post-${i}`, { sourceId: wfSrc, type: 'note', title: `WF Post ${i}`, body: 'midnight boundary flood', effectiveDate: '2026-01-16T00:00:00Z' });
  }
  await engine.executeRaw(`UPDATE pages SET updated_at = '2026-01-20T00:00:00Z'::text::timestamptz WHERE source_id = $1 AND slug LIKE 'notes/wf-post-%'`, [wfSrc]);
  const qWin2026 = parseTemporalWindow('2026-01-01', '2026-12-31')!;
  const wfRes = await runGather(engine, {
    question: 'unrelated floor token', sourceId: wfSrc, window: qWin2026, windowSource: 'question', until: '2026-01-15', remote: false,
  });
  expect(wfRes.pages.map(p => p.slug)).toContain('notes/wf-pre');
  expect(wfRes.pages.map(p => p.slug)).toContain('notes/wf-pre-last-ms');
  const wfExclAfter = await runGather(engine, {
    question: 'unrelated floor token', sourceId: wfSrc, window: qWin2026, windowSource: 'question', afterDate: '2026-01-16T00:00:00Z', afterDateInclusive: false, remote: false,
  });
  expect(wfExclAfter.pages.map(p => p.slug)).toContain('notes/wf-after-us');
  // p2/red-team#3: resolveAnchorPage blocks archived, quarantined, and needs_rederive anchors & stops archived from shadowing live
  const archAncSrc = 'a-gather-archived';
  const liveAncSrc = 'b-gather-live';
  await ensureSource(engine, archAncSrc);
  await ensureSource(engine, liveAncSrc);
  await seedPage(engine, 'people/anc-archived-only', { sourceId: archAncSrc, type: 'person', title: 'Archived Only', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/anc-shadow', { sourceId: archAncSrc, type: 'person', title: 'Archived Shadow', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/anc-shadow', { sourceId: liveAncSrc, type: 'person', title: 'Live Winner', effectiveDate: PRE_DATE });
  await seedPage(engine, 'people/anc-quar', { sourceId: liveAncSrc, type: 'person', title: 'Quar Anchor', effectiveDate: PRE_DATE, frontmatter: { quarantine: true } });
  const redirAncId = await seedPage(engine, 'people/anc-rederive', { sourceId: liveAncSrc, type: 'person', title: 'Rederive Anchor', effectiveDate: PRE_DATE });
  await engine.executeRaw('UPDATE sources SET archived = true WHERE id = $1', [archAncSrc]);
  await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, reason) VALUES ('pages', $1, 'test') ON CONFLICT DO NOTHING`, [String(redirAncId)]);
  for (const badSlug of ['people/anc-archived-only', 'people/anc-quar', 'people/anc-rederive']) {
    const r = await runGather(engine, { question: 'check anchor', anchor: badSlug, sourceIds: [archAncSrc, liveAncSrc], beforeDate: CUTOFF, beforeDateInclusive: true, remote: false });
    expect(r.warnings).toContain('ANCHOR_PAGE_NOT_FOUND');
    expect(r.pages.map(p => p.slug)).not.toContain(badSlug);
    expect(r.graphSlugs).not.toContain(badSlug);
  }
  const shadowRes = await runGather(engine, { question: 'check shadow', anchor: 'people/anc-shadow', sourceIds: [archAncSrc, liveAncSrc], beforeDate: CUTOFF, beforeDateInclusive: true, remote: false });
  expect(shadowRes.pages.find(p => p.slug === 'people/anc-shadow')?.source_id).toBe(liveAncSrc);
  // p2/red-team#5, adversarial-native#7, specialist-batched#8: non-UTC process TZ invariance, YYYY-MM since/until, impossible calendar date TypeError, since/until precedence
  await imp('people/tz-mid-page', 'Tz Mid Page', 'tzmidpage body', '2026-01-15T15:00:00Z');
  await imp('notes/tz-tokyo-08z', 'Tz Tokyo 08Z', 'tokyo08z marker', '2026-01-15T08:00:00Z');
  const prevTz = process.env.TZ;
  try {
    process.env.TZ = 'America/Los_Angeles';
    expect((await runGather(engine, { question: 'tzmidpage', anchor: 'people/tz-mid-page', sourceId: src, beforeDate: '2026-01-15T12:00:00', beforeDateInclusive: true, remote: false })).pages.map(p => p.slug)).not.toContain('people/tz-mid-page');
    process.env.TZ = 'Asia/Tokyo';
    expect((await runGather(engine, { question: 'tokyo08z', sourceId: src, beforeDate: '2026-01-15T12:00:00', beforeDateInclusive: true, remote: false })).pages.map(p => p.slug)).toContain('notes/tz-tokyo-08z');
  } finally {
    if (prevTz === undefined) delete process.env.TZ; else process.env.TZ = prevTz;
  }
  // specialist-batched#2 (YYYY / 0050-01 / 0000-01 / .999500Z) + red-team#1 (sub-ms SQL) + red-team#5 (tighter bound)
  await imp('notes/mid-year-2026', 'Mid Year 2026', 'midyear2026 body', '2026-06-15T12:00:00Z');
  await imp('notes/year-0500', 'Year 0500', 'year0500tok body', '0500-06-15T12:00:00Z');
  await imp('notes/jan-end-subms', 'Jan End Subms', 'janendsubms body', '2026-01-31T23:59:59.999500Z');
  await imp('notes/subms-anchor', 'Subms Anchor', 'submsanchor body', '2026-01-15T12:00:00.000500Z');
  expect((await runGather(engine, { question: 'midyear2026', sourceId: src, until: '2026', remote: false })).pages.map(p => p.slug)).toContain('notes/mid-year-2026');
  expect((await runGather(engine, { question: 'year0500tok', sourceId: src, since: '0050-01', remote: false })).pages.map(p => p.slug)).toContain('notes/year-0500');
  expect((await runGather(engine, { question: 'janendsubms', sourceId: src, until: '2026-01', remote: false })).pages.map(p => p.slug)).toContain('notes/jan-end-subms');
  await expect(runGather(engine, { question: 'quasar', sourceId: src, since: '0000-01', remote: false })).rejects.toThrow(TypeError);
  await expect(runGather(engine, { question: 'quasar', sourceId: src, beforeDate: '2026-02-30', remote: false })).rejects.toThrow(TypeError);
  expect((await runGather(engine, { question: 'submsanchor', anchor: 'notes/subms-anchor', sourceId: src, beforeDate: '2026-01-15T12:00:00.000000Z', beforeDateInclusive: true, remote: false })).pages.map(p => p.slug)).not.toContain('notes/subms-anchor');
  const submsIn = await runGather(engine, { question: 'submsanchor', anchor: 'notes/subms-anchor', sourceId: src, afterDate: '2026-01-15T12:00:00.000500Z', afterDateInclusive: true, beforeDate: '2026-01-15T12:00:01Z', beforeDateInclusive: true, remote: false });
  expect(submsIn.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
  expect(submsIn.pages.map(p => p.slug)).toContain('notes/subms-anchor');
  expect(submsIn.graphSlugs).toContain('notes/subms-anchor');
  expect((await runGather(engine, { question: 'midyear2026', sourceId: src, beforeDate: '2026-02-01T00:00:00Z', beforeDateInclusive: true, until: '2026-12-31', remote: false })).pages.map(p => p.slug)).not.toContain('notes/mid-year-2026');
  // v2/red-team#1: caller window intersects with looser beforeDate/afterDate across pages, anchor, takes, and graph
  const cwMidId = await imp('notes/cw-mid', 'CW Mid', 'cwtoken mid march', '2026-03-01T00:00:00Z');
  await engine.addLink('notes/quasar-pre', 'notes/cw-mid', 'cw-edge', 'related', 'markdown', 'notes/quasar-pre', undefined, { fromSourceId: src, toSourceId: src, originSourceId: src });
  await engine.addTakesBatch([{ page_id: cwMidId, row_num: 1, claim: 'cwtoken mid march take', kind: 'take', holder: 'world', weight: 0.9, since_date: '2026-03-10' }]);
  const cwTightUpper = await runGather(engine, {
    question: 'cwtoken', anchor: 'notes/cw-mid', sourceId: src, window: parseTemporalWindow('2026-01-01', '2026-01-15')!, windowSource: 'caller', beforeDate: '2026-06-01T00:00:00Z', remote: false,
  });
  expect(cwTightUpper.pages.map(p => p.slug)).not.toContain('notes/cw-mid');
  expect(cwTightUpper.takes.map(t => t.claim)).not.toContain('cwtoken mid march take');
  expect(cwTightUpper.graphSlugs).not.toContain('notes/cw-mid');
  const cwGraph = await runGather(engine, { question: 'cwtoken', anchor: 'notes/quasar-pre', sourceId: src, window: parseTemporalWindow('2026-01-01', '2026-01-15')!, windowSource: 'caller', beforeDate: '2026-06-01T00:00:00Z', remote: false });
  expect(cwGraph.graphSlugs).not.toContain('notes/cw-mid');
  const cwTightLower = await runGather(engine, {
    question: 'quasar launch', sourceId: src, window: parseTemporalWindow('2026-02-01', '2026-06-01')!, windowSource: 'caller', afterDate: '2026-01-01T00:00:00Z', afterDateInclusive: true, remote: false,
  });
  expect(cwTightLower.pages.map(p => p.slug)).not.toContain('notes/quasar-pre');
  // v3/red-team#1: millisecond window.endMs preserves .999500Z anchor, page, take, and graph
  const lastMsId = await imp('notes/cw-last-ms', 'CW Last MS', 'cwlastmstok body', '2026-01-15T23:59:59.999500Z');
  await engine.addTakesBatch([{ page_id: lastMsId, row_num: 1, claim: 'cwlastmstok subms take', kind: 'take', holder: 'world', weight: 0.9, since_date: '2026-01-15T23:59:59.999500Z' }]);
  const cwLastMs = await runGather(engine, { question: 'cwlastmstok', anchor: 'notes/cw-last-ms', sourceId: src, window: parseTemporalWindow('2026-01-01', '2026-01-15')!, windowSource: 'caller', until: '2026-01-15', remote: false });
  expect(cwLastMs.warnings).not.toContain('ANCHOR_PAGE_NOT_FOUND');
  expect(cwLastMs.pages.map(p => p.slug)).toContain('notes/cw-last-ms');
  expect(cwLastMs.takes.map(t => t.claim)).toContain('cwlastmstok subms take');
  expect(cwLastMs.graphSlugs).toContain('notes/cw-last-ms');
  // v3/red-team#2: inverted or empty exclusive [afterDate, beforeDate] returns [] takes (keyword + vector)
  const emptyTakesInv = await runGather(engine, { question: 'quasar launch', sourceId: src, afterDate: '2026-02-01T00:00:00Z', afterDateInclusive: true, beforeDate: '2026-01-15T00:00:00Z', beforeDateInclusive: true, remote: false });
  expect(emptyTakesInv.takes).toEqual([]);
  const emptyTakesEq = await runGather(engine, { question: 'quasar launch', questionEmbedding: vec, sourceId: src, afterDate: '2026-01-15T00:00:00Z', afterDateInclusive: false, beforeDate: '2026-01-15T00:00:00Z', beforeDateInclusive: true, remote: false });
  expect(emptyTakesEq.takes).toEqual([]);
  // v3/specialist-batched#2 (INFO): searchTakesWithTemporalBounds enforces excludePrivate + takesHoldersAllowList (incl empty []) in keyword & vector
  const privTakePageId = await imp('notes/priv-take-page', 'Priv Take Page', 'privtaketok body', PRE_DATE, PRE_DATE, 'private');
  await engine.addTakesBatch([{ page_id: privTakePageId, row_num: 1, claim: 'privtaketok secret take', kind: 'take', holder: 'world', weight: 0.9, since_date: '2026-01-05' }]);
  await engine.executeRaw(`UPDATE takes SET embedding = $2::vector WHERE page_id = $1`, [privTakePageId, `[${Array.from(vec).join(',')}]`]);
  const privTakeRes = await runGather(engine, { question: 'privtaketok', questionEmbedding: vec, sourceId: src, until: '2026-01-15', excludePrivate: true, remote: true });
  expect(privTakeRes.takes.map(t => t.claim)).not.toContain('privtaketok secret take');
  const emptyHolderRes = await runGather(engine, { question: 'quasar launch', questionEmbedding: vec, sourceId: src, until: '2026-01-15', takesHoldersAllowList: [], remote: false });
  expect(emptyHolderRes.takes).toEqual([]);
  const otherHolderRes = await runGather(engine, { question: 'quasar launch', questionEmbedding: vec, sourceId: src, until: '2026-01-15', takesHoldersAllowList: ['other-holder'], remote: false });
  expect(otherHolderRes.takes).toEqual([]);
  // outside-voice#7 & p2/red-team#8: graph failure clears BOTH graphSlugs and graphRefs; no-bounds keeps anchor in graphRefs
  const failGraphEngine = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'traversePaths') return async () => { throw new Error('graph down'); };
      return Reflect.get(target, prop, receiver);
    },
  });
  const fgRes = await runGather(failGraphEngine, { question: 'quasar', anchor: 'notes/quasar-pre', sourceId: src, remote: false });
  expect(fgRes.graphSlugs).toEqual([]);
  expect(fgRes.graphRefs).toEqual([]);
  // specialist-batched#9 + outside-voice#8: Rust capability refusal with searchTitles stubbed cleanly
  const rustGatherEngine = {
    capabilities: new Set(['pages', 'links']),
    searchKeyword: async () => [],
    searchVector: async () => [],
    searchTitles: async () => [],
    getPage: async () => null,
    listSourceIds: async () => [src],
    getEffectiveDates: async () => new Map(),
    getAllConfig: async () => ({}),
    getConfig: async () => null,
  } as unknown as BrainEngine;
  let rustGatherErr: unknown;
  try {
    await runGather(rustGatherEngine, { question: 'nebula', anchor: 'notes/g-a', sourceId: src, until: '2026-01-15', remote: false });
  } catch (e) { rustGatherErr = e; }
  expect(isEngineCapabilityRefusal(rustGatherErr)).toBe(true);
}

export async function scenarioHeldReadsCutoffIsolation(engine: BrainEngine): Promise<void> {
  const srcPreAndPost = 'held-cutoff-mixed';
  const srcPostOnly = 'held-cutoff-post-only';
  await ensureSource(engine, srcPreAndPost);
  await ensureSource(engine, srcPostOnly);
  const [{ inc: inc1 }] = await engine.executeRaw<{ inc: string }>('SELECT incarnation::text AS inc FROM sources WHERE id = $1', [srcPreAndPost]);
  const [{ inc: inc2 }] = await engine.executeRaw<{ inc: string }>('SELECT incarnation::text AS inc FROM sources WHERE id = $1', [srcPostOnly]);
  const pagePre = await seedPage(engine, 'notes/roadmap-pre', { sourceId: srcPreAndPost, type: 'note', title: 'Roadmap Pre', effectiveDate: PRE_DATE });
  const pagePostHeld = await seedPage(engine, 'notes/roadmap-post-held', { sourceId: srcPreAndPost, type: 'note', title: 'Roadmap Post Held', effectiveDate: PRE_DATE });
  const pagePostOnlySrc = await seedPage(engine, 'notes/roadmap-only-post', { sourceId: srcPostOnly, type: 'note', title: 'Roadmap Only Post', effectiveDate: PRE_DATE });
  const insertHold = async (sourceId: string, incarnation: string, rec: GitHoldRecord) => {
    await engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
       VALUES ($1, $2, jsonb_build_array($3::text::jsonb), $4::timestamptz)
       ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = EXCLUDED.updated_at`,
      [GIT_HOLD_OP, `${sourceId}:${incarnation}:${rec.path}`, JSON.stringify(rec), rec.held_at],
    );
  };
  const insertSummary = async (sourceId: string, incarnation: string, summary: Record<string, number>) => {
    await engine.executeRaw(
      `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
       VALUES ($1, $2, jsonb_build_array($3::text::jsonb), now())
       ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
      [GIT_HOLD_SUMMARY_OP, `${sourceId}:${incarnation}`, JSON.stringify(summary)],
    );
  };
  const makeHold = (source_id: string, incarnation: string, path: string, slug: string | null, page_id: number | null, held_at: string, code: GitHoldRecord['code'] = 'invalid_frontmatter'): GitHoldRecord => ({
    version: 1, source_id, incarnation, path, source_path: path, slug, page_id, code,
    message: 'invalid frontmatter', upstream_version: 'abc', observed_at: held_at, held_at, updated_at: held_at,
    run_id: null, mode: 'legacy', meta: { reason: 'needs_interpretation', recovery_version: 1 },
  });
  // srcPreAndPost has 1 pre-cutoff stale hold + 1 post-cutoff stale hold + 1 post-cutoff missing fence hold
  await insertHold(srcPreAndPost, inc1, makeHold(srcPreAndPost, inc1, 'notes/roadmap-pre.md', 'notes/roadmap-pre', pagePre, PRE_DATE));
  await insertHold(srcPreAndPost, inc1, makeHold(srcPreAndPost, inc1, 'notes/roadmap-post-held.md', 'notes/roadmap-post-held', pagePostHeld, POST_DATE));
  await insertHold(srcPreAndPost, inc1, makeHold(srcPreAndPost, inc1, 'notes/roadmap-new-future.md', null, null, POST_DATE, 'invalid_fence'));
  await insertSummary(srcPreAndPost, inc1, { count: 3, stale: 2, fences: 1, images: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
  // srcPostOnly has ONLY a post-cutoff hold (at exact boundary CUTOFF + 1s)
  await insertHold(srcPostOnly, inc2, makeHold(srcPostOnly, inc2, 'notes/roadmap-only-post.md', 'notes/roadmap-only-post', pagePostOnlySrc, POST_DATE));
  await insertSummary(srcPostOnly, inc2, { count: 1, stale: 1, fences: 0, images: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
  // Without cutoff: full current holds remain visible
  const uncutoffCov = await readHeldCoverage(engine, { sourceIds: [srcPreAndPost, srcPostOnly] });
  expect(uncutoffCov.find(c => c.source_id === srcPreAndPost)).toMatchObject({ missing: 1, stale: 2, fences: 1 });
  expect(uncutoffCov.find(c => c.source_id === srcPostOnly)).toMatchObject({ missing: 0, stale: 1 });
  // With cutoff: post-cutoff holds disappear from coverage, readHeldPages, and stampHeldHits
  const reqObj = {};
  const cutoffScope = { sourceIds: [srcPreAndPost, srcPostOnly], beforeDate: CUTOFF, beforeDateInclusive: true } as Parameters<typeof readHeldCoverage>[1];
  const cutoffCov = await readHeldCoverage(engine, cutoffScope, reqObj);
  expect(cutoffCov).toEqual([{ source_id: srcPreAndPost, missing: 0, stale: 1 }]);
  // Request-cache isolation: a second call on same request object with NO cutoff still returns full coverage!
  const uncutoffSameReq = await readHeldCoverage(engine, { sourceIds: [srcPreAndPost, srcPostOnly] }, reqObj);
  expect(uncutoffSameReq).toHaveLength(2);
  // readHeldPages with cutoff hides pagePostHeld
  const readHeldPagesWithCutoff = readHeldPages as (
    eng: BrainEngine, ids: number[], req?: object, cutoff?: { beforeDate?: string; beforeDateInclusive?: boolean },
  ) => Promise<Map<number, unknown>>;
  const heldPagesCutoff = await readHeldPagesWithCutoff(engine, [pagePre, pagePostHeld], reqObj, { beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(heldPagesCutoff.has(pagePre)).toBe(true);
  expect(heldPagesCutoff.has(pagePostHeld)).toBe(false);
  // stampHeldHits with cutoff: ONLY stamps pre-cutoff held page, NEVER stamps post-cutoff held page, and couldAffect excludes post-cutoff holds
  const hits: Array<{ page_id: number; slug: string; stale?: boolean | { held_since: string; last_indexed_revision: string | null } }> = [
    { page_id: pagePre, slug: 'notes/roadmap-pre' },
    { page_id: pagePostHeld, slug: 'notes/roadmap-post-held' },
    { page_id: pagePostOnlySrc, slug: 'notes/roadmap-only-post' },
  ];
  const rel = coverageRelevance(hits as never, 'roadmap', undefined, new Set(), false);
  const stamped = await stampHeldHits(engine, hits, cutoffScope, rel, reqObj);
  expect(stamped.coverage).toEqual([{ source_id: srcPreAndPost, missing: 0, stale: 1 }]);
  expect(stamped.couldAffect).toBe(1);
  expect(hits[0]!.stale).toBeTruthy();
  expect(hits[1]!.stale).toBeUndefined();
  expect(hits[2]!.stale).toBeUndefined();
  // Exact inclusive vs exclusive boundary at PRE_DATE
  const exclCov = await readHeldCoverage(engine, { sourceId: srcPreAndPost, beforeDate: PRE_DATE, beforeDateInclusive: false } as Parameters<typeof readHeldCoverage>[1]);
  expect(exclCov).toEqual([]);
  const inclCov = await readHeldCoverage(engine, { sourceId: srcPreAndPost, beforeDate: PRE_DATE, beforeDateInclusive: true } as Parameters<typeof readHeldCoverage>[1]);
  expect(inclCov).toEqual([{ source_id: srcPreAndPost, missing: 0, stale: 1 }]);
  // specialist-batched#10: all hold code counters + null held_at fallback to observed_at
  const srcCodes = 'held-cutoff-all-codes';
  await ensureSource(engine, srcCodes);
  const [{ inc: inc3 }] = await engine.executeRaw<{ inc: string }>('SELECT incarnation::text AS inc FROM sources WHERE id = $1', [srcCodes]);
  await insertHold(srcCodes, inc3, makeHold(srcCodes, inc3, 'notes/c-fence.md', null, null, PRE_DATE, 'invalid_fence'));
  await insertHold(srcCodes, inc3, makeHold(srcCodes, inc3, 'notes/c-concurrent.md', null, null, PRE_DATE, 'concurrent_write'));
  await insertHold(srcCodes, inc3, makeHold(srcCodes, inc3, 'notes/c-stalled.md', null, null, PRE_DATE, 'preparation_stalled'));
  await insertHold(srcCodes, inc3, makeHold(srcCodes, inc3, 'notes/c-interrupted.md', null, null, PRE_DATE, 'write_interrupted'));
  await insertHold(srcCodes, inc3, makeHold(srcCodes, inc3, 'notes/c-dirty.md', null, null, PRE_DATE, 'worktree_dirty'));
  const driftRec = makeHold(srcCodes, inc3, 'notes/c-drift.md', null, null, PRE_DATE, 'file_drift');
  await engine.executeRaw(
    `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
     VALUES ($1, $2, jsonb_build_array($3::text::jsonb), $4::timestamptz)
     ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = EXCLUDED.updated_at`,
    [GIT_HOLD_OP, `${srcCodes}:${inc3}:notes/c-drift.md`, JSON.stringify({ ...driftRec, held_at: null, observed_at: PRE_DATE }), PRE_DATE],
  );
  await insertSummary(srcCodes, inc3, { count: 6, stale: 0, fences: 1, images: 0, concurrent: 1, stalled: 2, dirty: 1, drift: 1 });
  const codesCov = await readHeldCoverage(engine, { sourceId: srcCodes, beforeDate: CUTOFF, beforeDateInclusive: true });
  expect(codesCov).toEqual([{
    source_id: srcCodes, missing: 6, stale: 0,
    fences: 1, concurrent: 1, stalled: 2, dirty: 1, drift: 1,
  }]);
  // red-team#5 (held-reads.ts:266): stampHeldHits with beforeDate rethrows engine_capability_missing instead of swallowing
  let callCount = 0;
  const failingStampEngine = {
    executeRaw: async () => {
      callCount++;
      if (callCount === 1) return [{ source_id: srcPreAndPost, count: 1, stale: 1, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 }];
      throw capabilityMissing('raw_sql', 'executeRaw');
    },
  } as unknown as BrainEngine;
  let stampCapErr: unknown;
  try {
    await stampHeldHits(failingStampEngine, [{ page_id: pagePre }], { sourceId: srcPreAndPost, beforeDate: CUTOFF, beforeDateInclusive: true }, rel);
  } catch (e) { stampCapErr = e; }
  expect(isEngineCapabilityRefusal(stampCapErr)).toBe(true);
  // p2/red-team#6: bare YYYY-MM-DD stays UTC under SET TIME ZONE 'America/Los_Angeles' and shares cache key with T00:00:00Z
  const srcTz = 'held-cutoff-tz-la';
  await ensureSource(engine, srcTz);
  const [{ inc: incTz }] = await engine.executeRaw<{ inc: string }>('SELECT incarnation::text AS inc FROM sources WHERE id = $1', [srcTz]);
  await insertHold(srcTz, incTz, makeHold(srcTz, incTz, 'notes/tz-hold.md', null, null, '2026-01-15T02:00:00Z'));
  await insertSummary(srcTz, incTz, { count: 1, stale: 0, fences: 0, images: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 0 });
  await withSessionTz(engine, 'America/Los_Angeles', async tx => {
    const tzReq = {};
    expect(await readHeldCoverage(tx, { sourceId: srcTz, beforeDate: '2026-01-15', beforeDateInclusive: false }, tzReq)).toEqual([]);
    expect(await readHeldCoverage(tx, { sourceId: srcTz, beforeDate: '2026-01-15T00:00:00Z', beforeDateInclusive: false }, tzReq)).toEqual([]);
  });
}
