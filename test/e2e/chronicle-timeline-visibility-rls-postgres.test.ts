/**
 * Timeline visibility filtering before LIMIT and PostgreSQL RLS scope binding
 * under a real non-owner NOBYPASSRLS role (pattern of engine-sql-rls-scope.test.ts).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { operationsByName } from '../../src/core/operations.ts';
import { withWriteTrust } from '../../src/core/persistence/context.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase, setupDB, teardownDB } from './helpers.ts';

const backend = process.env.GBRAIN_TEST_BACKEND ?? 'postgres-direct';
const role = `gbrain_tl_rls_${randomUUID().replaceAll('-', '')}`;
const POLICY = `${role}_pages`;

async function seedPage(
  engine: BrainEngine,
  opts: { slug: string; title: string; type: string; sourceId?: string; effectiveDate?: string | null; frontmatter?: Record<string, unknown> },
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO pages (source_id, slug, type, title, effective_date, frontmatter)
     VALUES ($1, $2, $3, $4, $5::timestamptz, $6::text::jsonb)`,
    [opts.sourceId ?? 'default', opts.slug, opts.type, opts.title, opts.effectiveDate ?? null, JSON.stringify(opts.frontmatter ?? {})],
  );
}

function expectSingleSummary(
  rows: Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>,
  expected: string,
): void {
  expect(rows).toHaveLength(1);
  expect(rows[0]!.summary).toContain(expected);
  expect(rows[0]!.page_slug.startsWith('life/diary/')).toBe(false);
  expect((rows[0]!.event_slug ?? '').startsWith('life/diary/')).toBe(false);
  expect((rows[0]!.source ?? '').includes('life/diary/')).toBe(false);
}

function makeCtx(engine: BrainEngine, opts: { remote?: boolean; sourceId?: string } = {}): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as OperationContext['logger'],
    dryRun: false,
    sourceId: opts.sourceId ?? 'default',
    remote: opts.remote as unknown as boolean,
  };
}

async function asRole<T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>, scopes?: string): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.executeRaw(`SET LOCAL ROLE ${role}`);
    if (scopes !== undefined) await tx.executeRaw(`SELECT set_config('app.scopes', $1, true)`, [scopes]);
    return fn(tx);
  });
}

(hasDatabase() ? describe : describe.skip)(`timeline visibility-before-LIMIT & RLS scope binding [${backend}]`, () => {
  let engine: PostgresEngine;
  let savedFlag: string | undefined;
  let hadRowSecurity = false;
  let roleCreated = false;
  let openTables: string[] = [];

  const ENTITY = 'people/alex-example';
  const DIARY_PAGE = 'life/diary/2026-06-18';
  const DIARY_EVENT = 'life/diary/2026-06-18-note';
  const PUBLIC_EVENT = 'events/2026-06-18-standup';
  const DAY = '2026-06-18';
  const PAST_DAY = '2025-06-18';
  const TODAY = new Date().toISOString().slice(0, 10);

  beforeAll(async () => {
    engine = await setupDB();
    for (const id of ['default', 'src-a', 'src-b']) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    }

    // Seed visibility-before-LIMIT corpus on default source.
    await seedPage(engine, { slug: ENTITY, title: 'Alex Example', type: 'person', sourceId: 'default' });
    await seedPage(engine, { slug: DIARY_PAGE, title: 'Diary Note', type: 'diary', sourceId: 'default' });
    await seedPage(engine, {
      slug: DIARY_EVENT,
      title: 'Diary Event',
      type: 'event',
      sourceId: 'default',
      effectiveDate: `${DAY}T15:00:00Z`,
      frontmatter: { event: { kind: 'note', who: [ENTITY] } },
    });
    await seedPage(engine, {
      slug: PUBLIC_EVENT,
      title: 'Team Standup',
      type: 'event',
      sourceId: 'default',
      effectiveDate: `${DAY}T16:00:00Z`,
      frontmatter: { event: { kind: 'meeting', who: [ENTITY] } },
    });

    // Ordering for chronicle_day / chronicle_since (ASC by effective_date/date, id):
    // diary rows come first so LIMIT=1/2 would drop public rows unless filtered in SQL.
    for (let i = 1; i <= 3; i++) {
      await engine.addTimelineEntry(DIARY_PAGE, {
        date: DAY,
        source: `note-${i}`,
        summary: `diary-page-row-${i}`,
        detail: '',
      }, { sourceId: 'default' });
    }
    await engine.addTimelineEntry(ENTITY, {
      date: DAY,
      source: 'life/diary/2026-06-18',
      summary: 'diary-source-row',
      detail: '',
    }, { sourceId: 'default' });
    await engine.upsertEventProjection({
      depthSlug: ENTITY,
      eventSlug: DIARY_EVENT,
      date: DAY,
      summary: 'diary-event-projection',
      sourceId: 'default',
    });
    await engine.addTimelineEntry(ENTITY, {
      date: DAY,
      source: 'meetings/2026-06-18-standup',
      summary: 'public-day-row',
      detail: '',
    }, { sourceId: 'default' });

    // On-this-day ordering (DESC by date, id ASC): newer past diary rows sit ahead of older public row.
    await engine.addTimelineEntry(DIARY_PAGE, {
      date: PAST_DAY,
      source: 'otd-diary-1',
      summary: 'otd-diary-row-1',
      detail: '',
    }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, {
      date: PAST_DAY,
      source: 'life/diary/2025-06-18',
      summary: 'otd-diary-row-2',
      detail: '',
    }, { sourceId: 'default' });
    await engine.addTimelineEntry(ENTITY, {
      date: '2024-06-18',
      source: 'meetings/2024-06-18-review',
      summary: 'otd-public-row',
      detail: '',
    }, { sourceId: 'default' });

    // Last-seen ordering (DESC by date): newer diary sighting sits ahead of older public sighting.
    await engine.addTimelineEntry(ENTITY, {
      date: '2026-06-10',
      source: 'meetings/2026-06-10-sync',
      summary: 'public-earlier-sighting',
      detail: '',
    }, { sourceId: 'default' });
    await engine.upsertEventProjection({
      depthSlug: ENTITY,
      eventSlug: DIARY_EVENT,
      date: '2026-06-20',
      summary: 'diary-newer-sighting',
      sourceId: 'default',
    });

    // Recent rows for volunteer_chronicle (today): diary rows precede public row.
    for (let i = 1; i <= 2; i++) {
      await engine.addTimelineEntry(DIARY_PAGE, {
        date: TODAY,
        source: `recent-diary-${i}`,
        summary: `recent-diary-row-${i}`,
        detail: '',
      }, { sourceId: 'default' });
    }
    await engine.addTimelineEntry(ENTITY, {
      date: TODAY,
      source: 'meetings/today-sync',
      summary: 'recent-public-row',
      detail: '',
    }, { sourceId: 'default' });

    // Seed two isolated sources for non-owner NOBYPASSRLS policy verification.
    for (const src of ['src-a', 'src-b'] as const) {
      await seedPage(engine, { slug: 'people/rls-subject', title: `Subject ${src}`, type: 'person', sourceId: src });
      await engine.addTimelineEntry('people/rls-subject', {
        date: '2026-05-10',
        source: `meetings/${src}-sync`,
        summary: `rls-entry-${src}`,
        detail: '',
      }, { sourceId: src });
      await engine.addTimelineEntry('people/rls-subject', {
        date: '2025-05-10',
        source: `meetings/${src}-otd`,
        summary: `rls-otd-${src}`,
        detail: '',
      }, { sourceId: src });
    }

    // Seed operator_curated chat + non-quoted person pages in src-a via real write-trust context to verify post-query quoting under RLS.
    await engine.transaction((tx) => withWriteTrust(tx, { tier: 'operator_curated', origin: { channel: 'sync' } }, async () => {
      await seedPage(tx, { slug: 'chats/rls-quoted', title: 'RLS Quoted Chat', type: 'chat', sourceId: 'src-a' });
      await seedPage(tx, {
        slug: 'chats/rls-quoted-event',
        title: 'RLS Quoted Event',
        type: 'chat',
        sourceId: 'src-a',
        effectiveDate: '2026-04-12T12:00:00Z',
        frontmatter: { event: { kind: 'chat-summary', who: ['chats/rls-quoted'] } },
      });
      await tx.upsertEventProjection({
        depthSlug: 'chats/rls-quoted',
        eventSlug: 'chats/rls-quoted-event',
        date: '2026-04-12',
        summary: 'chat-operator-curated-row',
        sourceId: 'src-a',
      });
      await seedPage(tx, { slug: 'people/rls-unquoted', title: 'RLS Unquoted Person', type: 'person', sourceId: 'src-a' });
      await tx.addTimelineEntry('people/rls-unquoted', {
        date: '2026-04-12',
        source: 'notes/owner-log',
        summary: 'person-operator-curated-row',
        detail: '',
      }, { sourceId: 'src-a' });
    }));

    // Seed B2 mixed-case diary + federated same-slug corpus across src-a and src-b.
    await seedPage(engine, { slug: 'Life/Diary/2026-07-01', title: 'Mixed Diary Page', type: 'diary', sourceId: 'src-a' });
    await seedPage(engine, {
      slug: 'LIFE/DIARY/2026-07-01-event',
      title: 'Mixed Diary Event',
      type: 'event',
      sourceId: 'src-a',
      effectiveDate: '2026-07-05T12:00:00Z',
      frontmatter: { event: { kind: 'note', who: ['people/shared-b2'] } },
    });
    await seedPage(engine, { slug: 'people/shared-b2', title: 'Shared B2 A', type: 'person', sourceId: 'src-a' });
    await seedPage(engine, { slug: 'people/shared-b2', title: 'Shared B2 B', type: 'person', sourceId: 'src-b' });
    await engine.addTimelineEntry('Life/Diary/2026-07-01', { date: '2026-07-06', source: 'plain-note', summary: 'mixed-diary-page-row', detail: '' }, { sourceId: 'src-a' });
    await engine.addTimelineEntry('people/shared-b2', { date: '2026-07-06', source: 'LIFE/DIARY/2026-07-06', summary: 'mixed-diary-source-row', detail: '' }, { sourceId: 'src-a' });
    await engine.upsertEventProjection({ depthSlug: 'people/shared-b2', eventSlug: 'LIFE/DIARY/2026-07-01-event', date: '2026-07-05', summary: 'mixed-diary-event-row', sourceId: 'src-a' });
    await engine.addTimelineEntry('people/shared-b2', { date: '2026-07-02', source: 'meetings/src-a-sync', summary: 'shared-visible-a', detail: '' }, { sourceId: 'src-a' });
    await engine.addTimelineEntry('people/shared-b2', { date: '2026-07-01', source: 'meetings/src-b-sync', summary: 'shared-visible-b', detail: '' }, { sourceId: 'src-b' });

    // Cross-source RLS-hidden diary event_page_id: src-a depth row pointing to src-b diary event with non-diary source.
    await seedPage(engine, { slug: 'life/diary/2026-04-01-b', title: 'Cross-Source Diary Event', type: 'event', sourceId: 'src-b' });
    const [depB] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'src-b' AND slug = 'life/diary/2026-04-01-b'`);
    const [depthA] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE source_id = 'src-a' AND slug = 'people/shared-b2'`);
    await engine.executeRaw(
      `INSERT INTO timeline_entries (page_id, date, source, summary, detail, event_page_id) VALUES ($1, '2026-04-01'::date, 'plain-cross-source', 'cross-source-diary-event-row', '', $2)`,
      [depthA!.id, depB!.id],
    );

    const [state] = await engine.executeRaw<{ rowsecurity: boolean }>(
      `SELECT rowsecurity FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'pages'`);
    hadRowSecurity = state.rowsecurity;
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    roleCreated = true;
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${role}`);
    await engine.executeRaw(`GRANT INSERT, UPDATE ON page_retrievals TO ${role}`);
    await engine.executeRaw(
      `CREATE POLICY ${POLICY} ON pages FOR SELECT TO ${role}
         USING (current_setting('app.scopes', true) = '*'
                OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
    await engine.executeRaw('ALTER TABLE pages ENABLE ROW LEVEL SECURITY');
    openTables = (await engine.executeRaw<{ t: string }>(
      `SELECT tablename AS t FROM pg_tables WHERE schemaname = current_schema() AND rowsecurity AND tablename <> 'pages'`)).map((r) => r.t);
    for (const t of openTables) await engine.executeRaw(`CREATE POLICY ${role}_open ON ${t} FOR SELECT TO ${role} USING (true)`);
    savedFlag = process.env.GBRAIN_RLS_SCOPE_BINDING;
    process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
  }, 120_000);

  afterAll(async () => {
    if (savedFlag === undefined) delete process.env.GBRAIN_RLS_SCOPE_BINDING;
    else process.env.GBRAIN_RLS_SCOPE_BINDING = savedFlag;
    if (engine && roleCreated) {
      await engine.executeRaw(`DROP POLICY IF EXISTS ${POLICY} ON pages`);
      for (const t of openTables) await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_open ON ${t}`);
      if (!hadRowSecurity) await engine.executeRaw('ALTER TABLE pages DISABLE ROW LEVEL SECURITY');
      await engine.executeRaw(`DROP OWNED BY ${role}`);
      await engine.executeRaw(`DROP ROLE ${role}`);
    }
    await teardownDB();
  });

  test('SQL filters diary rows before LIMIT on all chronicle reads for remote and omitted-remote callers', async () => {
    for (const remote of [true, undefined] as const) {
      const ctx = makeCtx(engine, { remote, sourceId: 'default' });

      const dayRows = await operationsByName.chronicle_day.handler(ctx, { date: DAY, limit: 1 }) as Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>;
      expectSingleSummary(dayRows, 'public-day-row');

      const sinceRows = await operationsByName.chronicle_since.handler(ctx, { date: DAY, limit: 1 }) as Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>;
      expectSingleSummary(sinceRows, 'public-day-row');

      const otdRows = await operationsByName.chronicle_on_this_day.handler(ctx, { date: DAY, limit: 1 }) as Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }>;
      expectSingleSummary(otdRows, 'otd-public-row');

      const lastSeen = await operationsByName.chronicle_last_seen.handler(ctx, { entity: ENTITY, asof: '2026-06-21' }) as { last_date: string | null };
      expect(lastSeen.last_date).toBe('2026-06-18');

      const diaryLastSeen = await operationsByName.chronicle_last_seen.handler(ctx, { entity: DIARY_PAGE, asof: '2026-06-21' }) as { last_date: string | null };
      expect(diaryLastSeen.last_date).toBeNull();

      const orient = await operationsByName.volunteer_chronicle.handler(ctx, { days: 2, limit: 1 }) as { recent_timeline: Array<{ summary: string; page_slug: string; event_slug?: string | null; source?: string | null }> };
      expectSingleSummary(orient.recent_timeline, 'recent-public-row');
    }

    // Local callers retain diary rows.
    const localCtx = makeCtx(engine, { remote: false, sourceId: 'default' });
    const localDay = await operationsByName.chronicle_day.handler(localCtx, { date: DAY, limit: 10 }) as Array<{ summary: string }>;
    expect(localDay.some((r) => r.summary === 'diary-page-row-1')).toBe(true);
    const localLastSeen = await operationsByName.chronicle_last_seen.handler(localCtx, { entity: ENTITY, asof: '2026-06-21' }) as { last_date: string | null };
    expect(localLastSeen.last_date).toBe('2026-06-20');
  });

  test('GBRAIN_RLS_SCOPE_BINDING=1 binds app.scopes across all five timeline reads under NOBYPASSRLS', async () => {
    const effective = await asRole(engine, (tx) => tx.executeRaw<{ rolsuper: boolean; rolbypassrls: boolean }>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'));
    expect(effective).toEqual([{ rolsuper: false, rolbypassrls: false }]);

    const checkAllFive = async (tx: BrainEngine, sourceId: 'src-a' | 'src-b') => {
      const tl = await tx.getTimeline('people/rls-subject', { sourceId });
      const day = await tx.getTimelineForDate('2026-05-10', { sourceId });
      const since = await tx.getSince('2026-05-09', { sourceId, limit: 1 });
      const otd = await tx.getOnThisDay({ date: '2026-05-10', sourceId });
      const lastSeen = await tx.getLastSeen('people/rls-subject', { asof: '2026-05-11', sourceId });
      return {
        tl: tl.map((r) => r.summary).sort(),
        day: day.map((r) => r.summary),
        since: since.map((r) => r.summary),
        otd: otd.map((r) => r.summary),
        lastSeen: lastSeen.last_date,
      };
    };

    expect(await asRole(engine, (tx) => checkAllFive(tx, 'src-a'))).toEqual({
      tl: ['rls-entry-src-a', 'rls-otd-src-a'],
      day: ['rls-entry-src-a'],
      since: ['rls-entry-src-a'],
      otd: ['rls-otd-src-a'],
      lastSeen: '2026-05-10',
    });

    expect(await asRole(engine, (tx) => checkAllFive(tx, 'src-b'))).toEqual({
      tl: ['rls-entry-src-b', 'rls-otd-src-b'],
      day: ['rls-entry-src-b'],
      since: ['rls-entry-src-b'],
      otd: ['rls-otd-src-b'],
      lastSeen: '2026-05-10',
    });

    // Remote post-query quoting & trust stamping must run under RLS: operator_curated chat stays fenced, operator_curated person stays unquoted.
    const quotedUnderRls = await asRole(engine, async (tx) => {
      const ctx = makeCtx(tx, { remote: true, sourceId: 'src-a' });
      const day = await operationsByName.chronicle_day.handler(ctx, { date: '2026-04-12', limit: 5 }) as Array<{ page_slug: string; summary: string; kind?: string | null; quoted?: string }>;
      const tl = await operationsByName.get_timeline.handler(ctx, { slug: 'chats/rls-quoted', source_id: 'src-a' }) as Array<{ summary: string; quoted?: string }>;
      const personTl = await operationsByName.get_timeline.handler(ctx, { slug: 'people/rls-unquoted', source_id: 'src-a' }) as Array<{ summary: string; quoted?: string }>;
      const crossSourceDiary = await operationsByName.chronicle_day.handler(ctx, { date: '2026-04-01', limit: 5 }) as Array<{ summary: string }>;
      return { day, tl, personTl, crossSourceDiary };
    });
    const chatDayRow = quotedUnderRls.day.find((r) => r.page_slug === 'chats/rls-quoted');
    const personDayRow = quotedUnderRls.day.find((r) => r.page_slug === 'people/rls-unquoted');
    expect(chatDayRow?.quoted).toBe('transcript');
    expect(chatDayRow?.summary).toContain('quoted');
    expect(chatDayRow?.kind ?? '').toContain('quoted');
    expect(personDayRow?.quoted).toBeUndefined();
    expect(personDayRow?.summary).toBe('person-operator-curated-row');
    expect(quotedUnderRls.tl).toHaveLength(1);
    expect(quotedUnderRls.tl[0]!.quoted).toBe('transcript');
    expect(quotedUnderRls.tl[0]!.summary).toContain('quoted');
    expect(quotedUnderRls.personTl).toHaveLength(1);
    expect(quotedUnderRls.personTl[0]!.quoted).toBeUndefined();
    expect(quotedUnderRls.personTl[0]!.summary).toBe('person-operator-curated-row');
    expect(quotedUnderRls.crossSourceDiary).toEqual([]);

    // B2 parity on live PG16 under NOBYPASSRLS: direct get_timeline & get_page(include_timeline_entries:true) across mixed-case refs and federated sources.
    const b2Rls = await asRole(engine, async (tx) => {
      const restrictedA = makeCtx(tx, { remote: true, sourceId: 'src-a' });
      const fedCtx: OperationContext = {
        ...makeCtx(tx, { remote: true, sourceId: 'src-a' }),
        auth: { allowedSources: ['src-a', 'src-b'] } as unknown as OperationContext['auth'],
      };
      const diaryTl = await operationsByName.get_timeline.handler(restrictedA, { slug: 'Life/Diary/2026-07-01', limit: 5 }) as Array<{ summary: string }>;
      const tlA = await operationsByName.get_timeline.handler(restrictedA, { slug: 'people/shared-b2', limit: 1 }) as Array<{ summary: string }>;
      const tlFed = await operationsByName.get_timeline.handler(fedCtx, { slug: 'people/shared-b2', limit: 2 }) as Array<{ summary: string }>;
      const pageA = await operationsByName.get_page.handler(restrictedA, { slug: 'people/shared-b2', include_timeline_entries: true }) as { timeline_entries?: Array<{ summary: string }> };
      return { diaryTl, tlA, tlFed, pageEntries: pageA.timeline_entries ?? [] };
    });
    expect(b2Rls.diaryTl).toEqual([]);
    expect(b2Rls.tlA).toHaveLength(1);
    expect(b2Rls.tlA[0]!.summary).toContain('shared-visible-a');
    expect(b2Rls.tlFed).toHaveLength(2);
    expect(b2Rls.tlFed[0]!.summary).toContain('shared-visible-a');
    expect(b2Rls.tlFed[1]!.summary).toContain('shared-visible-b');
    expect(b2Rls.pageEntries).toHaveLength(1);
    expect(b2Rls.pageEntries[0]!.summary).toContain('shared-visible-a');

    // Authorized local control retains diary rows on get_timeline and get_page(include_timeline_entries:true).
    const localA = makeCtx(engine, { remote: false, sourceId: 'src-a' });
    const localDiary = await operationsByName.get_timeline.handler(localA, { slug: 'Life/Diary/2026-07-01', limit: 5 }) as Array<{ summary: string }>;
    expect(localDiary.map((r) => r.summary)).toEqual(['mixed-diary-page-row']);
    const localShared = await operationsByName.get_timeline.handler(localA, { slug: 'people/shared-b2', limit: 5 }) as Array<{ summary: string }>;
    expect(localShared.map((r) => r.summary)).toEqual(['mixed-diary-source-row', 'mixed-diary-event-row', 'shared-visible-a', 'cross-source-diary-event-row']);
    const localPage = await operationsByName.get_page.handler(localA, { slug: 'people/shared-b2', include_timeline_entries: true }) as { timeline_entries?: Array<{ summary: string }> };
    expect(localPage.timeline_entries?.map((r) => r.summary)).toEqual(['mixed-diary-source-row', 'mixed-diary-event-row', 'shared-visible-a', 'cross-source-diary-event-row']);

    // Seed a meeting page + meeting event projection in src-a to exercise stampRowTrust and loadOperatorMeetings* under a minimal-grant role.
    await seedPage(engine, {
      slug: 'meetings/rls-restricted-sync',
      title: 'Restricted Sync',
      type: 'meeting',
      sourceId: 'src-a',
      effectiveDate: '2026-07-08T10:00:00Z',
      frontmatter: { event: { kind: 'call', who: ['people/rls-unquoted'] } },
    });
    await engine.addTimelineEntry('meetings/rls-restricted-sync', { date: '2026-07-08', source: 'meetings/rls-restricted-sync', summary: 'restricted-meeting-row', detail: '' }, { sourceId: 'src-a' });
    await engine.upsertEventProjection({ depthSlug: 'people/rls-unquoted', eventSlug: 'meetings/rls-restricted-sync', date: '2026-07-08', summary: 'restricted-meeting-event', sourceId: 'src-a' });

    // Restricted NOBYPASSRLS role lacking SELECT on write_gate_receipts and fact_purges must degrade
    // fail-closed on get_timeline & chronicle_day (unknown trust, quoted transcript) without aborting the
    // enclosing Postgres transaction (25P02). Revoking guest_sources additionally forces fail-closed refusal
    // via stampGuestNotes (GBRA-504) so a potentially guest-authored note is never returned unmarked.
    await engine.executeRaw(`REVOKE SELECT ON write_gate_receipts, fact_purges FROM ${role}`);
    try {
      const restrictedRes = await asRole(engine, async (tx) => {
        const rCtx = makeCtx(tx, { remote: true, sourceId: 'src-a' });
        const tl = await operationsByName.get_timeline.handler(rCtx, { slug: 'meetings/rls-restricted-sync', limit: 5 }) as Array<{ trust_tier: string; quoted?: string; summary: string }>;
        const day = await operationsByName.chronicle_day.handler(rCtx, { date: '2026-07-08', limit: 5 }) as Array<{ page_slug: string; quoted?: string; kind?: string | null }>;
        return { tl, day };
      });
      expect(restrictedRes.tl).toHaveLength(1);
      expect(restrictedRes.tl[0]!.trust_tier).toBe('unknown');
      expect(restrictedRes.tl[0]!.quoted).toBe('transcript');
      const meetingDay = restrictedRes.day.find((r) => r.page_slug === 'people/rls-unquoted');
      expect(meetingDay?.quoted).toBe('transcript');
      expect(meetingDay?.kind ?? '').toContain('quoted');

      // get_page refuses fail-closed when write_gate_receipts / fact_purges are unreadable; revoking guest_sources
      // also causes get_timeline to refuse fail-closed via stampGuestNotes rather than returning an unmarked row.
      await expect(asRole(engine, async (tx) => {
        const rCtx = makeCtx(tx, { remote: true, sourceId: 'src-a' });
        return operationsByName.get_page.handler(rCtx, { slug: 'meetings/rls-restricted-sync', include_timeline_entries: true });
      })).rejects.toThrow(/permission denied/i);

      await engine.executeRaw(`REVOKE SELECT ON guest_sources FROM ${role}`);
      await expect(asRole(engine, async (tx) => {
        const rCtx = makeCtx(tx, { remote: true, sourceId: 'src-a' });
        return operationsByName.get_timeline.handler(rCtx, { slug: 'meetings/rls-restricted-sync', limit: 5 });
      })).rejects.toThrow(/permission denied/i);
    } finally {
      await engine.executeRaw(`GRANT SELECT ON write_gate_receipts, guest_sources, fact_purges TO ${role}`);
    }

    // Control: with GBRAIN_RLS_SCOPE_BINDING=0 and empty app.scopes, RLS admits zero rows on all five reads.
    process.env.GBRAIN_RLS_SCOPE_BINDING = '0';
    try {
      expect(await asRole(engine, (tx) => checkAllFive(tx, 'src-a'), '')).toEqual({
        tl: [],
        day: [],
        since: [],
        otd: [],
        lastSeen: null,
      });
    } finally {
      process.env.GBRAIN_RLS_SCOPE_BINDING = '1';
    }
  });
});
