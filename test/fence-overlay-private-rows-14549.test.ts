/**
 * #14549 (reported by @AnobleSCM): reading a page for a caller who may only read world facts compares each row of its
 * facts table with the page's private facts. It read every fact of the page again for each row, so a page with 2,425
 * facts took about 2 s and one with 11,000 about a minute. It reads the private facts once now.
 *
 * Pinned on both engines: each row is hidden or shown exactly as the per-row rule (heldRowSql) decides, for every kind of
 * caller, the work grows with the number of facts and not with its square, and get_page and entity keep the text back.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { heldRowSql } from '../src/core/eligibility/fence-overlay.ts';
import { readFenceOverlayRows } from '../src/core/engine-sql/cli-reads-ops.ts';
import { withEngineScope } from '../src/core/engine-scope.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { explainPrepared, planNodes } from './helpers/explain-prepared.ts';
import { testBackends } from './helpers/test-backends.ts';

const SRC = 'overlay14549';
const OTHER = 'overlay14549-other';
const PAGE = 'companies/widget-co';
const MEMBER_PAGE = 'memory/members/alice-example';
const BIG = 'companies/acme-example';
const ROWS = 160;
const BIG_ROWS = 600;

const claim = (n: number) => `Widget Co made-up milestone ${n}`;
const fence = (rows: string[]) => `# Widget Co\n\n## Facts\n\n<!--- gbrain:facts:begin -->\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n${rows.join('\n')}\n<!--- gbrain:facts:end -->\n`;

for (const backend of testBackends()) describe(`the facts table of a page is read once for a world-only reader #14549 (${backend})`, () => {
  let engine: BrainEngine;

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    noteSchemaVersion(engine, LATEST_VERSION);
    for (const s of [SRC, OTHER]) await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT DO NOTHING`, [s]);
    const body = fence(Array.from({ length: ROWS }, (_, i) => `| ${i + 1} | ${claim(i + 1)} | fact | 1.0 | world | medium | 2026-01-01 |  | notes |  |`));
    for (const [slug, text, frontmatter] of [[PAGE, body, '{}'], [BIG, 'body', '{}'], [MEMBER_PAGE, 'body', '{"readable_by":["member:alice-example"]}']]) {
      await engine.executeRaw(`INSERT INTO pages (source_id, slug, type, title, compiled_truth, frontmatter) VALUES ($1, $2, 'company', 'Widget Co', $3, $4::text::jsonb)`, [SRC, slug, text, frontmatter]);
    }
    const add = (sourceId: string, slug: string, select: string, count: number) => engine.executeRaw(`INSERT INTO facts (source_id, entity_slug, source_markdown_slug, row_num, visibility, fact, kind, source, valid_from, expired_at)
      SELECT $1, $2, $2, row_num, vis, fact, 'fact', 'notes', now(), expired FROM (${select}) q`, [sourceId, slug, count]);
    // Every fifth row is private in the store though the text says world; every seventh is ended.
    await add(SRC, PAGE, `SELECT n AS row_num, CASE WHEN n % 5 = 0 THEN 'private' ELSE 'world' END AS vis, 'Widget Co made-up milestone ' || n AS fact, CASE WHEN n % 7 = 0 THEN now() END AS expired FROM generate_series(1, $3::int) n`, ROWS);
    // Private facts without a row number, and at a row the text does not have, that state a claim of the page: with a live world twin, and without.
    await add(SRC, PAGE, `SELECT CASE WHEN n % 2 = 0 THEN n + 1000 END AS row_num, 'private' AS vis, 'Widget Co made-up milestone ' || n AS fact, NULL::timestamptz AS expired FROM generate_series(1, $3::int) n WHERE n % 9 = 0`, ROWS);
    // The same claims and row numbers as private facts of another page and another source hide nothing here.
    for (const [s, slug] of [[SRC, MEMBER_PAGE], [OTHER, PAGE]] as const) await add(s, slug, `SELECT n AS row_num, 'private' AS vis, 'Widget Co made-up milestone ' || n AS fact, NULL::timestamptz AS expired FROM generate_series(1, $3::int) n`, ROWS);
    await add(SRC, BIG, `SELECT n AS row_num, CASE WHEN n % 2 = 0 THEN 'private' ELSE 'world' END AS vis, 'Widget Co made-up milestone ' || n AS fact, NULL::timestamptz AS expired FROM generate_series(1, $3::int) n`, BIG_ROWS);
    for (const t of ['pages', 'facts']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 240_000);

  afterAll(async () => {
    if (backend !== 'postgres') return void await engine?.disconnect();
    const { teardownDB } = await import('./e2e/helpers.ts');
    try {
      for (const t of ['facts', 'pages']) await engine.executeRaw(`DELETE FROM ${t} WHERE source_id = ANY($1::text[])`, [[SRC, OTHER]]);
      await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', [[SRC, OTHER]]);
    } finally {
      await teardownDB();
    }
  });

  const incoming = [
    ...Array.from({ length: ROWS }, (_, i) => ({ row_num: i + 1, claim: claim(i + 1), visibility: 'world', fp: null })),
    { row_num: 9001, claim: claim(18), visibility: 'world', fp: null },
    { row_num: 10, claim: 'A claim no stored fact states', visibility: 'world', fp: null },
    { row_num: 9002, claim: 'Another claim no stored fact states', visibility: 'world', fp: null },
  ];

  test('every row is hidden or shown as the per-row rule decides, for every kind of caller', async () => {
    const member = { identity: ['member:alice-example'], restricted: true };
    const callers: Array<[string, Partial<CallerAccess>]> = [
      ['remote, no private access', { identity: [], restricted: true }],
      ['remote member', member],
      ['remote with private access', { ...member, privateFactSources: [SRC], privateReadableSources: [SRC], hidePrivate: false }],
      ['remote with private access to another source', { ...member, privateFactSources: [OTHER], privateReadableSources: [OTHER], hidePrivate: false }],
    ];
    const hiddenBy = new Map<string, number>();
    for (const [caller, access] of callers) for (const [sourceId, slug] of [[SRC, PAGE], [SRC, MEMBER_PAGE], [OTHER, PAGE], [SRC, 'notes/missing']] as const) {
      await withEngineScope(engine, () => withCallerAccess(access, async () => {
        const got = (await engine.readFenceOverlayRows({ sourceId, slug }, incoming, { hideHeld: true })).map(r => r.narrower);
        const perRow = `SELECT ${heldRowSql('$1::text', '$2::text', 'i.row_num', 'i.claim')} AS held
          FROM ROWS FROM (jsonb_to_recordset($3::text::jsonb) AS (row_num integer, claim text)) WITH ORDINALITY AS i(row_num, claim, ord) ORDER BY i.ord`;
        const rule = (await engine.transaction(async tx => {
          await tx.executeRaw(`SELECT set_config('jit', 'off', true)`);
          return tx.executeRaw<{ held: boolean }>(perRow, [sourceId, slug, JSON.stringify(incoming)]);
        })).map(r => r.held === true);
        expect(got, `${caller}, ${sourceId}/${slug}`).toEqual(rule);
        hiddenBy.set(`${caller}, ${sourceId}/${slug}`, got.filter(Boolean).length);
      }));
    }
    const plain = hiddenBy.get(`remote, no private access, ${SRC}/${PAGE}`)!;
    expect(plain).toBeGreaterThan(20);
    expect(plain).toBeLessThan(ROWS / 2);
    expect(hiddenBy.get(`remote with private access, ${SRC}/${PAGE}`)).toBe(0);
    expect(hiddenBy.get(`remote, no private access, ${SRC}/notes/missing`)).toBe(0);
    expect((await engine.readFenceOverlayRows({ sourceId: SRC, slug: PAGE }, incoming, { hideHeld: false })).some(r => r.narrower)).toBe(false);
  }, 240_000);

  test('the page\'s facts are read a fixed number of times, however many rows it has', async () => {
    const rows = Array.from({ length: BIG_ROWS }, (_, i) => ({ row_num: i + 1, claim: claim(i + 1), visibility: 'world', fp: null }));
    for (const mode of ['force_custom_plan', 'force_generic_plan'] as const) {
      let sent: { text: string; params: unknown[] } | undefined;
      await readFenceOverlayRows((async (text: string, params: unknown[]) => { sent ??= { text, params }; return []; }) as never, { sourceId: SRC, slug: BIG }, rows, { hideHeld: true });
      const plan = await explainPrepared(engine, sent!.text, sent!.params, mode);
      const visited = planNodes(plan).reduce((sum, n) => sum + ((n['Actual Rows'] ?? 0) + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Join Filter'] ?? 0)) * (n['Actual Loops'] ?? 0), 0);
      expect(visited, mode).toBeGreaterThan(BIG_ROWS);
      expect(visited, mode).toBeLessThan(BIG_ROWS * 40);
    }
  }, 120_000);

  test('get_page and entity keep a private fact back from a remote reader and show it to the owner', async () => {
    for (const op of ['get_page', 'entity']) {
      const read = async (remote: boolean) => {
        const out = await dispatchToolCall(engine, op, op === 'entity' ? { name: PAGE } : { slug: PAGE }, remote
          ? { remote: true, transport: 'http', sourceId: SRC, takesHoldersAllowList: ['world'], auth: { token: 't', clientId: 'c14549', clientName: 'c14549', scopes: ['read'], sourceId: SRC, allowedSources: [SRC] } }
          : { remote: false, sourceId: SRC });
        const text = JSON.stringify(out);
        expect(out.isError, text.slice(0, 400)).toBeFalsy();
        return text;
      };
      const [remote, local] = [await read(true), await read(false)];
      expect(/milestone 5\b/.test(remote), op).toBe(false);
      if (op === 'get_page') {
        expect(/milestone 1\b/.test(remote)).toBe(true);
        expect(/milestone 5\b/.test(local)).toBe(true);
      }
    }
  }, 120_000);
});
