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
  buildRelationshipState, edgeMatchesTemporal, relationSemantics, statusAt,
  type AssertionEvidence, type EdgeStatusFilter, type TransitionEvidence, type TransitionProducer,
} from '../../src/core/link-validity.ts';
import { refreshRelationships } from '../../src/core/link-relationships.ts';
import { buildRelationalArm } from '../../src/core/search/relational-recall.ts';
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
      'UPDATE pages SET effective_date = NULL, effective_date_source = NULL, updated_at = $3::timestamptz, created_at = $3::timestamptz, text_projection_revision = knowledge_revision WHERE source_id = $1 AND slug = $2',
      [sourceId, slug, ts],
    );
  } else {
    const ts = opts.effectiveDate ?? PRE_DATE;
    await engine.executeRaw(
      'UPDATE pages SET effective_date = $3::timestamptz, updated_at = $3::timestamptz, created_at = $3::timestamptz, text_projection_revision = knowledge_revision WHERE source_id = $1 AND slug = $2',
      [sourceId, slug, ts],
    );
  }
  return page.id;
}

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

  // Rust fail-closed: engine without raw_sql refuses cutoff-aware resolution
  const rustLikeEngine = { capabilities: new Set(['pages', 'links']) } as unknown as BrainEngine;
  let rustErr: unknown;
  try {
    await resolveWithOpts(rustLikeEngine, src, 'Carol', { beforeDate: CUTOFF });
  } catch (e) {
    rustErr = e;
  }
  expect(isEngineCapabilityRefusal(rustErr)).toBe(true);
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
      `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = 'works_at' LIMIT 1`,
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

    const runSql = async () => {
      const params: unknown[] = [fromId, toId, linkType];
      const pred = temporalFilterSql('l', { status, asOf, during, excludePrivate, beforeDate: CUTOFF, beforeDateInclusive: true }, params);
      const rows = await engine.executeRaw<{ ok: boolean }>(
        `SELECT (${pred}) AS ok FROM links l WHERE l.from_page_id = $1 AND l.to_page_id = $2 AND l.link_type = $3 LIMIT 1`,
        params,
      );
      return rows[0]?.ok === true;
    };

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

  // Rust fail-closed on cutoff
  const rustLikeEngine = { capabilities: new Set(['pages', 'links']) } as unknown as BrainEngine;
  let rustErr: unknown;
  try {
    await buildRelationalArm(rustLikeEngine, 'Who works at widget-co?', rrOpts);
  } catch (e) {
    rustErr = e;
  }
  expect(isEngineCapabilityRefusal(rustErr)).toBe(true);
}

export async function scenarioThinkGatherUntilPropagation(engine: BrainEngine): Promise<void> {
  const src = 'gather-until-src';
  await ensureSource(engine, src);

  const imp = async (slug: string, title: string, body: string, effective: string | null, updatedAt = PRE_DATE, visibility?: string) => {
    const fm = [`title: ${title}`, 'type: note', ...(effective ? [`date: "${effective}"`] : []), ...(visibility ? [`visibility: ${visibility}`] : [])].join('\n');
    await importFromContent(engine, slug, `---\n${fm}\n---\n\n${body}\n`, { noEmbed: true, sourceId: src });
    if (effective === null) {
      await engine.executeRaw(
        'UPDATE pages SET effective_date = NULL, effective_date_source = NULL, updated_at = $3::timestamptz, created_at = $3::timestamptz WHERE source_id = $1 AND slug = $2',
        [src, slug, updatedAt],
      );
    } else {
      await engine.executeRaw(
        'UPDATE pages SET effective_date = $3::timestamptz, updated_at = $3::timestamptz, created_at = $3::timestamptz WHERE source_id = $1 AND slug = $2',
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

  // windowSource: 'caller' derives cutoff from window.endMs too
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
}
