/**
 * GBrain's one private mark: the agent is told how to use it, and told when something it read carries it.
 *
 * 1. Protects: a read that hands the owner's agent a private page or fact names it in one notice, on every read tool and
 *    on the CLI; a result without one says nothing; a caller who doesn't get the page never sees its name; the same text
 *    reaches the instruction block, the MCP instructions and the tools that save.
 * 2. Fails when: a read tool returns a private page without saying so; the notice names an open page, or anything the
 *    result doesn't hold; another member's read mentions it; the prompt drops out of one of its places.
 * 3. Real seams: member-bound legacy tokens verified by the OAuth provider and dispatched through MCP dispatch.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { parseFlags, recallVerbForCaller, renderRecallVerbResult } from '../src/commands/recall.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { operations } from '../src/core/operations.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PRIVATE_MARK_CLAUSE, PRIVATE_MARK_PROMPT } from '../src/core/private-mark.ts';
import { privateItemsNotices } from '../src/core/private-mark-notice.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { renderBrainFirstBlock } from '../src/core/setup/brain-first.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { buildMcpInstructions } from '../src/mcp/instructions.ts';
import { filterOpsForSurface } from '../src/mcp/surface.ts';
import { buildToolDefs } from '../src/mcp/tool-defs.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const page = (title: string, fm: string[], body: string) => ['---', 'type: note', `title: ${title}`, ...fm, '---', `# ${title}`, '', body].join('\n');
const LOCAL = { remote: false, sourceId: 'default' } as const;
const OPEN = 'notes/harbor-plan', PRIVATE = 'notes/harbor-health';

for (const kind of testBackends()) {
  describe(`a private page says so when it is read (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const tokens: Record<string, string> = {};

    async function call(who: string, op: string, params: Record<string, unknown>) {
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      const auth = await provider.verifyAccessToken(tokens[who]!) as unknown as AuthInfo;
      const out = await dispatchToolCall(engine, op, params, { remote: true, transport: 'http', auth, sourceId: 'default', takesHoldersAllowList: ['world'] });
      return { text: out.content.map(c => c.text).join('\n'), body: out.content[0]!.text, notice: out.content.slice(1).map(c => c.text).find(t => t.startsWith('[gbrain notice private_items')) };
    }

    beforeAll(async () => {
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      for (const id of ['owner-example', 'ben-example']) await addMember(engine, id);
      await setOwner(engine, 'owner-example');
      await importFromContent(engine, OPEN, page('Harbor plan', [], 'Harbor launch plan for March.'), { sourceId: 'default', noEmbed: true });
      await importFromContent(engine, PRIVATE, page('Harbor health', ['visibility: private'], 'Harbor launch and the surgery in March.'), { sourceId: 'default', noEmbed: true });
      for (const who of ['owner-example', 'ben-example']) {
        const minted = await mintLegacyToken(engine, { name: who, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
        tokens[who] = minted.token;
        await bindCredential(engine, { kind: 'token', id: minted.id }, { member: who });
      }
      for (const visibility of ['world', 'private']) {
        await call('owner-example', 'remember', { fact: `Harbor ${visibility} fact`, entity: OPEN, visibility, provenance: 'test', content_origin: 'user_said' });
      }
    }, 240_000);
    afterAll(async () => { await close?.(); }, 60_000);

    const READS: Array<[string, Record<string, unknown>]> = [
      ['search', { query: 'harbor launch', match: 'keyword' }], ['query', { query: 'harbor launch', expand: false }], ['get_page', { slug: PRIVATE }], ['fetch', { id: PRIVATE }],
      ['list_pages', { limit: 50 }], ['find_pages', { pattern: 'notes/' }], ['get_chunks', { slug: PRIVATE }],
    ];

    test.each(READS)('%s names the private page to the owner, and only that page', async (op, params) => {
      const { notice } = await call('owner-example', op, params);
      expect(notice).toContain(PRIVATE);
      expect(notice).not.toContain(OPEN);
      expect(notice).toContain('mark that private too');
    });

    test.each(READS)('%s never names it to somebody the owner added', async (op, params) => {
      const { text, notice } = await call('ben-example', op, params);
      expect(notice).toBeUndefined();
      expect(text.replaceAll(JSON.stringify(params), '')).not.toContain('surgery');
    });

    test('a private fact in recall is named by its id, and an open page alone says nothing', async () => {
      const recalled = await call('owner-example', 'recall', { entity: OPEN });
      const fact = (JSON.parse(recalled.body) as { facts: Array<{ id: number; visibility: string }> }).facts.find(f => f.visibility === 'private')!;
      expect(recalled.notice).toContain(`fact ${fact.id}`);
      expect((await call('ben-example', 'recall', { entity: OPEN })).notice).toBeUndefined();
      expect((await call('owner-example', 'get_page', { slug: OPEN })).notice).toBeUndefined();
    });

    test('it rides every read, not only the first', async () => {
      for (let i = 0; i < 2; i++) expect((await call('owner-example', 'get_page', { slug: PRIVATE })).notice).toContain(PRIVATE);
    });

    test('a page that names other pages or facts in its frontmatter never makes the notice tell a reader about them', async () => {
      const [{ id }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [PRIVATE]) as [{ id: number }];
      const [{ id: fact }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE visibility = 'private' LIMIT 1`) as [{ id: number }];
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('other', 'other', '{}'::jsonb) ON CONFLICT DO NOTHING`);
      await importFromContent(engine, 'notes/other-health', page('Other health', ['visibility: private'], 'Quay surgery.'), { sourceId: 'other', noEmbed: true });
      const [{ id: other }] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'notes/other-health'`) as [{ id: number }];
      const probe = { probe: { page_id: Number(id) }, also: [{ page_id: Number(other) }, { slug: PRIVATE }], facts: [{ id: Number(fact) }] };
      await importFromContent(engine, 'notes/probe', page('Probe', Object.entries(probe).map(([k, v]) => `${k}: ${JSON.stringify(v)}`), 'Nothing here.'), { sourceId: 'default', noEmbed: true });
      for (const who of ['ben-example', 'owner-example']) {
        const read = await call(who, 'get_page', { slug: 'notes/probe' });
        expect(read.body).toContain('page_id');
        expect({ who, notice: read.notice }).toEqual({ who, notice: undefined });
      }
      const rows = [{ page_id: Number(id) }, { slug: 'notes/other-health', source_id: 'other' }];
      const op = operations.find(o => o.name === 'search')!;
      expect(await privateItemsNotices(engine, op, rows, { remote: true, sourceId: 'default' })).toEqual([]);
      const [owned] = await withCallerAccess({ identity: ['member:owner-example'], owner: true, hidePrivate: false }, () => privateItemsNotices(engine, op, rows, { remote: true, sourceId: 'default' }));
      expect(owned?.why).toContain(PRIVATE);
      expect(owned?.why).not.toContain('other-health');
    });

    test('gbrain recall prints it: under notices with --json, on stderr without', async () => {
      const result = (await recallVerbForCaller(engine, ['--query', 'harbor launch', '--json'], { cwd: '/', env: 'default' }))!;
      expect(result.private_items?.[0]?.why).toContain(PRIVATE);
      const out: string[] = [], err: string[] = [];
      const io = [spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(s); return true; }) as never), spyOn(process.stderr, 'write').mockImplementation(((s: string) => { err.push(s); return true; }) as never)];
      try {
        await renderRecallVerbResult(parseFlags(['--query', 'harbor launch', '--json']), result);
        await renderRecallVerbResult(parseFlags(['--query', 'harbor launch']), result);
      } finally { for (const s of io) s.mockRestore(); }
      const doc = JSON.parse(out[0]!);
      expect(doc.private_items).toBeUndefined();
      expect(doc.notices.map((n: { code: string }) => n.code)).toEqual(['private_items']);
      expect(err.join('')).toContain(PRIVATE);
    });

    test('the local command line gets it too', async () => {
      const op = operations.find(o => o.name === 'search')!;
      const [notice] = await privateItemsNotices(engine, op, [{ slug: PRIVATE, source_id: 'default' }, { slug: OPEN, source_id: 'default' }], LOCAL);
      expect(notice?.why).toContain(PRIVATE);
      expect(notice?.why).not.toContain(OPEN);
    });

    test('a check that fails says so instead of keeping quiet', async () => {
      const broken = { executeRaw: async () => { throw new Error('connection lost'); } } as unknown as BrainEngine;
      const [notice] = await privateItemsNotices(broken, operations.find(o => o.name === 'search')!, [{ slug: PRIVATE, source_id: 'default' }], LOCAL);
      expect(notice?.why).toContain('could not check whether something in this result is private');
    });
  });
}

describe('the agent gets one text about the mark, wherever it looks', () => {
  test('the instruction block a harness install writes', () => {
    for (const access of [{ kind: 'mcp', server: 'gbrain', surface: 'verbs' }, { kind: 'mcp', server: 'gbrain' }, { kind: 'cli', launcher: 'gbrain' }] as const) {
      expect(renderBrainFirstBlock('claude-code', access)).toContain(PRIVATE_MARK_PROMPT);
    }
  });

  test('the MCP instructions, for a connection that can save', () => {
    expect(buildMcpInstructions()).toContain(PRIVATE_MARK_CLAUSE);
    expect(buildMcpInstructions({ tools: { callable: t => t === 'search' } })).not.toContain(PRIVATE_MARK_CLAUSE);
  });

  test('remember lists the setting on the starter surface', () => {
    const remember = buildToolDefs(filterOpsForSurface(operations, 'starter')).find(d => d.name === 'remember');
    expect(JSON.stringify(remember?.inputSchema.properties.visibility)).toContain('private: owner only');
  });
});
