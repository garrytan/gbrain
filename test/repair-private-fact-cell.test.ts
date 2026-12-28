/**
 * 1. Protects: a repair that makes a fact private changes its row wherever it stands: on `memory/unattributed`, where another
 *    row names its entity, and in a table with a line a person typed. A remote client stops reading it on the page; every
 *    other row and the person's line stay, in the page and in its file.
 *    A row that took the number of an indexed fact since is never changed in its place.
 * 2. Fails when: `gbrain repair visibility --apply` or `gbrain repair open-facts --undo` reads the table without its page's
 *    slug, renders the whole table again, or finds the row by its number alone.
 * 3. Existing coverage: test/facts-fence.test.ts pins the table's format; the repair suites use tables with only rows.
 * 4. Real seams: a managed brain with its files in Git, the repair command, sync of a person's edit, a remote get_page, on
 *    PGLite and Postgres (DATABASE_URL).
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRepairCommand } from '../src/commands/repair.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { setFactRowVisibility } from '../src/core/facts/fence-in-place.ts';
import { publishManagedEntityFacts } from '../src/core/facts/managed-fact-write.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { durableGitRepo, git } from './helpers/git-publication.ts';
import { managedBrain, settleManagedGitEffects, type ManagedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const ALICE = 'people/alice-example', CALL = 'notes/planning-call', HOLDING = 'memory/unattributed';
const LEAVES = 'Alice plans to leave widget-co', LIKES = 'Alice likes tea | coffee', NOTE = 'Dates checked by phone.', BOTH = 'Prefers short meetings';
const row = (over: Partial<ParsedFact> & Pick<ParsedFact, 'rowNum' | 'claim'>): ParsedFact => ({ kind: 'fact', confidence: 0.9, visibility: 'world', notability: 'medium', source: 'manual', active: true, ...over });

describe('one row\'s visibility in the text of its page', () => {
  const table = renderFactsTable([row({ rowNum: 1, claim: LIKES }), row({ rowNum: 12, claim: LEAVES, context: CALL })]);
  const page = `Prose.\n\n## Facts\n\n${table.replace(FACTS_FENCE_END, `\n${NOTE}\n${FACTS_FENCE_END}`)}\n\nMore prose.\n`;
  const as = (claim: string, slug = ALICE, entity_slug: string | null = null) => ({ slug, fact: { fact: claim, source: 'manual', entity_slug } });
  const line = (text: string, claim: string) => text.split('\n').find(l => l.includes(claim))!;

  test('only that cell changes', () => {
    for (const body of [page, page.replaceAll('\n', '\r\n'), page.replace(line(page, LEAVES), line(page, LEAVES).replaceAll(' | ', '|'))]) {
      const next = setFactRowVisibility(body, 12, () => 'private', as(LEAVES))!;
      expect(next.replace(/\| ?private ?\|/, '')).toBe(body.replace(line(body, LEAVES), line(body, LEAVES).replace(/\| ?world ?\|/, '')));
      expect(line(next, LEAVES)).toMatch(/\| ?private ?\|/);
    }
    expect(line(setFactRowVisibility(page, 1, () => 'private', as(LIKES))!, 'likes tea')).toContain('| private |');
    // A column order of the person's own.
    const rows = ['| visibility | # | claim | kind | confidence | notability | valid_from | valid_until | source | context |', '|---|---|---|---|---|---|---|---|---|---|',
      `| world | 3 | ${LEAVES} | fact | 0.9 | medium | | | manual | |`];
    const own = [FACTS_FENCE_BEGIN, ...rows, FACTS_FENCE_END].join('\n');
    expect(setFactRowVisibility(own, 3, () => 'private', as(LEAVES))).toBe(own.replace('| world |', '| private |'));
  });

  test('a row it cannot tell for sure is left alone', () => {
    expect(setFactRowVisibility(page, 7, () => 'private', as(LEAVES))).toBeNull();
    expect(setFactRowVisibility(page, 12, () => null, as(LEAVES))).toBeNull();
    expect(setFactRowVisibility(page.replace('| 1 |', '| 12 |'), 12, () => 'private', as(LEAVES))).toBeNull();
    // Another fact took the number since the fact was read, or the same claim about someone else did.
    expect(setFactRowVisibility(page, 1, () => 'private', as(LEAVES))).toBeNull();
    const held = renderFactsTable([row({ rowNum: 1, claim: LEAVES, entity: 'people/dana-example' }), row({ rowNum: 2, claim: LEAVES, entity: 'people/erin-example' })]);
    expect(setFactRowVisibility(held, 1, () => 'private', as(LEAVES, HOLDING, 'people/erin-example'))).toBeNull();
    expect(setFactRowVisibility(held, 2, () => 'private', as(LEAVES, HOLDING, 'people/erin-example'))).toMatch(/\| 1 \|.*\| world \|.*\n\| 2 \|.*\| private \|/);
    // A struck row stays closed: it is closed further, never opened.
    const struck = renderFactsTable([row({ rowNum: 1, claim: LEAVES, visibility: 'private', active: false })]);
    expect(setFactRowVisibility(struck, 1, () => 'world', as(LEAVES))).toBeNull();
    expect(setFactRowVisibility(struck.replace('| private |', '| world |'), 1, () => 'private', as(LEAVES))).toContain('| private |');
    expect(setFactRowVisibility('No table.', 1, () => 'private', as(LEAVES))).toBeNull();
  });
});

for (const backend of testBackends()) describe(`[${backend}] a repair that makes a fact private`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const brain = (run: (b: ManagedBrain) => Promise<void>) => managedBrain(run, { databaseUrl,
    setup: ({ root }) => { writeFileSync(join(root, '.gitignore'), '\n'); durableGitRepo(root, ['.gitignore']); } });
  const put = async ({ engine, ctx }: ManagedBrain, slug: string, content: string) => {
    await operationsByName.put_page!.handler(ctx, { request_id: randomUUID(), slug, content });
    await settleManagedGitEffects(engine);
  };
  const file = ({ root }: ManagedBrain, slug: string) => readFileSync(join(root, `${slug}.md`), 'utf8');
  const edit = async (b: ManagedBrain, slug: string, change: (text: string) => string) => {
    writeFileSync(join(b.root, `${slug}.md`), change(file(b, slug)));
    git(b.root, 'commit', '-qam', 'an edit by hand');
    await performSync(b.engine, { sourceId: 'default', noPull: true, noEmbed: true });
  };
  const call = (front = '') => `---\ntype: note\ntitle: Planning call\n${front}---\n\nWe planned the spring.\n`;
  const typeNote = (b: ManagedBrain) => edit(b, ALICE, text => text.replace(FACTS_FENCE_END, `\n${NOTE}\n${FACTS_FENCE_END}`));
  const remotePage = async ({ engine }: ManagedBrain, slug: string): Promise<string> => {
    const auth = { token: 't', clientId: 'agent-x', principal: { kind: 'oauth_client', id: 'agent-x' }, scopes: ['read'], sourceId: 'default', allowedSources: ['default'] };
    const result = await dispatchToolCall(engine, 'get_page', { slug }, { remote: true, transport: 'http', sourceId: 'default', auth } as never);
    expect(result.isError).toBeFalsy();
    return result.content.map(part => (part as { text?: string }).text ?? '').join('\n');
  };
  const repair = async ({ engine }: ManagedBrain, ...args: string[]) => {
    const lines: string[] = [], code = process.exitCode;
    const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try { await runRepairCommand(engine, [...args, '--source', 'default', '--json']); } finally { log.mockRestore(); process.exitCode = code ?? 0; }
    await settleManagedGitEffects(engine);
    return JSON.parse(lines.join('\n')).results[0] as { preview_hash: string; details: { ledger: string }; outcome_items?: unknown[] };
  };

  test('reaches a row on memory/unattributed beside one that names its entity', () => brain(async b => {
    const { engine, ctx } = b;
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await put(b, CALL, call());
    const DANA = 'Dana prefers short meetings', BUDGET = 'The budget for widget-co is cut in half';
    await operationsByName.remember!.handler(ctx, { request_id: randomUUID(), fact: DANA, entity: 'people/dana-example', provenance: 'manual', visibility: 'world' });
    await publishManagedEntityFacts(engine, 'default', null, [{ fact: BUDGET, kind: 'fact', notability: 'medium', source: 'mcp:extract_facts', context: CALL, visibility: 'world',
      confidence: 0.9, validFrom: null, validUntil: null, embedding: null, sessionId: null }]);
    await settleManagedGitEffects(engine);
    await edit(b, CALL, () => call('visibility: private\n'));
    const before = file(b, HOLDING);
    expect(before).toContain('| people/dana-example |');
    expect(await remotePage(b, HOLDING)).toContain(BUDGET);

    expect((await repair(b, 'visibility', '--apply')).outcome_items ?? []).toEqual([]);
    expect(await remotePage(b, HOLDING)).not.toContain(BUDGET);
    expect(await remotePage(b, HOLDING)).toContain(DANA);
    const line = before.split('\n').find(l => l.includes(BUDGET))!;
    expect(file(b, HOLDING)).toContain(line.replace('| world |', '| private |'));
  }), 240_000);

  const alice = (visibility: ParsedFact['visibility']) => `---\ntype: person\ntitle: Alice Example\n---\n\nMet at the workshop.\n\n## Facts\n\n`
    + `${renderFactsTable([row({ rowNum: 1, claim: LEAVES, visibility, source: 'mcp:extract_facts', context: CALL }), row({ rowNum: 2, claim: LIKES })])}\n`;
  const closedBeside = async (b: ManagedBrain, typed: boolean) => {
    const [remote, text] = [await remotePage(b, ALICE), file(b, ALICE)];
    expect(remote).not.toContain(LEAVES);
    expect(remote).toContain('likes tea');
    expect(text.includes(NOTE)).toBe(typed);
    expect(text.split('\n').find(l => l.includes(LEAVES))).toContain('| private |');
  };

  for (const typed of [true, false]) {
    test(`repair visibility ${typed ? 'keeps a line typed into the table' : 'closes a row of a plain table'}`, () => brain(async b => {
      await put(b, CALL, call());
      await put(b, ALICE, alice('world'));
      if (typed) await typeNote(b);
      await edit(b, CALL, () => call('visibility: private\n'));
      expect(await remotePage(b, ALICE)).toContain(LEAVES);
      expect((await repair(b, 'visibility', '--apply')).outcome_items ?? []).toEqual([]);
      await closedBeside(b, typed);
    }), 240_000);

    test(`repair open-facts --undo ${typed ? 'keeps a line typed into the table' : 'closes a row of a plain table'}`, () => brain(async b => {
      const until = ['--created-before', '2999-01-01T00:00:00.000Z'];
      await put(b, CALL, call());
      await put(b, ALICE, alice('private'));
      const opened = await repair(b, 'open-facts', ...until, '--apply', '--expect', (await repair(b, 'open-facts', ...until)).preview_hash);
      if (typed) await typeNote(b);
      expect(await remotePage(b, ALICE)).toContain(LEAVES);
      const undo = ['open-facts', '--undo', opened.details.ledger];
      await repair(b, ...undo, '--apply', '--expect', (await repair(b, ...undo)).preview_hash);
      await closedBeside(b, typed);
    }), 240_000);
  }

  test('leaves a row that took the fact\'s number after the index was read', async () => {
    const pg = databaseUrl ? await isolatedPersistencePostgres(databaseUrl) : null;
    const engine: BrainEngine = pg?.engine ?? new PGLiteEngine();
    if (!pg) { await engine.connect({}); await engine.initSchema(); }
    const home = mkdtempSync(join(tmpdir(), 'gbrain-swapped-rows-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const write = (slug: string, content: string) => importFromContent(engine, slug, content, { sourceId: 'default', noEmbed: true });
        const holder = (slug: string, rows: ParsedFact[]) => `---\ntype: note\ntitle: ${slug}\n---\n\n## Facts\n\n${renderFactsTable(rows)}\n`;
        const index = async (slug: string, rows: ParsedFact[]) => {
          for (const r of rows) {
            await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw(
              `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, source_markdown_slug, row_num, context) VALUES ('default', $1, $2, 'fact', $3, $7, $4, $5, $6)`, // gbrain-allow-direct-insert: the index as it was before the rows were swapped
              [r.entity ?? null, r.claim, r.visibility, slug, r.rowNum, r.context ?? null, r.source ?? null]), TEST_WRITE_ATTRIBUTION));
          }
        };
        const swapped = (rows: ParsedFact[]) => [{ ...rows[1]!, rowNum: 1 }, { ...rows[0]!, rowNum: 2 }];
        const body = async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth;
        const cli = async (...args: string[]) => {
          const lines: string[] = [], code = process.exitCode;
          const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
          try { await runRepairCommand(engine, [...args, '--source', 'default', '--json']); } finally { log.mockRestore(); process.exitCode = code ?? 0; }
          return JSON.parse(lines.join('\n')).results[0] as { preview_hash: string };
        };

        await write(CALL, call('visibility: private\n'));
        const people = [row({ rowNum: 1, claim: LEAVES, source: 'mcp:extract_facts', context: CALL }), row({ rowNum: 2, claim: LIKES })];
        await write(ALICE, holder(ALICE, swapped(people)));
        await index(ALICE, people);
        const alicePage = await body(ALICE);
        expect(await cli('visibility', '--apply')).toMatchObject({ outcome_items: [{ outcome: 'fact_left_readable' }] });
        expect(await body(ALICE)).toBe(alicePage);

        const same = ['people/dana-example', 'people/erin-example'].map((entity, i) => row({ rowNum: i + 1, claim: BOTH, entity, visibility: 'private' }));
        await write(HOLDING, holder(HOLDING, swapped(same)));
        await index(HOLDING, same);
        const [dana] = await engine.executeRaw<{ id: number }>(`SELECT id FROM facts WHERE entity_slug = 'people/dana-example'`);
        writeFileSync(join(home, 'ids'), `${dana!.id}\n`);
        const open = ['open-facts', '--created-before', '2999-01-01T00:00:00.000Z', '--ids-file', join(home, 'ids')];
        const heldPage = await body(HOLDING);
        const preview = await cli(...open);
        await cli(...open, '--apply', '--expect', preview.preview_hash);
        expect(await body(HOLDING)).toBe(heldPage);
        expect(await engine.executeRaw(`SELECT DISTINCT visibility FROM facts WHERE fact = $1`, [BOTH])).toEqual([{ visibility: 'private' }]);
      });
    } finally {
      await engine.disconnect();
      await pg?.close();
      rmSync(home, { recursive: true, force: true });
    }
  }, 240_000);
});
