/**
 * C1 carry parity: the get_links / get_backlinks operations through the CLI and MCP, on every arm (PGLite always;
 * Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: get_links and get_backlinks answer the same rows on every arm, with their default flags, `status`,
 *    `as_of`, `link_type`, `limit` and `cursor` paging and the local `all` listing. Each read is a keyset page
 *    (LinkReadPage, link-validity.ts) in link id order, with the stored context cut at LINK_READ_CONTEXT_MAX_CHARS, and
 *    a second counting page reports how many relationships the temporal policy hid (none here). Each backlink row
 *    carries its referring page's trimmed frontmatter `status` as `page_status`. An MCP caller reads only
 *    world contexts (eligibility/fence-overlay.ts worldLinkContexts): a body-excerpt link keeps its context only while
 *    its origin page shows that text, and a link from any other source keeps it. A counting page answers one row that
 *    carries only `link_total`, with no relationship columns, as engine-sql/links.ts `finishTemporal` returns it.
 *  - Named limits: get_backlinks `type` lists the brain's sources through `executeRaw` (ops/backlinks-paged.ts
 *    backlinkTypeFilter) and `group: page` reads through `executeRaw` too, which the store does not serve. The Rust arm
 *    ends each on the typed raw_sql refusal with its exact code, capability and detail (nothing read). A dated add_link
 *    (valid_from / valid_until) writes its transitions through `executeRaw` too (link-temporal-apply.ts), so the
 *    fixture holds no former relationship: the Rust store cannot record one through a served member yet.
 *  - Regression: the Rust store member refused every keyset page ("getLinks (option page)"), so each get_links and
 *    get_backlinks call on a Rust brain refused, default flags included. With the page served, MCP reads on Rust lost
 *    every context: the world-context check reads two members the shell refused (readLinkContextMatches,
 *    readLinkContextOriginPages), and its fail-closed catch blanks every context when a read throws. Each get_backlinks
 *    row's page_status (the referring page's frontmatter `status`, backlinks-paged.ts withLinkPageStatus) read through
 *    `executeRaw` under a catch, so a Rust brain dropped every page_status without a word.
 *  - Why existing coverage misses it: test/link-hidden-count-7075.test.ts and test/link-temporal-reads.test.ts run on
 *    PGLite only, and test/link-context-world-rows-2957.test.ts reads the context members on the SQL engines only.
 *  - Seam: none. Real engines, the operations through the CLI context (src/cli/main.ts makeContext) and the MCP
 *    dispatcher (src/mcp/dispatch.ts). Row timestamps (`*_at`) differ by engine and are left out of the comparison.
 *
 * Strict: a typed `engine_capability_missing` from a link member in the served cases is a failure, and the completion
 * check below proves every selected arm reached each member these cases need.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { operations } from '../../src/core/operations.ts';
import { makeContext } from '../../src/cli/main.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { LINK_READ_CONTEXT_MAX_CHARS } from '../../src/core/engine-constants.ts';
import { namedRefusalOf } from '../../src/core/rust-engine/errors.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { rustArmRequested } from './rust-arm.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['getLinks', 'getBacklinks', 'readLinkContextMatches', 'readLinkContextOriginPages'];

/** The engine, with each member call recorded as reached on success and a typed refusal turned into a failure. */
function strict(engine: BrainEngine, backend: string): BrainEngine {
  return new Proxy(engine, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        const result = (value as (...a: unknown[]) => unknown).apply(engine, args);
        if (!(result instanceof Promise)) return result;
        return result.then(done => { reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => {
          if (MEMBERS.includes(prop) && (error as { code?: unknown } | null)?.code === 'engine_capability_missing') {
            throw new Error(`${prop}: typed refusal is a parity failure: ${(error as Error).message}`);
          }
          throw error;
        });
      };
    },
  });
}

afterAll(() => {
  for (const backend of selected()) for (const member of MEMBERS) {
    expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
  }
});

const LONG = 'amberline '.repeat(210).trim();
const CUT = `${LONG.slice(0, LINK_READ_CONTEXT_MAX_CHARS - 1)}…`;

async function fixture(engine: BrainEngine): Promise<void> {
  const put = (slug: string, type: string, body: string, frontmatter?: Record<string, unknown>) =>
    engine.putPage(slug, { type: type as never, title: slug, compiled_truth: body, timeline: '', ...(frontmatter ? { frontmatter } : {}) });
  await put('people/alice-example', 'person', 'Alice works with Bob at widget-co.');
  await put('people/bob-example', 'person', 'Bob.');
  await put('companies/widget-co', 'company', 'Widget co.');
  await put('notes/amberline', 'note', 'Amberline notes cite Bob.', { status: '  draft  ' });
  await engine.addLink('people/alice-example', 'people/bob-example', LONG, 'knows', 'manual');
  await engine.addLink('people/alice-example', 'companies/widget-co', 'Alice works with Bob', 'works_at', 'markdown');
  await engine.addLink('people/alice-example', 'notes/amberline', 'text no body shows', 'mentions', 'markdown');
  await engine.addLink('notes/amberline', 'people/bob-example', 'Amberline notes cite Bob.', 'mentions', 'markdown');
  await engine.addLink('companies/widget-co', 'people/bob-example', 'an investment', 'invested_in', 'manual');
}

/** A row without its engine-dependent timestamps. */
function rowOf(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(row).filter(([k]) => !k.endsWith('_at')));
}

async function viaCli(engine: BrainEngine, name: string, params: Record<string, unknown>): Promise<unknown> {
  const op = operations.find(o => o.name === name)!;
  const ctx = await makeContext(engine, params, op);
  const rows = await op.handler(ctx, params) as Array<Record<string, unknown>>;
  return rows.map(rowOf);
}

/** One MCP call: its rows (timestamps left out), the next cursor and the temporal hidden count. */
async function viaMcp(engine: BrainEngine, backend: string, name: string, params: Record<string, unknown>) {
  const got = await dispatchToolCall(engine, name, params, { remote: true, transport: 'stdio', sourceId: 'default', config: { engine: backend } } as never);
  if (got.isError) throw new Error(`${name}: ${got.content[0].text}`);
  const meta = (got as { _meta?: Record<string, unknown> })._meta ?? {};
  const body = JSON.parse(got.content[0].text) as Array<Record<string, unknown>> | { rows?: unknown };
  const rows = (Array.isArray(body) ? body : []).map(rowOf);
  const last = rows.at(-1);
  return {
    rows: rows.map(r => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'truncated' && k !== 'next_cursor'))),
    nextCursor: (last?.next_cursor as string | undefined) ?? (meta['gbrain.next_cursor'] as string | undefined),
    hidden: (meta['gbrain.temporal'] as { hidden?: number } | undefined)?.hidden,
  };
}

/** Every MCP page of a listing, one row a page, following each cursor to the end. */
async function mcpPages(engine: BrainEngine, backend: string, name: string, slug: string) {
  const pages: unknown[] = [];
  let cursor: string | undefined;
  do {
    const page = await viaMcp(engine, backend, name, { slug, limit: 1, ...(cursor ? { cursor } : {}) });
    pages.push(page.rows.map(r => `${r.from_slug}->${r.to_slug}:${r.link_type}`));
    cursor = page.nextCursor;
  } while (cursor && pages.length < 10);
  return pages;
}

const short = (rows: unknown) => (rows as Array<Record<string, unknown>>).map(r => `${r.from_slug}->${r.to_slug}:${r.link_type}`);
const contexts = (rows: unknown) => Object.fromEntries((rows as Array<Record<string, unknown>>).map(r => [`${r.from_slug}->${r.to_slug}`, r.context]));

describe('C1 carry: get_links and get_backlinks through the CLI and MCP', () => {
  parityTest('get_links and get_backlinks answer the same rows, pages, contexts and hidden counts on every arm', {
    methods: ['putPage', 'addLink', 'getLinks', 'getBacklinks', 'readLinkContextMatches', 'readLinkContextOriginPages'],
  }, async (raw, backend) => {
    await fixture(raw);
    const e = strict(raw, backend);
    const alice = 'people/alice-example';
    const bob = 'people/bob-example';
    const answers = {
      cliLinks: await viaCli(e, 'get_links', { slug: alice }),
      cliLinksAll: await viaCli(e, 'get_links', { slug: alice, all: true }),
      cliLinksStatusAll: await viaCli(e, 'get_links', { slug: alice, status: 'all' }),
      cliLinksAsOf: await viaCli(e, 'get_links', { slug: alice, as_of: '2019-06-01' }),
      cliLinksType: await viaCli(e, 'get_links', { slug: alice, link_type: 'works_at' }),
      cliBacklinks: await viaCli(e, 'get_backlinks', { slug: bob }),
      mcpLinks: await viaMcp(e, backend, 'get_links', { slug: alice }),
      mcpLinksStatusAll: await viaMcp(e, backend, 'get_links', { slug: alice, status: 'all' }),
      mcpLinksAsOf: await viaMcp(e, backend, 'get_links', { slug: alice, as_of: '2019-06-01' }),
      mcpBacklinks: await viaMcp(e, backend, 'get_backlinks', { slug: bob }),
      mcpLinkPages: await mcpPages(e, backend, 'get_links', alice),
      mcpBacklinkPages: await mcpPages(e, backend, 'get_backlinks', bob),
    };
    // Not vacuous: the pinned rows, cut, world contexts and hidden count every arm must answer.
    expect(short(answers.cliLinks)).toEqual([
      'people/alice-example->people/bob-example:knows',
      'people/alice-example->companies/widget-co:works_at',
      'people/alice-example->notes/amberline:mentions',
    ]);
    expect(short(answers.cliLinksStatusAll)).toEqual(short(answers.cliLinks));
    expect(short(answers.cliLinksAsOf)).toEqual(short(answers.cliLinks));
    expect(short(answers.cliLinksType)).toEqual(['people/alice-example->companies/widget-co:works_at']);
    expect(short(answers.cliBacklinks)).toEqual([
      'people/alice-example->people/bob-example:knows',
      'notes/amberline->people/bob-example:mentions',
      'companies/widget-co->people/bob-example:invested_in',
    ]);
    // Each backlink row carries its referring page's frontmatter status (trimmed) as page_status; only the note has one.
    const statuses = (rows: unknown) => Object.fromEntries((rows as Array<Record<string, unknown>>).map(r => [`${r.from_slug}->${r.to_slug}`, r.page_status ?? null]));
    const noteOnly = {
      'people/alice-example->people/bob-example': null,
      'notes/amberline->people/bob-example': 'draft',
      'companies/widget-co->people/bob-example': null,
    };
    expect(statuses(answers.cliBacklinks)).toEqual(noteOnly);
    expect(statuses(answers.mcpBacklinks.rows)).toEqual(noteOnly);
    expect(contexts(answers.cliLinks)).toEqual({
      'people/alice-example->people/bob-example': CUT,
      'people/alice-example->companies/widget-co': 'Alice works with Bob',
      'people/alice-example->notes/amberline': 'text no body shows',
    });
    // MCP: the body-excerpt context no origin body shows is blanked; every other context is kept.
    expect(contexts(answers.mcpLinks.rows)).toEqual({ ...contexts(answers.cliLinks), 'people/alice-example->notes/amberline': '' });
    expect(contexts(answers.mcpBacklinks.rows)).toEqual(contexts(answers.cliBacklinks));
    expect({ live: answers.mcpLinks.hidden, all: answers.mcpLinksStatusAll.hidden }).toEqual({ live: 0, all: 0 });
    expect(answers.mcpLinkPages).toEqual(short(answers.cliLinks).map(r => [r]));
    expect(answers.mcpBacklinkPages).toEqual(short(answers.cliBacklinks).map(r => [r]));
    return answers;
  });

  parityTest('a counting keyset page answers one row carrying only link_total, on every arm', {
    methods: ['putPage', 'addLink', 'getLinks', 'getBacklinks'],
  }, async (raw, backend) => {
    await fixture(raw);
    const e = strict(raw, backend);
    const temporal = { status: 'all' as const };
    const answers = {
      links: await e.getLinks('people/alice-example', { temporal, page: { count: true } }),
      backlinks: await e.getBacklinks('people/bob-example', { temporal, page: { count: true, linkType: 'mentions' } }),
      hidden: await e.getLinks('people/alice-example', {
        temporal, page: { count: true, relationship: { policy: { status: 'live' }, keep: 'hidden' } },
      }),
    };
    expect(answers.links.map(r => ({ ...r, link_total: Number((r as { link_total?: unknown }).link_total) }))).toEqual([{ link_total: 3 }] as never);
    expect(answers.backlinks.map(r => ({ ...r, link_total: Number((r as { link_total?: unknown }).link_total) }))).toEqual([{ link_total: 1 }] as never);
    expect(answers.hidden.map(r => ({ ...r, link_total: Number((r as { link_total?: unknown }).link_total) }))).toEqual([{ link_total: 0 }] as never);
    return answers;
  });
});

/** The parts of a refusal that pin it: its code, its capability, its detail line and its named refusal (none). */
function refusalShape(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { thrown: error };
  const e = error as Error & { code?: unknown; reason?: unknown; detail?: unknown };
  return { code: e.code, reason: e.reason, detail: e.detail, named: namedRefusalOf(error) ?? null };
}

describe('C1 carry: get_backlinks options the store does not serve', () => {
  parityTest('get_backlinks type and group: page answer on the SQL arms and end on the raw_sql refusal on Rust', {
    methods: ['putPage', 'addLink', 'getBacklinks'],
  }, async (engine, backend) => {
    await fixture(engine);
    const read = async () => ({
      type: short(await viaCli(engine, 'get_backlinks', { slug: 'people/bob-example', type: 'note' })),
      group: ((await operations.find(o => o.name === 'get_backlinks')!.handler(
        await makeContext(engine, { slug: 'people/bob-example', group: 'page' }), { slug: 'people/bob-example', group: 'page' },
      )) as { rows: Array<{ slug: string }> }).rows.map(r => r.slug),
    });
    if (backend === 'rust') {
      await engine.getBacklinks('people/bob-example');
      for (const params of [{ type: 'note' }, { group: 'page' }]) {
        const outcome = await viaCli(engine, 'get_backlinks', { slug: 'people/bob-example', ...params })
          .then(found => ({ served: found }), (error: unknown) => ({ error }));
        expect('error' in outcome ? refusalShape(outcome.error) : outcome).toEqual({
          code: 'engine_capability_missing',
          reason: 'raw_sql',
          detail: 'member=executeRaw capability=raw_sql outcome=none written=nothing',
          named: null,
        });
      }
      return read();
    }
    const found = await read();
    expect(found).toEqual({ type: ['notes/amberline->people/bob-example:mentions'], group: ['notes/amberline', 'companies/widget-co', 'people/alice-example'] });
    return found;
  });
});

/** Lineage must stop in linkScope, before the best-effort page_status catch can run. */
parityTest('lineage get_backlinks refuses before the page_status read on Rust', {
  methods: ['putPage', 'addLink', 'getBacklinks'],
}, async (engine, backend) => {
  await fixture(engine);
  let statusReads = 0;
  const recorded = new Proxy(engine, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (prop === 'listPageStatusByRef' || (prop === 'executeRaw' && String(args[0]).includes("frontmatter->'status' AS status"))) statusReads++;
        return value.apply(target, args);
      };
    },
  });
  const ctx = { engine: recorded, remote: true, sourceId: 'default', config: {}, dryRun: false,
    logger: { info() {}, warn() {}, error() {} } } as never;
  const outcome = await withCallerAccess({ identity: ['member:alice-example'], hidePrivate: true, lineage: true }, () =>
    operations.find(o => o.name === 'get_backlinks')!.handler(ctx, { slug: 'people/bob-example' }))
    .then(served => ({ served }), (error: unknown) => ({ error }));
  if (backend === 'rust') {
    const error = 'error' in outcome ? outcome.error : null;
    expect(refusalShape(error)).toEqual({ code: 'engine_capability_missing', reason: 'links',
      detail: 'member=getBacklinks (excludePrivate for a caller whose member pages, grants or lineage widen the policy) capability=links outcome=none written=nothing', named: null });
    expect({ statusReads, inLinkScope: error instanceof Error && error.stack?.includes('linkScope') }).toEqual({ statusReads: 0, inLinkScope: true });
    throw error;
  }
  expect('served' in outcome).toBe(true);
  expect(statusReads).toBeGreaterThan(0);
  expect(('served' in outcome ? outcome.served : []) as unknown).toEqual(expect.arrayContaining([expect.objectContaining({ from_slug: 'notes/amberline', page_status: 'draft' })]));
  return null;
});

// The two served cases compare; only the get_backlinks options the store does not serve refuse.
test('the Rust arm compares the served cases of this file and refuses only the unserved backlinks options', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-link-reads.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 2, diverged: 0 });
});
