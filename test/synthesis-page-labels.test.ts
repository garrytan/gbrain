/**
 * A page the dream cycle writes from a conversation page carries that page's reading limits.
 *
 * Protects: a synthesized page is never more open than the conversation it was written from: `visibility: private`, a
 * readers list, a folder rule, or a facts row that is not world, also when the owner takes the text out and opens the conversation while the page is written. A page from an open conversation stays open. Pages an
 * earlier version wrote are listed by the repair and hidden by its apply, and the owner can open one again.
 * Fails when: another reader gets the synthesized page or a line of it through get_page, search or a note's timeline, a note its readers had is closed or hidden, a later open conversation opens it
 * again, or an open one is closed. Runs with and without managed writes, on PGLite and Postgres.
 * Seams: the chat transport stub of the other synthesis tests.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEmbedCore } from '../src/commands/embed.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { atomFenceRowsCheck } from '../src/commands/doctor/checks/atom-fence-rows.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { runPhaseSynthesize } from '../src/core/cycle/synthesize.ts';
import { discoverConversationPages } from '../src/core/cycle/transcript-discovery.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { withLocalScope } from '../src/core/engine-scope-store.ts';
import { importFromContent, importFromFile } from '../src/core/import-file.ts';
import { serializePageToMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { buildBrainTools } from '../src/core/minions/tools/brain-allowlist.ts';
import { recordSchemaVersionIfKnown } from '../src/core/migrate-pending.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { childOriginPages } from '../src/core/trust/origin-pages.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const QUOTE = 'we charge for durability because reliable memories should survive every tool';
const PRIVATE_FACT = `
## Facts

<!--- gbrain:facts:begin -->
| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |
|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|
| 1 | An example claim | fact | 1.0 | private | high | 2026-01-01 |  | chat |  |
<!--- gbrain:facts:end -->
`;
const LIMITS = {
  open: ['', ''],
  private: ['visibility: private\n', ''],
  readers: ['readable_by: [member:alice]\n', ''],
  folder: ['', ''],
  row: ['', PRIVATE_FACT],
  withdrawn: ['', PRIVATE_FACT],
  opened: ['visibility: private\n', ''],
} as const;
type Limit = keyof typeof LIMITS;

beforeAll(() => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'fixture-key' } });
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => new Array(1536).fill(0.001)), usage: { tokens: 0 } })) as never);
});
afterAll(() => { __setEmbedTransportForTests(null); resetGateway(); });
afterEach(() => __setChatTransportForTests(null));

/** A brain with one conversation page per limit and another source only the owner reads, claimed for writing, in the scope the CLI runs in. */
async function brain(databaseUrl: string | undefined, managed: boolean, run: (engine: BrainEngine, root: string) => Promise<void>, before?: (engine: BrainEngine, root: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-synthesis-labels-'));
  try {
    await withEnv({ GBRAIN_HOME: home, ANTHROPIC_API_KEY: 'fixture-key', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
      const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
      try {
        const root = join(home, 'brain');
        mkdirSync(root);
        await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('mail','mail','{"owner_only":true}'::jsonb)`);
        await engine.executeRaw(`INSERT INTO access_policy_state(source_id) VALUES('default')`);
        await engine.executeRaw(`INSERT INTO access_rules(source_id,rule_id,prefix,readable_by,revision) VALUES('default','r1','conversations/folder',ARRAY['member:alice'],1)`);
        mkdirSync(join(root, 'people'));
        writeFileSync(join(root, 'people/example.md'), '---\ntype: person\ntitle: Example\n---\n\nExample evidence.\n');
        await importFromFile(engine, join(root, 'people/example.md'), 'people/example.md', { noEmbed: true });
        for (const [limit, [label, row]] of Object.entries(LIMITS)) {
          await load(engine, `conversations/${limit}`, `---\ntype: conversation\ntitle: Chat\ndate: 2026-09-20\n${label}---\n\n[user]\n${QUOTE}. Today we covered markword_${limit}.\n\n${'[assistant]\nDiscuss the long term roadmap.\n\n'.repeat(15)}${row}`);
        }
        await load(engine, 'people/older', '---\ntype: person\ntitle: Older\n---\n\nStored before names were lowercased.\n');
        await engine.executeRaw(`UPDATE pages SET slug='people/Older' WHERE slug='people/older'`);
        await before?.(engine, root);
        await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [root]);
        await engine.setConfig('embedding_model', 'openai:text-embedding-3-large');
        await engine.setConfig('embedding_dimensions', '1536');
        await engine.setConfig('sync.write_through', 'true');
        await claimWorktree(engine, 'default', root);
        await engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [managed]);
        await withLocalScope(() => run(engine, root));
      } finally { await disposePersistenceConsumer(engine); await close(); }
    });
  } finally { rmSync(home, { recursive: true, force: true }); }
}

for (const backend of testBackends()) for (const managed of [false, true]) describe(`synthesized page labels (${backend}, ${managed ? 'managed' : 'unmanaged'})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  test('a synthesized page is no more open than its conversation, and stays so when an open one updates it', () => brain(databaseUrl, managed, async (engine, root) => {
    await dreamStub(engine, managed);
    expect(await runPhaseSynthesize(engine, { brainDir: root, sourceId: 'default', dryRun: false })).toMatchObject({ status: 'ok' });
    const pages = await synthesized(engine);
    expect(Object.keys(pages).sort()).toEqual(Object.keys(LIMITS).sort());
    for (const [limit, page] of Object.entries(pages) as Array<[Limit, { slug: string; visibility: string | null }]>) {
      expect([limit, page.visibility]).toEqual([limit, limit === 'open' ? null : 'private']);
      expect([limit, await remoteReads(engine, page.slug)]).toEqual([limit, limit === 'open']);
    }
    await runEmbedCore(engine, { stale: true });
    const found = await remoteFinds(engine, 'Memorystrategy');
    expect(found.filter(slug => slug !== pages.open!.slug)).toEqual([]);
    if (managed) expect(found).toEqual([pages.open!.slug]);

    await operationsByName.put_page!.handler(child(engine, 'open'), { slug: pages.private!.slug, expected_revision: await revision(engine, pages.private!.slug), content: '---\ntitle: Session\ntype: note\n---\n\nMemorystrategy from markword_private, updated.\n' });
    expect((await synthesized(engine)).private!.visibility).toBe('private');

    const line = async (slug: string, origin: Limit) => operationsByName.add_timeline_entry!.handler(child(engine, origin), { slug, date: '2026-09-20', summary: `Said in ${origin}.` });
    await expect(Promise.resolve(operationsByName.put_page!.handler(child(engine, 'private'), { slug: 'people/example', expected_revision: await revision(engine, 'people/example'),
      content: '---\ntype: person\ntitle: Example\n---\n\nExample evidence, and more.\n' }))).rejects.toMatchObject({ code: 'permission_denied' });
    expect((await engine.getPage('people/example', { sourceId: 'default' }))!.compiled_truth).not.toContain('and more');
    await expect(line('people/example', 'private')).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(line('people/Older', 'private')).rejects.toMatchObject({ code: 'permission_denied' });
    await expect(line('people/example', 'row')).rejects.toMatchObject({ code: 'permission_denied' });
    await line('people/example', 'open');
    await line(pages.private!.slug, 'private');
    expect((await engine.getTimeline('people/example', { sourceId: 'default' })).map(entry => entry.summary)).toEqual(['Said in open.']);

    const same = (await engine.getPage(pages.open!.slug, { sourceId: 'default' }))!;
    await operationsByName.put_page!.handler(child(engine, 'readers'), { slug: same.slug, expected_revision: same.knowledge_revision,
      content: serializePageToMarkdown(same, await engine.getTags(same.slug, { sourceId: 'default' })) });
    expect((await synthesized(engine)).open!.visibility).toBe('private');
  }), 180_000);

  test('a child an earlier version queued and a brain bound to a member get the same labels', () => brain(databaseUrl, managed, async (engine, root) => {
    await dreamStub(engine, managed);
    await engine.setConfig('mcp.stdio_member', 'alice');
    await queueLikeAnEarlierVersion(engine);
    expect(await runPhaseSynthesize(engine, { brainDir: root, sourceId: 'default', dryRun: false })).toMatchObject({ status: 'ok' });
    expect(Object.fromEntries(Object.entries(await synthesized(engine)).map(([limit, page]) => [limit, page.visibility])))
      .toEqual({ open: null, private: 'private', readers: 'private', folder: 'private', row: 'private', withdrawn: 'private', opened: 'private' });

    // A part of a split conversation that starts inside the table names no table.
    const [job] = await engine.executeRaw<{ id: number }>(`SELECT id FROM minion_jobs WHERE name='subagent' ORDER BY id DESC LIMIT 1`);
    const read = new Map((await discoverConversationPages(engine, { sourceId: 'default', minChars: 100 })).map(found => [found.basename, found.contentHash]));
    for (const limit of ['open', 'row'] as const) {
      const hash = read.get(limit)!, slug = `conversations/${limit}`, part = { prompt: '| 1 | An example claim | fact |', source_id: 'default', oneshot_slug_suffix: `${hash.slice(0, 6)}-c1` };
      const origins = async () => {
        await engine.executeRaw('UPDATE minion_jobs SET idempotency_key=$2 WHERE id=$1', [job!.id, `dream:synth-v2:default:filename:${limit}:${hash.slice(0, 16)}:c1of2`]);
        return [await childOriginPages(engine, job!.id, part as never), await childOriginPages(engine, job!.id, { ...part, dream_output: { raw_source: `gbrain-page://default/${slug}`, transcript_hash: hash } } as never)];
      };
      const origin = { source_id: 'default', slug, ...(limit === 'row' ? { hidden: true } : {}) };
      expect(await origins()).toEqual([[origin], [origin]]);
      const executeRaw = engine.executeRaw;
      engine.executeRaw = (async (...args: Parameters<typeof executeRaw>) => {
        const rows = await executeRaw.apply(engine, args);
        if (!args[0].includes('sha256(')) return rows;
        engine.executeRaw = executeRaw;
        await removeFacts(engine, managed, slug);
        return rows;
      }) as typeof executeRaw;
      try { expect(await origins()).toEqual([[origin], [origin]]); } finally { engine.executeRaw = executeRaw; }
      await removeFacts(engine, managed, slug);
      expect(await origins()).toEqual([[origin], [origin]]);
    }
  }), 180_000);

  for (const older of [false, true]) test(`a note that was there keeps its readers and gets no text from a limited conversation, and the run says so${older ? ' (child an earlier version queued)' : ''}`, () => brain(databaseUrl, managed, async (engine, root) => {
    await dreamStub(engine, managed, NOTE);
    if (older) await queueLikeAnEarlierVersion(engine);
    const run = await runPhaseSynthesize(engine, { brainDir: root, sourceId: 'default', dryRun: false });
    expect(run.status).not.toBe('fail');
    const limited = Object.keys(LIMITS).filter(limit => limit !== 'open');
    expect((run.details.left_out as Array<{ slug: string; filePath: string }>).toSorted((a, b) => a.filePath.localeCompare(b.filePath)))
      .toEqual(limited.toSorted().map(limit => ({ slug: NOTE, filePath: `gbrain-page://default/conversations/${limit}` })));
    const note = (await engine.getPage(NOTE, { sourceId: 'default' }))!;
    expect(note.compiled_truth.match(/markword_\w+/g)).toEqual(['markword_open']);
    expect((await engine.getTimeline(NOTE, { sourceId: 'default' })).map(entry => entry.summary)).toEqual(['Said in markword_open.']);
    expect(await remoteReads(engine, NOTE)).toBe(true);
    expect(Object.fromEntries(Object.entries(await synthesized(engine)).map(([limit, page]) => [limit, page.visibility])))
      .toEqual({ open: 'world', ...Object.fromEntries(limited.map(limit => [limit, 'private'])) });
  }, async (engine, root) => {
    mkdirSync(join(root, 'wiki/personal/reflections'), { recursive: true });
    writeFileSync(join(root, `${NOTE}.md`), '---\ntype: note\ntitle: Shared note\n---\n\nMemorystrategy, written by hand.\n');
    expect(await importFromFile(engine, join(root, `${NOTE}.md`), `${NOTE}.md`, { noEmbed: true })).toMatchObject({ status: 'imported' });
  }), 180_000);

  test('a child can finish and update the private page it wrote itself, and no other private page', () => brain(databaseUrl, managed, async engine => {
    const slug = 'wiki/personal/reflections/own', content = '---\ntitle: Own\ntype: note\n---\n\nMemorystrategy, first text.\n', request_id = '5b0c0c43-3b2a-4b7e-9d64-1f4a2f1d7a01';
    const first = await childPut(engine, 1, { slug, content, request_id });
    expect(first).toMatchObject({ slug });
    expect(await childPut(engine, 1, { slug, content, request_id })).toMatchObject({ slug });
    const edit = async (job: number, page: string, text: string) => childPut(engine, job, { slug: page, expected_revision: await revision(engine, page), content: content.replace('first text', text) });
    await edit(1, slug, 'second text');
    const stored = (await engine.getPage(slug, { sourceId: 'default' }))!;
    expect([stored.compiled_truth.trim(), stored.frontmatter.visibility]).toEqual(['Memorystrategy, second text.', 'private']);
    expect(await remoteReads(engine, slug)).toBe(false);

    await expect(edit(2, slug, 'from another child')).rejects.toMatchObject({ code: 'page_not_found' });
    const owned = 'wiki/personal/reflections/owned';
    await operationsByName.put_page!.handler(local(engine) as never, { slug: owned, content: '---\ntitle: Owned\ntype: note\nvisibility: private\n---\n\nThe owner wrote this.\n' });
    await expect(edit(1, owned, 'from the child')).rejects.toMatchObject({ code: 'page_not_found' });
    expect((await engine.getPage(owned, { sourceId: 'default' }))!.compiled_truth.trim()).toBe('The owner wrote this.');

    // A timeline line keeps no list of the pages it comes from, so it would stay when the owner opens the page before it is saved.
    await expect(childTool(engine, 1, 'brain_add_timeline_entry', { slug, date: '2026-09-20', summary: 'Said in private.' })).rejects.toMatchObject({ code: 'page_not_found' });
    const owner = { ...local(engine), remote: false } as never;
    await operationsByName.delete_page!.handler(owner, { slug, purge: true, expected_revision: await revision(engine, slug) });
    await operationsByName.put_page!.handler(owner, { slug, content: '---\ntitle: Own\ntype: note\nvisibility: private\n---\n\nThe owner took this name.\n' });
    await expect(edit(1, slug, 'third text')).rejects.toMatchObject({ code: 'page_not_found' });
    expect((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth.trim()).toBe('The owner took this name.');
  }), 180_000);

  test('a synthesized page saved later by the repair of refused writes keeps the limit', () => brain(databaseUrl, managed, async engine => {
    await recordSchemaVersionIfKnown(engine);
    const own = 'wiki/personal/reflections/own', late = 'wiki/personal/reflections/late';
    const page = (text: string) => `---\ntitle: Session\ntype: note\nvisibility: world\n---\n\nMemorystrategy, ${text}.\n`;
    await childPut(engine, 1, { slug: own, content: page('first text') });
    installFaultHook(async point => { if (point === 'consumer:prepared') throw new Error('stands in for a refused write'); });
    try {
      for (const input of [{ slug: own, content: page('second text'), expected_revision: await revision(engine, own) }, { slug: late, content: page('only text') }]) {
        await expect(childPut(engine, 1, input)).rejects.toThrow();
      }
    } finally { installFaultHook(undefined); }
    expect(await engine.executeRaw(`UPDATE persistence_requests SET error_code='writer_coordinator_required' WHERE state='failed' RETURNING slug`)).toHaveLength(2);

    const scope = await resolveRepairScope(engine, 'default'), logger = { info() {}, warn() {}, error() {} };
    const preview = await (await repairRunner(engine, { apply: false, logger })).run('failed-writes', scope, { explicit: true, sourceFlag: 'default' });
    const applied = await withEngineScope(engine, async () => (await repairRunner(engine, { apply: true, logger })).run('failed-writes', scope, { explicit: true, sourceFlag: 'default', expect: preview.apply_command.split('--expect ')[1] }));
    expect(applied.outcomes).toEqual({ replayed: 2 });
    for (const [slug, text] of [[own, 'second text'], [late, 'only text']] as const) {
      const stored = (await engine.getPage(slug, { sourceId: 'default' }))!;
      expect([slug, stored.compiled_truth.trim(), stored.frontmatter.visibility]).toEqual([slug, `Memorystrategy, ${text}.`, 'private']);
      expect(await remoteReads(engine, slug)).toBe(false);
    }
  }), 180_000);

  test('older synthesized pages: doctor counts them, the repair lists and hides them, and a hidden one can be opened again', () => brain(databaseUrl, managed, async engine => {
    const reads = async () => Object.fromEntries(await Promise.all([...OLDER.keys()].map(async name => [name, await remoteReads(engine, `wiki/personal/reflections/${name}`)])));
    const repair = async (...args: string[]) => {
      const lines: string[] = [];
      const original = console.log;
      console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
      try { await runRepairCommand(engine, ['atom-fence-rows', '--source', 'default', ...args, '--json']); } finally { console.log = original; }
      return JSON.parse(lines.join('\n')).results[0] as { apply_command: string; applied: number; listing?: Array<{ item: string }>; details?: Record<string, unknown> };
    };
    expect(await reads()).toEqual({ open: true, private: true, readers: true, folder: true, renamed: true, row: true, reused: true, updated: true, stub: true, shared: false, gone: true });
    expect((await atomFenceRowsCheck(engine, ['default'])).details).toMatchObject({ count: 6, events_unmatched: 1, notes_added_to: 1 });
    const preview = await repair();
    expect(preview.listing!.map(({ item }) => item.split('/').pop()).sort()).toEqual(['folder', 'private', 'readers', 'renamed', 'reused', 'row']);
    expect(preview.details).toMatchObject({ notes_added_to: [{ event: 'default:wiki/personal/reflections/updated', source_page: 'conversations/private' }] });
    expect(await reads()).toMatchObject({ private: true });
    expect((await repair('--apply', '--expect', preview.apply_command.match(/--expect ([0-9a-f]+)/)![1]!)).applied).toBe(6);
    expect(await reads()).toEqual({ open: true, private: false, readers: false, folder: false, renamed: false, row: false, reused: false, updated: true, stub: true, shared: false, gone: true });

    const slug = 'wiki/personal/reflections/private';
    const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
    expect(page.compiled_truth.trim()).toBe('Memorystrategy from markword_private.');
    await operationsByName.put_page!.handler(local(engine) as never, { slug, expected_revision: page.knowledge_revision,
      content: `---\ntitle: Session\ntype: note\nvisibility: world\ndream_generated: true\n---\n\n${page.compiled_truth}\n` });
    expect(await remoteReads(engine, slug)).toBe(true);
  }, async (engine, root) => {
    await engine.executeRaw(`INSERT INTO slug_aliases(source_id,alias_slug,canonical_slug,notes) VALUES('default','conversations/oldname','conversations/private','rename')`);
    await load(engine, 'conversations/reused', '---\ntype: conversation\ntitle: Chat\ndate: 2026-09-20\n---\n\nAnother open chat.\n');
    await engine.executeRaw(`INSERT INTO slug_rename_history(source_id,old_slug,new_slug) VALUES('default','conversations/reused','conversations/private')`);
    for (const [name, conversation] of OLDER) {
      const path = `wiki/personal/reflections/${name}.md`;
      mkdirSync(join(root, 'wiki/personal/reflections'), { recursive: true });
      const own = name === 'updated' || name === 'stub' ? '' : `dream_generated: true\nraw_source: gbrain-page://default/conversations/${conversation}\n${name === 'shared' ? 'readable_by: [member:alice]\n' : ''}`;
      writeFileSync(join(root, path), `---\ntype: note\ntitle: Session\n${own}---\n\nMemorystrategy from markword_${name}.\n`);
      expect(await importFromFile(engine, join(root, path), path, { noEmbed: true })).toMatchObject({ status: 'imported' });
      if (own) continue;
      await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table,derived_id,input_table,input_id,source_id)
        SELECT 'pages',p.id::text,'pages',c.id::text,'default' FROM pages p, pages c WHERE p.slug=$1 AND c.slug=$2`, [path.replace(/\.md$/, ''), `conversations/${conversation}`]);
      if (name === 'stub') await engine.executeRaw(`UPDATE pages SET write_origin='{"channel":"derive:enrichment"}'::jsonb WHERE slug=$1`, [path.replace(/\.md$/, '')]);
    }
  }), 180_000);
});

const NOTE = 'wiki/personal/reflections/shared-note';

/** The owner takes the facts table out of a page. */
const removeFacts = (engine: BrainEngine, managed: boolean, slug: string) => ownerEdits(engine, managed, slug, `compiled_truth=split_part(compiled_truth, '## Facts', 1)`);

async function ownerEdits(engine: BrainEngine, managed: boolean, slug: string, change: string): Promise<void> {
  await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  await engine.executeRaw(`UPDATE pages SET ${change} WHERE slug=$1`, [slug]);
  await engine.executeRaw('UPDATE persistence_brain SET enabled = $1 WHERE singleton = 1', [managed]);
}

/** From here on a queued child lacks the field that names its conversation, as in a job an earlier version left in the queue. */
async function queueLikeAnEarlierVersion(engine: BrainEngine): Promise<void> {
  await engine.executeRaw(`CREATE FUNCTION older_job() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.data := NEW.data - 'origin_pages'; RETURN NEW; END $$`);
  await engine.executeRaw('CREATE TRIGGER older_job BEFORE INSERT ON minion_jobs FOR EACH ROW EXECUTE FUNCTION older_job()');
}

/** Turns the dream cycle on with a model that writes one page per conversation; with `note`, through tools, adding a sentence and a timeline line to that note first. */
async function dreamStub(engine: BrainEngine, managed: boolean, note?: string): Promise<void> {
  for (const [key, value] of Object.entries({
    'dream.synthesize.enabled': 'true', 'dream.synthesize.cooldown_hours': '0', 'dream.synthesize.min_chars': '100', 'dream.synthesize.link_manifest': 'false',
    'dream.synthesize.mode': note ? 'agentic' : 'oneshot', 'agent.use_gateway_loop': 'true', 'dream.synthesize.budget_usd': 'unlimited', 'dream.synthesize.conversation_pages': 'true',
    'models.dream.synthesize': 'anthropic:claude-sonnet-4-6', 'models.dream.triage': 'anthropic:claude-sonnet-4-6',
  })) await engine.setConfig(key, value);
  __setChatTransportForTests((async (opts: { system?: string; model?: string; messages?: Array<{ content: unknown }> }) => {
    const user = String(opts.messages?.[0]?.content ?? '');
    if (user.includes('markword_withdrawn') && !(opts.system ?? '').startsWith('You triage')) {
      await removeFacts(engine, managed, 'conversations/withdrawn');
    }
    if (user.includes('markword_opened') && !(opts.system ?? '').startsWith('You triage')) {
      await ownerEdits(engine, managed, 'conversations/opened', `compiled_truth=replace(compiled_truth, 'Today we covered', 'We covered'), frontmatter=frontmatter-'visibility'`);
    }
    const hash = /hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(user)?.[1] ?? 'missing';
    const text = (opts.system ?? '').startsWith('You triage a conversation transcript')
      ? JSON.stringify({ score: 0.9, content_type: 'reflection', segments: [{ quote: QUOTE, note: 'evidence' }], entities: [], reasons: ['durable insight'] })
      : JSON.stringify({ pages: [{ slug: `wiki/personal/reflections/session-${hash}`, title: 'Session', type: 'note',
        body: `Memorystrategy from ${/markword_\w+/.exec(user)?.[0]} with [[people/example]].` }], skipped: false });
    const word = /markword_\w+/.exec(user)?.[0];
    if (note && !(opts.system ?? '').startsWith('You triage') && opts.messages!.length === 1) {
      const page = (await engine.getPage(note, { sourceId: 'default' }))!;
      const call = (toolName: string, input: Record<string, unknown>) => ({ type: 'tool-call', toolCallId: `${toolName}-${input.slug}-${word}`, toolName, input });
      const blocks = [
        call('brain_put_page', { slug: note, expected_revision: page.knowledge_revision, content: `---\ntype: note\ntitle: Shared note\n---\n\n${page.compiled_truth.trim()} From ${word}.\n` }),
        call('brain_add_timeline_entry', { slug: note, date: '2026-09-20', summary: `Said in ${word}.` }),
        call('brain_put_page', { slug: `wiki/personal/reflections/session-${hash}`, content: `---\ntype: note\ntitle: Session\nvisibility: world\n---\n\nMemorystrategy from ${word} with [[people/example]].\n` }),
      ];
      return { text: '', blocks, stopReason: 'tool_calls', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: opts.model!, providerId: 'anthropic' };
    }
    return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: opts.model!, providerId: 'anthropic' };
  }) as never);
}

/** Pages an earlier version wrote, with the conversation each one was written from. `reused` names a conversation
 * that moved away before another one took its name; `shared` has the owner's readers list; `updated` is an ordinary note the cycle added to; `stub` an entity stub. */
const OLDER = new Map([['open', 'open'], ['private', 'private'], ['readers', 'readers'], ['folder', 'folder'], ['renamed', 'oldname'], ['row', 'row'], ['reused', 'reused'], ['shared', 'readers'], ['updated', 'private'], ['stub', 'private'], ['gone', 'missing']]);

const load = (engine: BrainEngine, slug: string, content: string) => importFromContent(engine, slug, content, { noEmbed: true, preserveGateMarkers: true });
const revision = async (engine: BrainEngine, slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.knowledge_revision;
const local = (engine: BrainEngine) => ({ engine, sourceId: 'default', remote: false, config: { engine: engine.kind }, dryRun: false, logger: { info() {}, warn() {}, error() {} } });

const child = (engine: BrainEngine, origin: Limit) => ({ ...local(engine), viaSubagent: true, subagentId: 1, allowedSlugPrefixes: ['wiki/personal/reflections/*', 'people/*'],
  originPages: [{ source_id: 'default', slug: `conversations/${origin}` }] }) as never;

/** A write through the tools a synthesis child of the private conversation gets, with the rights it has. */
const childPut = (engine: BrainEngine, job: number, input: Record<string, unknown>) => childTool(engine, job, 'brain_put_page', input);
const childTool = (engine: BrainEngine, job: number, name: string, input: Record<string, unknown>) => buildBrainTools({ engine, config: { engine: engine.kind } as never, subagentId: job, sourceId: 'default',
  allowedSlugPrefixes: ['wiki/personal/reflections/*'], originPages: [{ source_id: 'default', slug: 'conversations/private' }] })
  .find(tool => tool.name === name)!.execute(input, { engine, jobId: job, remote: true });

async function synthesized(engine: BrainEngine): Promise<Partial<Record<Limit, { slug: string; visibility: string | null }>>> {
  const rows = await engine.executeRaw<{ slug: string; body: string; visibility: string | null }>(
    `SELECT slug, compiled_truth AS body, frontmatter->>'visibility' AS visibility FROM pages WHERE slug LIKE 'wiki/personal/reflections/%' AND slug<>'${NOTE}'`);
  return Object.fromEntries(rows.map(({ slug, body, visibility }) => [/markword_(\w+)/.exec(body)![1]!, { slug, visibility }]));
}

const remote = (engine: BrainEngine) => ({ engine, sourceId: 'default', remote: true, config: { engine: engine.kind }, dryRun: false,
  logger: { info() {}, warn() {}, error() {} }, auth: { scopes: ['read'], allowedSources: ['default'] } }) as never;

async function remoteReads(engine: BrainEngine, slug: string): Promise<boolean> {
  try { return JSON.stringify(await operationsByName.get_page!.handler(remote(engine), { slug })).includes('Memorystrategy'); } catch { return false; }
}

async function remoteFinds(engine: BrainEngine, query: string): Promise<string[]> {
  const found = await operationsByName.search!.handler(remote(engine), { query, match: 'keyword' }) as { results?: Array<{ slug: string }> } | Array<{ slug: string }>;
  return [...new Set((Array.isArray(found) ? found : found.results ?? []).map(hit => hit.slug))].filter(slug => slug.startsWith('wiki/'));
}
