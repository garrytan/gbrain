/**
 * BrainEngine parity: the fact reads a remote caller's recall, delta, find_trajectory and doctor reach, over the served wire: a
 * session's facts (listFactsBySession), the oldest-first keyset page (listFactsKeyset), the superseded facts (listSupersessions),
 * the count not yet consolidated (countUnconsolidatedFacts), the candidate duplicates of a new fact (findCandidateDuplicates), an
 * entity's typed-claim history (findTrajectory) and a source's fact health (getFactsHealth).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite; Postgres with DATABASE_URL; the Rust arm, embedded or served) each read, called by a remote
 *    caller with no identity and by the remote member alice-example, answers what PGLite answers in process for the same caller:
 *    over facts held on an open page, an owner-private page and a readers-only page, facts about a private and a readers-only
 *    entity, a private fact, an expired fact and an audit row, in the default source and a second one, and for an empty session,
 *    a missing entity and a source with no facts, with and without the privacy flag.
 *  - Regression: a served answer that differs from the in-process one (a hidden fact shown or an open one dropped, a count taken
 *    over the wrong source, a page cursor that skips or repeats a row) fails the harness comparison; a refusal fails the case.
 *  - Why existing coverage misses it: facts, collate-engine-sql and the fact-caller cases call these members on the arm's own
 *    engine, and no served case calls them with a remote caller (internal/docs/research/served-remote-proof-inventory.tsv).
 *  - Seam: none. Pages and facts are written with typed members (putPage, insertFacts, insertFact, expireFact); the reads run
 *    inside withRemoteCaller as the recall, delta, find_trajectory and doctor callers call them. Fact ids and times are per arm,
 *    so answers name facts by their text and lists with no defined order are sorted.
 */
import { expect } from 'bun:test';
import type { BrainEngine, FactRow } from '../../src/core/engine.ts';
import { withRemoteCaller } from '../../src/core/remote-caller.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { seedEntityBrain } from '../helpers/served-remote-brain.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { basisEmbedding, createSource, parityArms, sorted } from './harness.ts';

const { parityTest } = parityArms(testBackends());

/** A remote caller with no identity, and the member alice-example (a named reader of the `readable_by` pages); privacy on for both. */
const asWorld = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: [], hidePrivate: true }, fn));
const asAlice = <T>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true }, fn));
type As = typeof asWorld;

const ENT = 'people/jane-doe';
const HIDDEN_ENTITIES = ['people/jane-zqprivmark', 'people/jane-zqreadersmark'];
const PAGES = ['notes/zed-open-note', 'notes/zed-zqprivmark-note', 'notes/zed-zqreadersmark-note', 'notes/no-page'];
const SESSION = 'sess-served';
const MODEL = 'm-served';
const day = (n: number) => new Date(Date.UTC(2026, 2, n));
const fact = (text: string, entity: string | null, page: string, n: number, extra: Record<string, unknown> = {}) => ({
  fact: text, entity_slug: entity, source_markdown_slug: page, row_num: n, kind: 'fact' as const, visibility: 'world' as const,
  source: 'fence', source_session: SESSION, valid_from: day(n), claim_metric: 'arr', claim_value: n * 1000,
  embedding: basisEmbedding(n % 4), embedding_model: MODEL, ...extra,
});

/** The pages and facts of every case: facts on open, private, readers-only and missing pages, about hidden entities, a pair of supersessions per page, and a second source. */
async function seedFacts(engine: BrainEngine, backend: Parameters<typeof createSource>[1]): Promise<void> {
  await seedEntityBrain(engine);
  await createSource(engine, backend, 'second');
  await engine.putPage(ENT, { type: 'person', title: 'Jane Doe', compiled_truth: 'Twin.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  await engine.putPage('notes/second-note', { type: 'note', title: 'Second note', compiled_truth: 'Second.', timeline: '', frontmatter: {} }, { sourceId: 'second' });
  const rows = [
    ...PAGES.map((page, i) => fact(`ent:${page}`, ENT, page, 1 + i)),
    ...HIDDEN_ENTITIES.map((entity, i) => fact(`about:${entity}`, entity, PAGES[0]!, 11 + i)),
    ...PAGES.slice(0, 3).flatMap((page, i) => [
      { ...fact(`old:${page}`, ENT, page, 21 + 2 * i), superseded_by_row: 22 + 2 * i },
      fact(`new:${page}`, ENT, page, 22 + 2 * i),
    ]),
  ];
  await engine.insertFacts(rows as never, { source_id: 'default' });
  await engine.insertFacts([
    fact('second:open', ENT, 'notes/second-note', 41),
    { ...fact('second:old', ENT, 'notes/second-note', 42), superseded_by_row: 43 },
    fact('second:new', ENT, 'notes/second-note', 43),
  ] as never, { source_id: 'second' });
  const remember = (text: string, extra: Record<string, unknown> = {}) =>
    engine.insertFact({ fact: text, entity_slug: ENT, source: 'mcp:remember', source_session: SESSION, valid_from: day(30), ...extra } as never, { source_id: 'default' });
  await remember('remembered:world', { visibility: 'world' });
  await remember('remembered:private', { visibility: 'private' });
  await remember('remembered:lapsed', { visibility: 'world', valid_from: day(1), valid_until: new Date(Date.UTC(2026, 2, 2)) });
  await remember('remembered:audit', { visibility: 'world', source: 'cli:extract-conversation-facts:terminal:v2' });
  const gone = await remember('remembered:expired', { visibility: 'world' });
  await engine.expireFact(gone.id);
}


/** What a fact read shows: no id, time or page id. */
const view = (row: FactRow) => ({
  fact: row.fact, source_id: row.source_id, entity: row.entity_slug, kind: row.kind, visibility: row.visibility, source: row.source, session: row.source_session,
  metric: row.claim_metric ?? null, value: row.claim_value ?? null, superseded: row.superseded_by != null, expired: row.expired_at instanceof Date,
});
const views = (rows: FactRow[]) => sorted(rows.map(view), r => `${r.source_id}/${r.fact}`);
const texts = (rows: FactRow[]) => rows.map(r => r.fact);
const reader = { activeOnly: true, limit: 500, visibility: ['world' as const], excludePrivate: true, excludeAuditRows: true };

parityTest('a remote caller reads a session, the keyset pages, the supersessions and the unconsolidated count as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'insertFacts', 'insertFact', 'expireFact', 'listFactsBySession', 'listFactsKeyset', 'listSupersessions', 'countUnconsolidatedFacts'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedFacts(engine, backend);
  const read = async (as: As) => {
    const pages: string[][] = [];
    let after: { createdAt: string; id: number | null } | null = null;
    for (let n = 0; n < 40; n++) {
      const rows: FactRow[] = await as(() => engine.listFactsKeyset('default', after, { ...reader, limit: 3 }));
      if (rows.length === 0) break;
      pages.push(texts(rows));
      const last = rows[rows.length - 1]!;
      after = { createdAt: last.created_at_iso!, id: last.id };
    }
    const bySession = async (src: string, sid: string, opts?: Parameters<BrainEngine['listFactsBySession']>[2]) => views(await as(() => engine.listFactsBySession(src, sid, opts)));
    const keyset = async (src: string, opts?: Parameters<BrainEngine['listFactsKeyset']>[2]) => texts(await as(() => engine.listFactsKeyset(src, null, opts)));
    const superseded = async (src: string, opts?: Parameters<BrainEngine['listSupersessions']>[1]) => views(await as(() => engine.listSupersessions(src, opts)));
    return {
      session: {
        plain: await bySession('default', SESSION),
        hidden: await bySession('default', SESSION, reader),
        all: await bySession('default', SESSION, { limit: 500, activeOnly: false, excludePrivate: true }),
        paged: await bySession('default', SESSION, { ...reader, limit: 2, offset: 2 }),
        second: await bySession('second', SESSION, reader),
        none: await bySession('default', 'sess-none', reader),
        absent: await bySession('absent', SESSION, reader),
      },
      keyset: {
        plain: await keyset('default'),
        hidden: await keyset('default', reader),
        all: await keyset('default', { ...reader, activeOnly: false }),
        entity: await keyset('default', { ...reader, entitySlug: ENT }),
        hiddenEntity: await keyset('default', { ...reader, entitySlug: HIDDEN_ENTITIES[0] }),
        session: await keyset('default', { ...reader, sessionId: SESSION, grep: 'ent:' }),
        second: await keyset('second', reader),
        absent: await keyset('absent', reader),
        pages,
      },
      supersessions: {
        plain: await superseded('default'),
        hidden: await superseded('default', { excludePrivate: true, visibility: ['world'] }),
        limited: await superseded('default', { excludePrivate: true, limit: 1 }),
        since: await superseded('default', { since: new Date(Date.UTC(2020, 0, 1)), excludePrivate: true }),
        second: await superseded('second', { excludePrivate: true }),
        absent: await superseded('absent'),
      },
      pending: {
        default: await as(() => engine.countUnconsolidatedFacts('default')),
        second: await as(() => engine.countUnconsolidatedFacts('second')),
        absent: await as(() => engine.countUnconsolidatedFacts('absent')),
      },
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.session.hidden.map(r => r.fact)).toContain('ent:notes/zed-open-note');
  expect(answer.world.supersessions.hidden.map(r => r.fact)).toContain('old:notes/zed-open-note');
  expect(answer.world.session.second.map(r => r.fact)).toEqual(['second:new', 'second:old', 'second:open']);
  expect(answer.world.pending.default).toBeGreaterThan(0);
  expect(answer.world.pending.absent).toBe(0);
  return answer;
});

parityTest('a remote caller reads the candidate duplicates of a fact and an entity\'s trajectory as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'insertFacts', 'insertFact', 'expireFact', 'findCandidateDuplicates', 'findTrajectory'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedFacts(engine, backend);
  const near = new Float32Array(1536);
  near[1] = 1;
  near[2] = 0.2;
  const read = async (as: As) => {
    const dup = async (src: string, entity: string, text: string, opts?: Parameters<BrainEngine['findCandidateDuplicates']>[3]) =>
      texts(await as(() => engine.findCandidateDuplicates(src, entity, text, opts)));
    const trajectory = async (opts: Omit<Parameters<BrainEngine['findTrajectory']>[0], 'entitySlug'> & { entitySlug?: string }) =>
      (await as(() => engine.findTrajectory({ entitySlug: ENT, ...opts }))).map(p => ({
        text: p.text, metric: p.metric, value: p.value, event_type: p.event_type, session: p.source_session, page: p.source_markdown_slug,
        valid_from: p.valid_from.toISOString(), dims: p.embedding ? p.embedding.length : null,
      }));
    return {
      duplicates: {
        recency: await dup('default', ENT, 'jane doe works at acme', { k: 20 }),
        capped: await dup('default', ENT, 'jane doe works at acme', { k: 2 }),
        keyword: sorted(await dup('default', ENT, 'old notes zed note', { arm: 'keyword', k: 20 })),
        embedding: await dup('default', ENT, 'whatever', { embedding: near, embeddingModel: MODEL, k: 20 }),
        otherModel: await dup('default', ENT, 'whatever', { embedding: near, embeddingModel: 'other-model' }),
        member: await dup('default', ENT, 'jane', { arm: 'keyword', excludeMemberPages: true, k: 20 }),
        hiddenEntity: await dup('default', HIDDEN_ENTITIES[0]!, 'jane', { k: 20 }),
        second: await dup('second', ENT, 'second', { k: 20 }),
        missing: await dup('default', 'people/nobody', 'x'),
        absent: await dup('absent', ENT, 'x'),
      },
      trajectory: {
        world: await trajectory({ remote: true, excludePrivate: true }),
        local: await trajectory({ remote: false }),
        local_hidden: await trajectory({ remote: false, excludePrivate: true }),
        default: await trajectory({}),
        metric: await trajectory({ remote: true, excludePrivate: true, metric: 'arr', kind: 'metric', limit: 3 }),
        window: await trajectory({ remote: true, excludePrivate: true, since: '2026-03-02', until: '2026-03-23' }),
        hiddenEntity: await trajectory({ entitySlug: HIDDEN_ENTITIES[1], remote: true, excludePrivate: true }),
        second: await trajectory({ sourceId: 'second', remote: true, excludePrivate: true }),
        federated: await trajectory({ sourceIds: ['default', 'second'], remote: true, excludePrivate: true }),
        missing: await trajectory({ entitySlug: 'people/nobody', remote: true }),
        absent: await trajectory({ sourceId: 'absent', remote: true }),
      },
    };
  };
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.duplicates.recency.length).toBeGreaterThan(0);
  expect(answer.world.duplicates.embedding[0]).toBe('ent:notes/zed-open-note');
  expect(answer.world.trajectory.world.map(p => p.text)).toContain('ent:notes/zed-open-note');
  expect(answer.world.trajectory.second.map(p => p.text)).toEqual(['second:open', 'second:old', 'second:new']);
  expect(answer.world.trajectory.missing).toEqual([]);
  return answer;
});

parityTest('a remote caller reads the fact health of a source as the in-process read does', {
  methods: ['putPage', 'sealChunks', 'setPageAliases', 'addLink', 'setConfig', 'insertFacts', 'insertFact', 'expireFact', 'getFactsHealth'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await seedFacts(engine, backend);
  const read = async (as: As) => ({
    default: await as(() => engine.getFactsHealth('default')),
    second: await as(() => engine.getFactsHealth('second')),
    absent: await as(() => engine.getFactsHealth('absent')),
  });
  const answer = { world: await read(asWorld), alice: await read(asAlice) };
  expect(answer.world.default.total_active).toBeGreaterThan(0);
  expect(answer.world.default.total_expired).toBeGreaterThan(0);
  expect(answer.world.second.top_entities).toEqual([{ entity_slug: ENT, count: 3 }]);
  expect(answer.world.absent.total_active).toBe(0);
  return answer;
});
