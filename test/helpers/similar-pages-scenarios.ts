/**
 * Engine-parametrized scenarios for put_page's similar-pages advisory
 * (test/put-page-similar-pages.test.ts on PGLite, test/e2e/p5-graph-postgres.test.ts on Postgres).
 */
import { expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { addMember } from '../../src/core/access/members.ts';
import { setMemberLabelledOnly } from '../../src/core/access/labelled-only.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { initializeLocalPersistence, submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { managedBrain } from './managed-brain.ts';
import { withEnv } from './with-env.ts';

const put = async (ctx: OperationContext, slug: string, title: string, extra = '', expectedRevision?: string, type = 'note', body?: string) => {
  const written = await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(),
    ...(expectedRevision ? { expected_revision: expectedRevision } : {}),
    content: `---\ntype: ${type}\ntitle: ${title}\n${extra}---\n\n${body ?? `Body of ${slug}.`}\n` } }) as Record<string, any>;
  return written.outcome ?? written;
};

/** Off by default (held-out verdict H5b); once on, creates get lexical candidates with their evidence and updates and distinct pages get none. */
export async function similarPagesOnCreate(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    const acme = await put(ctx, 'companies/acme-example', 'Acme Example', 'aliases: [Acme Corp]\n');
    expect(acme.similar_pages).toBeUndefined();
    const { findSimilarPages } = await import('../../src/core/similar-pages.ts');
    expect(await findSimilarPages(engine, { sourceId: 'default', slug: 'companies/acme-example-2', title: 'Acme Example', excludePrivate: false })).toBeNull();
    await engine.setConfig('put_page.similar_pages', 'true');
    expect((await put(ctx, 'companies/acme-example-2', 'Acme Example')).similar_pages)
      .toMatchObject({ candidates: [{ slug: 'companies/acme-example', source_id: 'default', evidence: 'exact_title' }], semantic: 'not_checked' });
    const aliasHit = await put(ctx, 'companies/acme-corp', 'Acme Corp');
    expect(aliasHit.similar_pages.candidates).toContainEqual({ slug: 'companies/acme-example', source_id: 'default', evidence: 'alias' });
    expect((await put(ctx, 'notes/acme-example', 'Meeting notes')).similar_pages.candidates)
      .toContainEqual({ slug: 'companies/acme-example', source_id: 'default', evidence: 'same_name_other_directory' });
    await put(ctx, 'concepts/retrieval-augmented-generation', 'Retrieval Augmented Generation');
    expect((await put(ctx, 'concepts/rag', 'Retrieval-Augmented Generation')).similar_pages.candidates)
      .toContainEqual({ slug: 'concepts/retrieval-augmented-generation', source_id: 'default', evidence: 'similar_title' });
    expect((await put(ctx, 'concepts/vector-databases', 'Vector databases')).similar_pages).toBeUndefined();
    expect((await put(ctx, 'companies/acme-example', 'Acme Example', 'aliases: [Acme Corp]\n', acme.revision)).similar_pages).toBeUndefined();
    const advisory = (await put(ctx, 'companies/acme-example-3', 'Acme Example')).similar_pages;
    expect(advisory.candidates.length).toBeLessThanOrEqual(3);
    expect(advisory.fix).toMatchObject({ mcp: { tool: 'get_page' } });
    expect(JSON.stringify(advisory.candidates)).not.toContain('Body of');
    await engine.setConfig('put_page.similar_pages', 'false');
    expect((await put(ctx, 'companies/acme-example-4', 'Acme Example')).similar_pages).toBeUndefined();
  }, { databaseUrl });
}

/** A caller that may not read private pages is never pointed at one. */
export async function similarPagesSkipPrivate(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('put_page.similar_pages', 'true');
    await put(ctx, 'people/secret-example', 'Secret Example', 'visibility: private\n');
    const local = await put(ctx, 'people/secret-example-2', 'Secret Example');
    expect(local.similar_pages.candidates).toContainEqual(expect.objectContaining({ slug: 'people/secret-example' }));
    const { findSimilarPages } = await import('../../src/core/similar-pages.ts');
    const remote = await findSimilarPages(ctx.engine, { sourceId: 'default', slug: 'people/secret-example-3', title: 'Secret Example', excludePrivate: true });
    expect(remote!.candidates.map(c => c.slug)).toEqual(['people/secret-example-2']);
  }, { databaseUrl });
}

/**
 * Frozen synthetic negative controls (FAULTY-289690 / R21):
 * recurring chronological/template page types suppress tier-4 similar_title noise
 * (explicit recurring types, canonical gbrain chronological/log types, gbrain report
 * report_type notes, unify-types legacy_type recurring notes, and recurring candidates).
 */
export async function similarPagesSuppressRecurringSimilarTitle(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('put_page.similar_pages', 'true');
    const recurringPairs: Array<[string, string, string, string, string, string?]> = [
      // Explicitly mandated types
      ['report', 'reports/2026-12-19-daily-ops', 'Daily Ops Report 2026-12-19', 'reports/2026-12-20-daily-ops', 'Daily Ops Report 2026-12-20'],
      ['relay-conversation', 'relays/2026-12-19-sync', 'Relay Sync Thread 2026-12-19', 'relays/2026-12-20-sync', 'Relay Sync Thread 2026-12-20'],
      ['conversation', 'conversations/2026-12-19-checkin', 'Product Check-in Session 2026-12-19', 'conversations/2026-12-20-checkin', 'Product Check-in Session 2026-12-20'],
      ['source', 'sources/2026-12-19-digest', 'Weekly Market Source Digest 2026-12-19', 'sources/2026-12-20-digest', 'Weekly Market Source Digest 2026-12-20'],
      // Canonical chronological/recurring log types from gbrain packs & conversation/chat definitions
      ['meeting', 'meetings/2026-12-19-standup', 'Engineering Weekly Standup 2026-12-19', 'meetings/2026-12-20-standup', 'Engineering Weekly Standup 2026-12-20'],
      ['daily', 'daily/2026-12-19-ops', 'Daily Operations Log 2026-12-19', 'daily/2026-12-20-ops', 'Daily Operations Log 2026-12-20'],
      ['weekly', 'weekly/2026-W50-brief', 'Weekly Company Brief 2026-W50', 'weekly/2026-W51-brief', 'Weekly Company Brief 2026-W51'],
      ['email', 'emails/2026-12-19-status', 'Weekly Status Update Thread 2026-12-19', 'emails/2026-12-20-status', 'Weekly Status Update Thread 2026-12-20'],
      ['slack', 'slack/2026-12-19-eng', 'Slack Engineering Digest 2026-12-19', 'slack/2026-12-20-eng', 'Slack Engineering Digest 2026-12-20'],
      ['calendar-event', 'cal/2026-12-19-review', 'Architecture Review Sync 2026-12-19', 'cal/2026-12-20-review', 'Architecture Review Sync 2026-12-20'],
      ['diary', 'life/diary/2026-12-19-journal', 'Daily Reflection Journal 2026-12-19', 'life/diary/2026-12-20-journal', 'Daily Reflection Journal 2026-12-20'],
      ['social-digest', 'digests/social/2026-12-19-social', 'Daily Social Digest 2026-12-19', 'digests/social/2026-12-20-social', 'Daily Social Digest 2026-12-20'],
      ['transcript', 'transcripts/2026-12-19-call', 'Customer Discovery Transcript 2026-12-19', 'transcripts/2026-12-20-call', 'Customer Discovery Transcript 2026-12-20'],
      // Canonical gbrain report (type: note + report_type) and unify-types retyped recurring note (type: note + legacy_type)
      ['note', 'reports/2026-12-19-brief', 'Morning Briefing -- 2026-12-19', 'reports/2026-12-20-brief', 'Morning Briefing -- 2026-12-20', 'report_type: morning-briefing\n'],
      ['note', 'reports/2026-12-19-legacy', 'Legacy Ops Summary -- 2026-12-19', 'reports/2026-12-20-legacy', 'Legacy Ops Summary -- 2026-12-20', 'legacy_type: report\n'],
    ];

    for (const [pageType, firstSlug, firstTitle, secondSlug, secondTitle, extra = ''] of recurringPairs) {
      await put(ctx, firstSlug, firstTitle, extra, undefined, pageType);
      const second = await put(ctx, secondSlug, secondTitle, extra, undefined, pageType);
      expect(second.similar_pages).toBeUndefined();
    }

    // Case-insensitive incoming recurring type still suppresses similar_title
    const upperReport = await put(ctx, 'reports/2026-12-21-daily-ops', 'Daily Ops Report 2026-12-21', '', undefined, 'Report');
    expect(upperReport.similar_pages).toBeUndefined();

    // Mixed-type candidate guard: plain note creates in reports/ do not get similar_title noise from existing type: report, report_type, or legacy_type pages
    const untypedNoteInReports = await put(ctx, 'reports/2026-12-22-daily-ops', 'Daily Ops Report 2026-12-22', '', undefined, 'note');
    expect(untypedNoteInReports.similar_pages).toBeUndefined();
    const plainNoteMatchingReportType = await put(ctx, 'reports/2026-12-22-brief', 'Morning Briefing -- 2026-12-22', '', undefined, 'note');
    expect(plainNoteMatchingReportType.similar_pages).toBeUndefined();
    const plainNoteMatchingLegacyType = await put(ctx, 'reports/2026-12-22-legacy', 'Legacy Ops Summary -- 2026-12-22', '', undefined, 'note');
    expect(plainNoteMatchingLegacyType.similar_pages).toBeUndefined();

    // Direct findSimilarPages omits similar_title from checks_ran for recurring types
    const { findSimilarPages } = await import('../../src/core/similar-pages.ts');
    const direct = await findSimilarPages(engine, {
      sourceId: 'default',
      slug: 'reports/2026-12-23-daily-ops',
      title: 'Daily Ops Report 2026-12-23',
      pageType: 'report',
      excludePrivate: false,
    });
    expect(direct).not.toBeNull();
    expect(direct!.candidates).toEqual([]);
    expect(direct!.checks_ran).toEqual(['exact_title', 'alias', 'same_name_other_directory']);
  }, { databaseUrl });
}

/**
 * Frozen synthetic positive controls (FAULTY-289690 / R21):
 * - Strong structural matches (exact_title, alias, same_name_other_directory) stay active on ALL recurring types.
 * - All 4 tiers (including similar_title at the unchanged 0.55 floor) stay active on durable entities and ordinary notes.
 */
export async function similarPagesPreserveStrongAndDurable(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('put_page.similar_pages', 'true');

    // 1. Recurring types preserve tier-1 exact_title (while still omitting noisy sibling similar_title hits)
    await put(ctx, 'reports/2026-12-18-weekly-status', 'Weekly Operations Status 2026-12-18', '', undefined, 'report');
    await put(ctx, 'reports/2026-12-19-weekly-status', 'Weekly Operations Status', '', undefined, 'report');
    const exactReport = await put(ctx, 'reports/2026-12-20-weekly-status', 'Weekly Operations Status', '', undefined, 'report');
    expect(exactReport.similar_pages).toMatchObject({
      candidates: [{ slug: 'reports/2026-12-19-weekly-status', source_id: 'default', evidence: 'exact_title' }],
      checks_ran: ['exact_title', 'alias', 'same_name_other_directory'],
      semantic: 'not_checked',
    });

    // 2. Recurring types preserve tier-2 alias
    await put(ctx, 'relays/2026-12-19-alpha', 'Relay Alpha Thread 2026-12-19', 'aliases: [Alpha Dispatch]\n', undefined, 'relay-conversation');
    const aliasRelay = await put(ctx, 'relays/2026-12-20-alpha', 'Alpha Dispatch', '', undefined, 'relay-conversation');
    expect(aliasRelay.similar_pages.candidates).toEqual([
      { slug: 'relays/2026-12-19-alpha', source_id: 'default', evidence: 'alias' },
    ]);

    // 3. Recurring types preserve tier-3 same_name_other_directory
    await put(ctx, 'conversations/q4-review', 'Q4 Review Session Transcript', '', undefined, 'conversation');
    const sameDirConv = await put(ctx, 'archive/q4-review', 'Unrelated Archive Label', '', undefined, 'conversation');
    expect(sameDirConv.similar_pages.candidates).toEqual([
      { slug: 'conversations/q4-review', source_id: 'default', evidence: 'same_name_other_directory' },
    ]);

    await put(ctx, 'sources/annual-benchmark', 'Annual Benchmark Capture', '', undefined, 'source');
    const sameDirSource = await put(ctx, 'inbox/annual-benchmark', 'Distinct Source Heading', '', undefined, 'source');
    expect(sameDirSource.similar_pages.candidates).toEqual([
      { slug: 'sources/annual-benchmark', source_id: 'default', evidence: 'same_name_other_directory' },
    ]);

    // 4. Durable entities & ordinary knowledge pages preserve ALL 4 tiers including similar_title
    const durablePairs: Array<[string, string, string, string, string]> = [
      ['person', 'people/alice-example-smith', 'Alice Example Smith', 'people/alice-example-smith-2', 'Alice Example-Smith'],
      ['company', 'companies/acme-robotics-corp', 'Acme Robotics Corporation', 'companies/acme-robotics-dup', 'Acme Robotics Corp'],
      ['project', 'projects/beacon-search-engine', 'Beacon Search Engine', 'projects/beacon-search-v2', 'Beacon Search Engine v2'],
      ['topic', 'topics/distributed-consensus', 'Distributed Consensus Systems', 'topics/distributed-consensus-2', 'Distributed Consensus System'],
      ['concept', 'concepts/retrieval-augmented-generation', 'Retrieval Augmented Generation', 'concepts/rag-dup', 'Retrieval-Augmented Generation'],
      ['note', 'notes/quarterly-planning-guide', 'Quarterly Planning Guide', 'notes/quarterly-planning-guides', 'Quarterly Planning Guides'],
      ['deal', 'deals/acme-series-a', 'Acme Series A Financing', 'deals/acme-series-a-memo', 'Acme Series A Financing Memo'],
      ['decision', 'decisions/postgres-migration', 'Postgres Storage Migration', 'decisions/postgres-migration-plan', 'Postgres Storage Migration Plan'],
    ];

    for (const [pageType, firstSlug, firstTitle, secondSlug, secondTitle] of durablePairs) {
      await put(ctx, firstSlug, firstTitle, '', undefined, pageType);
      const dup = await put(ctx, secondSlug, secondTitle, '', undefined, pageType);
      expect(dup.similar_pages?.candidates).toContainEqual({
        slug: firstSlug,
        source_id: 'default',
        evidence: 'similar_title',
      });
      expect(dup.similar_pages?.checks_ran).toEqual(['exact_title', 'alias', 'same_name_other_directory', 'similar_title']);
    }

    // 5. Global 0.55 similarity floor is preserved behaviorally: ~0.60 durable entity pair fires, while a < 0.55 pair does not
    await put(ctx, 'companies/acme-analytics-platform', 'Acme Analytics Platform', '', undefined, 'company');
    const midSim = await put(ctx, 'companies/acme-analytics', 'Acme Analytics', '', undefined, 'company');
    expect(midSim.similar_pages?.candidates).toContainEqual({
      slug: 'companies/acme-analytics-platform',
      source_id: 'default',
      evidence: 'similar_title',
    });
    const belowFloor = await put(ctx, 'companies/acme-cloud-billing', 'Acme Cloud Billing Suite', '', undefined, 'company');
    expect(belowFloor.similar_pages).toBeUndefined();
  }, { databaseUrl });
}

/**
 * Frozen synthetic security & visibility controls (FAULTY-289690 / R21):
 * source isolation, private visibility, and readable_by restricted pages stay enforced
 * under both remote=true and fail-closed remote=undefined with zero private titles/content exported.
 */
export async function similarPagesVisibilityAndFailClosed(databaseUrl?: string) {
  await managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('put_page.similar_pages', 'true');

    await put(ctx, 'people/private-canary', 'Private Canary Profile', 'visibility: private\n', undefined, 'person', 'SECRET_BODY_CANARY_PRIVATE');
    await put(ctx, 'people/restricted-canary', 'Restricted Canary Profile', 'readable_by: [member:alice-example]\n', undefined, 'person', 'SECRET_BODY_CANARY_RESTRICTED');
    await put(ctx, 'people/public-canary', 'Public Canary Profile', '', undefined, 'person', 'PUBLIC_BODY_CANARY');

    // Trusted local CLI (remote=false): sees private & restricted in default, never other-source
    const localPrivate = await put(ctx, 'people/private-canary-local', 'Private Canary Profile', '', undefined, 'person');
    expect(localPrivate.similar_pages?.candidates).toContainEqual(expect.objectContaining({ slug: 'people/private-canary', evidence: 'exact_title' }));
    const localRestricted = await put(ctx, 'people/restricted-canary-local', 'Restricted Canary Profile', '', undefined, 'person');
    expect(localRestricted.similar_pages?.candidates).toContainEqual(expect.objectContaining({ slug: 'people/restricted-canary', evidence: 'exact_title' }));
    const localCrossSource = await put(ctx, 'companies/cross-source-acme-local', 'Cross Source Acme', '', undefined, 'company');
    expect(localCrossSource.similar_pages).toBeUndefined();

    // Prepare untrusted stdio writer for remote=true and fail-closed remote=undefined writes
    const remoteCtx: OperationContext = { ...ctx, remote: true };
    const undefRemoteCtx: OperationContext = { ...ctx, remote: undefined as unknown as boolean };
    await initializeLocalPersistence(remoteCtx);

    // remote=true: hides visibility: private, readable_by restricted, and cross-source pages; exposes public durable matches with slugs only
    const remotePriv = await put(remoteCtx, 'people/private-canary-remote', 'Private Canary Profile', '', undefined, 'person');
    expect(remotePriv.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/private-canary');
    expect(JSON.stringify(remotePriv.similar_pages ?? {})).not.toContain('SECRET_BODY_CANARY_PRIVATE');

    const remoteRestr = await put(remoteCtx, 'people/restricted-canary-remote', 'Restricted Canary Profile', '', undefined, 'person');
    expect(remoteRestr.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/restricted-canary');
    expect(JSON.stringify(remoteRestr.similar_pages ?? {})).not.toContain('SECRET_BODY_CANARY_RESTRICTED');

    const remotePublic = await put(remoteCtx, 'people/public-canary-remote', 'Public Canary Profiles', '', undefined, 'person');
    expect(remotePublic.similar_pages?.candidates).toContainEqual({
      slug: 'people/public-canary',
      source_id: 'default',
      evidence: 'similar_title',
    });
    expect(JSON.stringify(remotePublic.similar_pages)).not.toContain('PUBLIC_BODY_CANARY');
    expect(JSON.stringify(remotePublic.similar_pages)).not.toContain('Public Canary Profile');

    const remoteCross = await put(remoteCtx, 'companies/cross-source-acme-remote', 'Cross Source Acme', '', undefined, 'company');
    expect(remoteCross.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('companies/cross-source-acme');

    // Fail-closed remote=undefined: must enforce identical private & restricted isolation as remote=true
    const undefPriv = await put(undefRemoteCtx, 'people/private-canary-undef', 'Private Canary Profile', '', undefined, 'person');
    expect(undefPriv.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/private-canary');
    expect(JSON.stringify(undefPriv.similar_pages ?? {})).not.toContain('SECRET_BODY_CANARY_PRIVATE');

    const undefRestr = await put(undefRemoteCtx, 'people/restricted-canary-undef', 'Restricted Canary Profile', '', undefined, 'person');
    expect(undefRestr.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/restricted-canary');
    expect(JSON.stringify(undefRestr.similar_pages ?? {})).not.toContain('SECRET_BODY_CANARY_RESTRICTED');

    // Direct findSimilarPages with omitted/undefined excludePrivate fails closed (hides private & restricted pages)
    const { findSimilarPages } = await import('../../src/core/similar-pages.ts');
    const directFailClosed = await findSimilarPages(engine, {
      sourceId: 'default',
      slug: 'people/private-canary-direct',
      title: 'Private Canary Profile',
      excludePrivate: undefined as unknown as boolean,
    });
    expect(directFailClosed!.candidates.map(c => c.slug)).not.toContain('people/private-canary');

    const directRestrictedFailClosed = await findSimilarPages(engine, {
      sourceId: 'default',
      slug: 'people/restricted-canary-direct',
      title: 'Restricted Canary Profile',
      excludePrivate: undefined as unknown as boolean,
    });
    expect(directRestrictedFailClosed!.candidates.map(c => c.slug)).not.toContain('people/restricted-canary');

    // Operator privacy-relaxed remote (search.remote_private_pages=visible) STILL hides readable_by-restricted pages,
    // and non-relaxable audiences + direct findSimilarPages stay fail-closed even under GBRAIN_REMOTE_PRIVATE_PAGES=1
    try {
      await engine.setConfig('search.remote_private_pages', 'visible');
      const relaxedRestr = await put(remoteCtx, 'people/restricted-canary-relaxed', 'Restricted Canary Profile', '', undefined, 'person');
      expect(relaxedRestr.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/restricted-canary');
      expect(JSON.stringify(relaxedRestr.similar_pages ?? {})).not.toContain('SECRET_BODY_CANARY_RESTRICTED');

      await withEnv({ GBRAIN_REMOTE_PRIVATE_PAGES: '1' }, async () => {
        __resetPrivateVisibilityCacheForTests();
        const directUnderEnv = await findSimilarPages(engine, {
          sourceId: 'default',
          slug: 'people/private-canary-env-direct',
          title: 'Private Canary Profile',
          excludePrivate: true,
        });
        expect(directUnderEnv!.candidates.map(c => c.slug)).not.toContain('people/private-canary');

        const guestWrite = await withCallerAccess(
          { identity: [], audienceIdentities: [[]], satisfiedRuleIds: [], folderCoverage: [], owner: false, restricted: true, hidePrivate: true, labelledOnly: false, audience: ['guest'] },
          () => put(remoteCtx, 'people/private-canary-guest', 'Private Canary Profile', '', undefined, 'person'),
        );
        expect(guestWrite.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/private-canary');
        expect(JSON.stringify(guestWrite.similar_pages ?? {})).not.toContain('SECRET_BODY_CANARY_PRIVATE');
      });
    } finally {
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('search.remote_private_pages', 'false');
    }

    // Member-restricted slugs are never widened or persisted into remote outcome.similar_pages,
    // and labelled_only remote writers receive no similar_pages advisory at all
    await addMember(engine, 'alice-example', { remote: false });
    const aliceCtx: OperationContext = { ...remoteCtx, stdioMember: 'alice-example' };
    const aliceRestrProbe = await put(aliceCtx, 'people/restricted-canary-alice', 'Restricted Canary Profile', '', undefined, 'person');
    expect(aliceRestrProbe.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/restricted-canary');

    await addMember(engine, 'bot-example', { remote: false });
    await setMemberLabelledOnly(engine, 'bot-example', true, { remote: false });
    await put(ctx, 'people/bot-own-canary', 'Bot Own Canary', 'readable_by: [member:bot-example]\n', undefined, 'person');
    const botCtx: OperationContext = { ...remoteCtx, stdioMember: 'bot-example' };
    const botSharedProbe = await put(botCtx, 'people/public-canary-bot', 'Public Canary Profile', 'readable_by: [member:bot-example]\n', undefined, 'person');
    expect(botSharedProbe.similar_pages).toBeUndefined();
    const botOwnProbe = await put(botCtx, 'people/bot-own-canary-2', 'Bot Own Canary', 'readable_by: [member:bot-example]\n', undefined, 'person');
    expect(botOwnProbe.similar_pages).toBeUndefined();

    // Prefix-fenced remote writer only receives candidates inside its bound slugPrefixes
    await put(ctx, 'projects/fenced-target', 'Fenced Project Canary', '', undefined, 'project');
    await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: null, scopes: ['read', 'write'], slugPrefixes: ['projects/'] }, true);
    const fencedOutside = await put(remoteCtx, 'projects/public-canary-fenced', 'Public Canary Profile', '', undefined, 'project');
    expect(fencedOutside.similar_pages?.candidates.map((c: { slug: string }) => c.slug) ?? []).not.toContain('people/public-canary');
    const fencedInside = await put(remoteCtx, 'projects/fenced-target-2', 'Fenced Project Canary', '', undefined, 'project');
    expect(fencedInside.similar_pages?.candidates).toContainEqual({
      slug: 'projects/fenced-target',
      source_id: 'default',
      evidence: 'exact_title',
    });

    // Write-only remote writer (no read scope / get_page omitted) receives no similar_pages advisory
    await registerLocalWriter(engine, 'stdio', { sourceIds: ['*'], operations: ['put_page'], scopes: ['write'], slugPrefixes: null }, true);
    const writeOnlyProbe = await put(remoteCtx, 'people/public-canary-write-only', 'Public Canary Profile', '', undefined, 'person');
    expect(writeOnlyProbe.similar_pages).toBeUndefined();
  }, {
    databaseUrl,
    setup: async ({ engine }) => {
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('other-source', 'other-source') ON CONFLICT (id) DO NOTHING");
      await engine.putPage('companies/cross-source-acme', {
        type: 'company',
        title: 'Cross Source Acme',
        compiled_truth: 'Cross source body canary.',
        timeline: '',
        frontmatter: {},
      }, { sourceId: 'other-source' });
    },
  });
}
