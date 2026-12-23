/**
 * A deleted page stays stored until somebody deletes it for good, so its limits have to hold for what GBrain made from it.
 *
 * 1. Protects: once a page that is private or names readers was deleted longer ago than the retention window, the cycle's
 *    purge phase leaves a member none of the pages made from it (one or two steps away, saved with or without a file), nor
 *    the takes and timeline entries made from it on other pages; the owner still reads the pages. A page the owner opens
 *    again stays open. Restoring the deleted page puts the others back as they were. What was made from an open page stays.
 * 2. Fails when: a member reads one of them, the owner loses one, the phase closes a page twice, or a restore leaves one closed.
 * 3. Real seams: delete_page, runCycle, and a member's token through MCP dispatch, managed writing on and off, PGLite and Postgres.
 */
import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { runCycle } from '../src/core/cycle.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { operations } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { withTrustKeep } from '../src/core/persistence/context.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { persistSynthesis } from '../src/core/think/index.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { age, MODEL, put, unmanagedWhile } from './helpers/concept-rebuild-9653.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const BOARD = 'meetings/board', PERSON = 'people/alice-example', REPORT = 'reports/one', SECOND = 'reports/two';
const LIMITS = { open: 'visibility: world', private: 'visibility: private', readers: 'readable_by: [owner-example]' } as const;
const note = (title: string, limit: keyof typeof LIMITS, body: string) => `---\ntitle: ${title}\ntype: note\n${LIMITS[limit]}\n---\n${body}`;
const setup = ({ root }: { root: string }) => {
  const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'start');
};

type Brain = { engine: BrainEngine; ctx: OperationContext; root: string };
async function call({ engine, ctx }: Brain, name: string, params: Record<string, unknown> & { slug: string }): Promise<Record<string, unknown>> {
  const revision = (await engine.readPageSnapshot(params.slug, { sourceId: 'default', includeDeleted: true }))?.revision;
  return await operations.find(op => op.name === name)!.handler({ ...ctx, viaSubagent: false } as OperationContext,
    { request_id: randomUUID(), ...(revision ? { expected_revision: revision } : {}), ...params }) as Record<string, unknown>;
}
async function member(engine: BrainEngine): Promise<AuthInfo> {
  const token = await unmanagedWhile(engine, true, async () => {
    for (const id of ['bob-example', 'owner-example']) await engine.executeRaw('INSERT INTO access_members (id) VALUES ($1)', [id]);
    await setOwner(engine, 'owner-example');
    const minted = await mintLegacyToken(engine, { name: 'bob', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: 'bob-example' });
    return minted.token;
  });
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  return await provider.verifyAccessToken(token) as unknown as AuthInfo;
}
const night = ({ engine, root }: Brain, managed: boolean) => unmanagedWhile(engine, !managed, () => withEnv({ GBRAIN_CONSENT: undefined },
  () => runCycle(engine, { brainDir: root, phases: ['purge'], sourceId: 'default' })));

for (const backend of testBackends()) for (const managed of [true, false]) for (const limit of ['open', 'private', 'readers'] as const) for (const how of ['delete_page', 'another way'] as const) {
  test(`${backend}, managed writing ${managed ? 'on' : 'off'}: a page (${limit}) deleted by ${how} keeps its limit for what was made from it`, async () => {
    await managedBrain(async brain => {
      const { engine, ctx } = brain, bob = await member(engine);
      const id = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
      await put(ctx, PERSON, 'Alice.', 'person');
      await call(brain, 'put_page', { slug: BOARD, content: note('Board', 'open', 'The board met.') });
      const answer = (await unmanagedWhile(engine, !managed, () => persistSynthesis(engine, { question: 'What about the board?', answer: 'canaryanswer text.', gaps: [], citations: [],
        modelUsed: MODEL, pagesGathered: 1, takesGathered: 0, taint_refs: [{ table: 'pages', sourceId: 'default', slug: BOARD }] } as never, { sourceId: 'default' }))).slug;
      await call(brain, 'put_page', { slug: REPORT, content: note('One', 'open', 'canaryreport text') });
      await call(brain, 'put_page', { slug: SECOND, content: note('Two', 'open', 'canarysecond text') });
      await unmanagedWhile(engine, true, async () => {
        await engine.addTakesBatch([{ page_id: await id(PERSON), row_num: 1, claim: 'canarytake claim', kind: 'take', holder: 'world', weight: 0.7 }]);
        await engine.addTimelineEntry(PERSON, { date: '2026-04-20', summary: 'canarytimeline entry', source: 'test' }, { sourceId: 'default' });
        const board = [{ table: 'pages', id: await id(BOARD) }];
        await recordDerivationInputs(engine, { table: 'pages', id: await id(REPORT), sourceId: 'default' }, board);
        await recordDerivationInputs(engine, { table: 'pages', id: await id(SECOND), sourceId: 'default' }, [{ table: 'pages', id: await id(REPORT) }]);
        for (const [table, column] of [['takes', 'claim'], ['timeline_entries', 'summary']]) {
          const [row] = await engine.executeRaw<{ id: number }>(`SELECT id FROM ${table} WHERE ${column} LIKE 'canary%'`);
          await recordDerivationInputs(engine, { table: table!, id: Number(row!.id), sourceId: 'default' }, board);
        }
      });
      const ask = async (tool: string, params: Record<string, unknown>) => {
        __resetPrivateVisibilityCacheForTests();
        const out = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] });
        return out.content.map(part => part.text).join(' ');
      };
      const pages = async () => ({ answer: (await ask('get_page', { slug: answer })).includes('canaryanswer'), report: (await ask('get_page', { slug: REPORT })).includes('canaryreport'),
        second: (await ask('get_page', { slug: SECOND })).includes('canarysecond') });
      const rows = async () => ({ take: (await ask('takes_list', { page_slug: PERSON })).includes('canarytake'), timeline: (await ask('get_timeline', { slug: PERSON })).includes('canarytimeline') });
      const readable = limit === 'open', allPages = { answer: readable, report: readable, second: readable }, allRows = { take: readable, timeline: readable };

      const owner = () => call(brain, 'get_page', { slug: SECOND }).then(page => String(page.compiled_truth ?? page.content).includes('canarysecond'));

      if (limit !== 'open') await call(brain, 'put_page', { slug: BOARD, content: note('Board', limit, 'The board met.') });
      if (!managed) await unmanagedWhile(engine, true, () => engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'"));
      if (how === 'delete_page') await unmanagedWhile(engine, !managed, () => call(brain, 'delete_page', { slug: BOARD }));
      else await unmanagedWhile(engine, true, () => engine.softDeletePages([BOARD], { sourceId: 'default' }));
      await settleManagedGitEffects(engine);
      await age(engine, BOARD, 100);
      await night(brain, managed);
      expect({ ...await pages(), ...await rows() }).toEqual({ ...allPages, ...allRows });
      expect(await owner()).toBe(true);
      expect(await engine.readPageSnapshot(BOARD, { sourceId: 'default', includeDeleted: true })).not.toBeNull();
      if (limit === 'open') return;

      await settleManagedGitEffects(engine);
      await unmanagedWhile(engine, true, () => engine.transaction(tx => withTrustKeep(tx, ['pages'], () => tx.executeRaw("UPDATE pages SET frontmatter = frontmatter - 'visibility' - 'readable_by' WHERE slug = $1", [REPORT]))));
      expect((await pages()).report).toBe(true);
      await night(brain, managed);
      expect(await pages()).toEqual({ answer: false, report: true, second: false });

      await unmanagedWhile(engine, !managed, () => call(brain, 'restore_page', { slug: BOARD }));
      expect({ ...await pages(), ...await rows() }).toEqual({ answer: true, report: true, second: true, take: true, timeline: true });
    }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup });
  }, 240_000);
}

/** The next page read the label write makes fails once, as a dropped connection does. */
function failNextRead(engine: BrainEngine, slug: string): () => boolean {
  const read = engine.readPageSnapshot;
  let failed = false;
  engine.readPageSnapshot = async function (this: BrainEngine, at: string, ...rest: never[]) {
    if (!failed && at === slug && new Error().stack?.includes('stampLabels')) { failed = true; throw new Error('connection lost'); }
    return read.call(this, at, ...rest);
  } as typeof engine.readPageSnapshot;
  return () => { engine.readPageSnapshot = read; return failed; };
}

for (const backend of testBackends()) for (const managed of [true, false]) {
  const options = { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup }, on = `${backend}, managed writing ${managed ? 'on' : 'off'}`;
  const brainWith = (run: (at: Brain & { reads: (slug: string) => Promise<boolean>; labels: (slug: string) => Promise<Record<string, unknown>>; age: (hours?: number) => Promise<void> }) => Promise<void>) => managedBrain(async brain => {
    const { engine } = brain, bob = await member(engine);
    await call(brain, 'put_page', { slug: BOARD, content: note('Board', 'open', 'The board met.') });
    await run({ ...brain,
      reads: async slug => { __resetPrivateVisibilityCacheForTests();
        return (await dispatchToolCall(engine, 'get_page', { slug }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] })).content.map(part => part.text).join(' ').includes('canary'); },
      labels: async slug => { const { visibility, readable_by } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page.frontmatter; return { visibility, readable_by }; },
      age: async (hours = 100) => { await settleManagedGitEffects(engine); await age(engine, BOARD, hours); } });
  }, options);
  const madeFrom = async (engine: BrainEngine, made: string, from: string) => unmanagedWhile(engine, true, async () => {
    const id = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
    await recordDerivationInputs(engine, { table: 'pages', id: await id(made), sourceId: 'default' }, [{ table: 'pages', id: await id(from) }]);
  });
  const gone = async (brain: Brain, limit: 'private' | 'readers') => {
    await call(brain, 'put_page', { slug: BOARD, content: note('Board', limit, 'The board met.') });
    if (!managed) await unmanagedWhile(brain.engine, true, () => brain.engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'"));
    await unmanagedWhile(brain.engine, true, () => brain.engine.softDeletePages([BOARD], { sourceId: 'default' }));
  };

  test(`${on}: a page the night could not label is labelled the next night, and a restore that could not finish is finished`, () => brainWith(async at => {
    const { engine } = at;
    await call(at, 'put_page', { slug: REPORT, content: '---\ntitle: One\ntype: note\nreadable_by: [bob-example, owner-example]\n---\ncanaryreport' });
    await madeFrom(engine, REPORT, BOARD);
    await gone(at, 'readers');
    await at.age();
    let failed = failNextRead(engine, REPORT);
    await night(at, managed);
    expect(failed()).toBe(true);
    await night(at, managed);
    expect(await at.reads(REPORT)).toBe(false);
    expect(await at.labels(REPORT)).toEqual({ visibility: 'private', readable_by: [] });

    failed = failNextRead(engine, REPORT);
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: BOARD }));
    expect(failed()).toBe(true);
    await night(at, managed);
    expect((await at.labels(REPORT)).readable_by).toEqual(['bob-example', 'owner-example']);
    expect(await at.reads(REPORT)).toBe(true);
  }), 240_000);

  test(`${on}: a page that only names the deleted one stays closed when a new page takes the name, and opens when it is restored`, () => brainWith(async at => {
    const { engine } = at;
    await call(at, 'put_page', { slug: REPORT, content: `---\ntitle: One\ntype: note\nderived_from: [${BOARD}]\n---\ncanaryreport` });
    await gone(at, 'private');
    await at.age();
    await night(at, managed);
    expect(await at.reads(REPORT)).toBe(false);
    expect((await at.labels(REPORT)).visibility).toBe('private');
    await unmanagedWhile(engine, true, () => engine.restorePage(BOARD, { sourceId: 'default' }));
    await night(at, managed);
    expect((await at.labels(REPORT)).visibility).toBeUndefined();
    await unmanagedWhile(engine, true, () => engine.softDeletePages([BOARD], { sourceId: 'default' }));
    await at.age();
    await night(at, managed);
    await call(at, 'put_page', { slug: BOARD, content: note('New board', 'open', 'canarynew page') });
    expect(await at.reads(BOARD)).toBe(true);
    await night(at, managed);
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);

  test(`${on}: a made page that was deleted too is closed after somebody restores it`, () => brainWith(async at => {
    const { engine } = at;
    await call(at, 'put_page', { slug: REPORT, content: note('One', 'open', 'canaryreport') });
    await madeFrom(engine, REPORT, BOARD);
    await gone(at, 'private');
    await unmanagedWhile(engine, !managed, () => call(at, 'delete_page', { slug: REPORT }));
    await at.age();
    await night(at, managed);
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: REPORT }));
    await night(at, managed);
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);

  test(`${on}: a page that names two deleted ones stays closed until both are restored`, () => brainWith(async at => {
    const { engine } = at, OTHER = 'meetings/other';
    await call(at, 'put_page', { slug: OTHER, content: note('Other', 'private', 'The other board.') });
    await call(at, 'put_page', { slug: REPORT, content: `---\ntitle: One\ntype: note\nderived_from: [${BOARD}, ${OTHER}]\n---\ncanaryreport` });
    await gone(at, 'private');
    await unmanagedWhile(engine, true, () => engine.softDeletePages([OTHER], { sourceId: 'default' }));
    await at.age();
    await age(engine, OTHER, 100);
    await night(at, managed);
    expect((await at.labels(REPORT)).visibility).toBe('private');
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: BOARD }));
    await call(at, 'put_page', { slug: BOARD, content: note('Board', 'open', 'The board met.') });
    await night(at, managed);
    expect((await at.labels(REPORT)).visibility).toBe('private');
    expect(await at.reads(REPORT)).toBe(false);
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: OTHER }));
    await night(at, managed);
    expect((await at.labels(REPORT)).visibility).toBeUndefined();
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);

  for (const next of ['open', 'private'] as const) test(`${on}: a new page (${next}) under the deleted name, deleted and restored, opens nothing that was closed`, () => brainWith(async at => {
    const { engine } = at;
    await call(at, 'put_page', { slug: REPORT, content: note('One', 'open', 'canaryreport') });
    await put(at.ctx, PERSON, 'Alice.', 'person');
    await madeFrom(engine, REPORT, BOARD);
    await unmanagedWhile(engine, true, async () => {
      const id = async (slug: string) => Number((await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE slug = $1', [slug]))[0]!.id);
      await engine.addTimelineEntry(PERSON, { date: '2026-04-20', summary: 'canarytimeline entry', source: 'test' }, { sourceId: 'default' });
      const [entry] = await engine.executeRaw<{ id: number }>("SELECT id FROM timeline_entries WHERE summary LIKE 'canary%'");
      await recordDerivationInputs(engine, { table: 'timeline_entries', id: Number(entry!.id), sourceId: 'default' }, [{ table: 'pages', id: await id(BOARD) }]);
    });
    const hidden = async () => (await engine.executeRaw("SELECT 1 FROM needs_rederive WHERE derived_table = 'timeline_entries'")).length;
    await gone(at, 'private');
    await at.age();
    await night(at, managed);
    expect({ page: await at.reads(REPORT), hidden: await hidden() }).toEqual({ page: false, hidden: 1 });
    await call(at, 'put_page', { slug: BOARD, content: note('New board', next, 'Another board.') });
    await unmanagedWhile(engine, !managed, () => call(at, 'delete_page', { slug: BOARD }));
    if (next === 'private') { await at.age(); await night(at, managed); }
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: BOARD }));
    await night(at, managed);
    expect({ page: await at.reads(REPORT), hidden: await hidden() }).toEqual({ page: false, hidden: 1 });
  }), 240_000);

  test(`${on}: a page the owner closed after the night could not label it stays closed when the deleted page is restored`, () => brainWith(async at => {
    const { engine } = at;
    await call(at, 'put_page', { slug: REPORT, content: note('One', 'open', 'canaryreport') });
    await madeFrom(engine, REPORT, BOARD);
    await gone(at, 'private');
    await at.age();
    const failed = failNextRead(engine, REPORT);
    await night(at, managed);
    expect(failed()).toBe(true);
    await call(at, 'put_page', { slug: REPORT, content: note('One', 'private', 'canaryreport') });
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: BOARD }));
    await night(at, managed);
    expect((await at.labels(REPORT)).visibility).toBe('private');
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);

  test(`${on}: a page made from two deleted ones stays closed when one is restored whose own label write had failed`, () => brainWith(async at => {
    const { engine } = at, OTHER = 'meetings/other';
    await call(at, 'put_page', { slug: OTHER, content: note('Other', 'private', 'The other board.') });
    await call(at, 'put_page', { slug: REPORT, content: note('One', 'open', 'canaryreport') });
    await madeFrom(engine, REPORT, BOARD);
    await madeFrom(engine, REPORT, OTHER);
    await gone(at, 'private');
    await unmanagedWhile(engine, true, () => engine.softDeletePages([OTHER], { sourceId: 'default' }));
    await at.age();
    await age(engine, OTHER, 90);
    const failed = failNextRead(engine, REPORT);
    await night(at, managed);
    expect(failed()).toBe(true);
    expect(await at.reads(REPORT)).toBe(false);
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: BOARD }));
    expect(await at.reads(REPORT)).toBe(false);
    await night(at, managed);
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);

  test(`${on}: a page whose label was written by a run that then stopped stays closed when the deleted page is restored`, () => brainWith(async at => {
    const { engine } = at;
    await call(at, 'put_page', { slug: REPORT, content: note('One', 'open', 'canaryreport') });
    await madeFrom(engine, REPORT, BOARD);
    await gone(at, 'private');
    await at.age();
    const set = engine.setConfig;
    let saves = 0;
    engine.setConfig = async function (this: BrainEngine, key: string, value: string) {
      if (key.startsWith('purge.closed_deletions.page.') && ++saves === 2) throw new Error('connection lost');
      return set.call(this, key, value);
    } as typeof engine.setConfig;
    try { await night(at, managed); } finally { engine.setConfig = set; }
    expect(saves).toBe(2);
    await unmanagedWhile(engine, !managed, () => call(at, 'restore_page', { slug: BOARD }));
    await night(at, managed);
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);

  test(`${on}: a page that names a deleted page and a private one is closed once only the deleted one hides it`, () => brainWith(async at => {
    const { engine } = at, OTHER = 'meetings/other';
    await call(at, 'put_page', { slug: OTHER, content: note('Other', 'private', 'The other board.') });
    await call(at, 'put_page', { slug: REPORT, content: `---\ntitle: One\ntype: note\nderived_from: [${BOARD}, ${OTHER}]\n---\ncanaryreport` });
    await gone(at, 'private');
    await at.age();
    await night(at, managed);
    await call(at, 'put_page', { slug: OTHER, content: note('Other', 'open', 'The other board.') });
    await night(at, managed);
    await call(at, 'put_page', { slug: BOARD, content: note('New board', 'open', 'canarynew page') });
    expect(await at.reads(BOARD)).toBe(true);
    expect(await at.reads(REPORT)).toBe(false);
  }), 240_000);
}
