/**
 * #13759, #13658: a rewrite that leaves the page's Timeline out while its text still holds something that looks like one:
 * an ordinary `## History` section, a `## Timeline` example in a code block, a dated history the page keeps beside its
 * Timeline. A remote caller is refused (`timeline_rows_would_be_removed`) and a local writer without a revision keeps the
 * entries. An empty section, one with entries and `drop_timeline` still delete. Runs on PGLite and, with DATABASE_URL, Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { OperationError } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { renderMaterializedBullet } from '../src/core/persistence/canonical-projections.ts';
import { timelineSectionOf } from '../src/core/persistence/timeline-omission.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withEnv } from './helpers/with-env.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import type { PageSnapshot } from '../src/core/page-state/types.ts';
import examples from './fixtures/timeline-kept/examples.json';

const backends = testBackends();
const engines: BrainEngine[] = [];
const dataDir = mkdtempSync(join(tmpdir(), 'gbrain-timeline-headings-'));
let closePostgres: (() => Promise<void>) | undefined;
const logger = { info() {}, warn() {}, error() {} };

beforeAll(async () => {
  configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
  if (backends.includes('pglite')) {
    const engine = new PGLiteEngine();
    await engine.connect({}); await engine.initSchema(); engines.push(engine);
  }
  if (backends.includes('postgres')) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engines.push(pg.engine); closePostgres = pg.close;
  }
}, 120_000);
afterAll(async () => {
  for (const engine of engines) { await disposePersistenceConsumer(engine); if (engine.kind === 'pglite') await engine.disconnect(); }
  await closePostgres?.(); resetGateway(); rmSync(dataDir, { recursive: true, force: true });
});

const slug = 'companies/widget-co';
const head = '---\ntype: note\ntitle: Widget Co\n---\n';
const ENTRIES = '- **2026-08-01** | notes — Launch review\n- **2026-08-03** | notes — Pilot signed';
const ALL = ['2026-08-01 Launch review', '2026-08-03 Pilot signed'];
const TIMELINE = `\n\n<!-- timeline -->\n\n${ENTRIES}\n`;
const example = (outer: string, inner: string) =>
  `How a page is written:\n\n${outer}text\nA note holds:\n\n${inner}markdown\n## Timeline\n\n- **2020-01-01** | example — An example\n${inner}\n${outer}\n\nThat is all.`;

const markerExample = '<!-- timeline -->\n- **2020-01-01** | example — An example';
/** A marker in a code block that the page parser takes for the Timeline's own. */
const MARKERS: Record<string, string> = {
  'a marker in an indented code block': `- How a page is written:\n\n    \`\`\`markdown\n    ${markerExample.replace('\n', '\n    ')}\n    \`\`\``,
  'a marker in a code block that closes early': `\`\`\`text\n\`\`\`markdown\n${markerExample}\n\`\`\`\n\`\`\``,
  'a marker in a code block that shows an indented fence': `\`\`\`markdown\n    \`\`\`\n${markerExample}\n\`\`\`\n\n\`\`\`\nmake`,
  'a marker in a code block below an indented fence': `    \`\`\`\n\n\`\`\`\n${markerExample}\n\`\`\`\n\n\`\`\`\nmake`,
  'a dated Timeline in a code block that shows an indented fence': '```markdown\n    ```\n## Timeline\n\n- **2020-01-01** | example — An example\n```',
  'a marker in a code block before one that never closes': `\`\`\`\n${markerExample}\n\`\`\`\n\nThen:\n\n\`\`\`\nmake`,
};

/** Page text that holds something like a Timeline and is none. */
const TEXTS: Record<string, string> = {
  'a prose History section': '## History\n\nStarted as a side project and became a product.\n\n## Products\n\nOne.',
  'a prose section with a longer heading': '## History of the company\n\nStarted small.',
  'a prose Timeline section': '## Timeline\n\nWe plan to launch next spring.',
  'a History section with years': '## History\n\n- 2019: Founded\n- 2021: First customer',
  'a History section with dated entries': '## History\n\n- **2019-03-01** | notes — Founded',
  'an example in a nested code block': example('````', '```'),
  'an example in a code block that closes early': example('```', '```'),
  'an example in an indented code block': '- How a page is written:\n\n    ```markdown\n    ## Timeline\n\n    - **2020-01-01** | example — An example\n    ```',
};

interface Page { local: OperationContext; remote: OperationContext; rows(): Promise<string[]>; put(ctx: OperationContext, content: string, extra?: Record<string, unknown>): Promise<string> }

/** One page holding `first`; `put` answers the refusal's code, or 'saved'. */
async function onPage(first: string, run: (page: Page) => Promise<void>) {
  for (const engine of engines) {
    const dir = mkdtempSync(join(dataDir, 'case-')), root = join(dir, 'brain'); mkdirSync(root);
    const sourceId = `headings-${randomUUID().slice(0, 8)}`;
    const local = { engine, sourceId, remote: false, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger } as unknown as OperationContext;
    const page: Page = {
      local, remote: { ...local, remote: true } as OperationContext,
      rows: async () => (await engine.executeRaw<{ d: string }>(`SELECT t.date::text || ' ' || t.summary AS d FROM timeline_entries t JOIN pages p ON p.id=t.page_id
        WHERE p.source_id=$1 AND p.slug=$2 AND t.date >= '2026-01-01' ORDER BY t.date, t.summary`, [sourceId, slug])).map(r => r.d),
      put: async (ctx, content, extra = {}) => {
        const revision = ctx.remote ? { expected_revision: (await engine.readPageSnapshot(slug, { sourceId }))!.revision } : { force: true };
        try { await submitPageMutation(ctx, { operation: 'put_page', params: { slug, content, request_id: randomUUID(), ...revision, ...extra } }); return 'saved'; }
        catch (error) { if (error instanceof OperationError) return error.code; throw error; }
      },
    };
    try {
      await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
        await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, root]);
        await claimWorktree(engine, sourceId, root);
        expect(await page.put(local, first)).toBe('saved');
        expect(await page.rows()).toEqual(ALL);
        await run(page);
      });
    } finally { await disposePersistenceConsumer(engine); }
  }
}

describe('a rewrite that leaves the Timeline out (#13759, #13658)', () => {
  for (const [label, text] of Object.entries(TEXTS)) {
    test(`${label} in the page is no Timeline: remote is refused, local keeps the entries`, () =>
      onPage(`${head}Widgets.\n\n${text}${TIMELINE}`, async page => {
        expect(await page.put(page.remote, `${head}Better widgets.\n\n${text}\n`)).toBe('timeline_rows_would_be_removed');
        expect(await page.rows()).toEqual(ALL);
        expect(await page.put(page.local, `${head}Better widgets.\n\n${text}\n`)).toBe('saved');
        expect(await page.rows()).toEqual(ALL);
      }), 60_000);
  }

  const arriving = { ...Object.fromEntries(['a prose History section', 'a prose Timeline section', 'an example in a nested code block'].map(label => [label, TEXTS[label]!])), ...MARKERS };
  for (const [label, text] of Object.entries(arriving)) {
    test(`${label} that comes with the rewrite is no Timeline either`, () =>
      onPage(`${head}Widgets.${TIMELINE}`, async page => {
        expect(await page.put(page.remote, `${head}Better widgets.\n\n${text}\n`)).toBe('timeline_rows_would_be_removed');
        expect(await page.rows()).toEqual(ALL);
      }), 60_000);
  }

  const history = TEXTS['a prose History section'];
  for (const [label, rest, left] of [
    ['an empty Timeline section', '\n\n## Timeline\n', []],
    ['an empty History section', '\n\n## History\n', []],
    ['a Timeline section with one entry fewer', `\n\n## Timeline\n\n${ENTRIES.split('\n')[0]}\n`, [ALL[0]]],
    ['the same Timeline', TIMELINE, ALL],
  ] as const) {
    test(`${label} is what the caller says it is`, () => onPage(`${head}Widgets.\n\n${history}${TIMELINE}`, async page => {
      expect(await page.put(page.remote, `${head}Better widgets.\n\n${label.includes('History') ? '' : history}${rest}`)).toBe('saved');
      expect(await page.rows()).toEqual([...left]);
    }), 60_000);
  }

  for (const [label, rule, ruled] of [['', '', ''], [' under a rule', '---\n\n', '***\n\n']] as const) test(`a dated History section${label} stays in the text after a local save, and the next rewrite is refused too`, () => {
    const founded = TEXTS['a History section with dated entries'];
    return onPage(`${head}Widgets.\n\n${founded}${TIMELINE}`, async page => {
      for (const words of ['Better', 'Best']) expect(await page.put(page.local, `${head}${words} widgets.\n\n${rule}${founded}\n`)).toBe('saved');
      const { page: kept } = (await page.local.engine.readPageSnapshot(slug, { sourceId: page.local.sourceId! }))!;
      expect(kept.compiled_truth).toBe(`Best widgets.\n\n${ruled}${founded}`);
      expect(kept.timeline).not.toContain('2019-03-01');
      expect(await page.put(page.remote, `${head}Remote widgets.\n\n${founded}\n`)).toBe('timeline_rows_would_be_removed');
      expect(await page.rows()).toEqual(ALL);
    });
  }, 60_000);

  for (const [label, type, caller] of [['', 'note', {}], [' from a subagent whose page type is not known', 'custom-widget', { viaSubagent: true, subagentId: 7, allowedSlugPrefixes: ['companies/*'] }]] as const)
  test(`entries that come in while a rewrite${label} waits are refused too`, () => {
    const founded = TEXTS['a History section with dated entries'];
    return onPage(`${head}Widgets.\n\n${founded}${TIMELINE}`, async page => {
      const { engine, sourceId } = page.local;
      expect(await page.put(page.remote, `${head}Widgets.\n\n${founded}\n`, { drop_timeline: true })).toBe('saved');
      expect(await page.rows()).toEqual([]);
      const late = '- **2026-08-09** | markdown — Late arrival';
      installFaultHook(async (point, detail) => {
        if (point !== 'consumer:preparing' || detail.operation !== 'put_page') return;
        installFaultHook(undefined);
        await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId!], async () => {
          await tx.executeRaw('UPDATE pages SET compiled_truth=$1, timeline=$2 WHERE source_id=$3 AND slug=$4', [`Widgets.\n\n${founded}`, late, sourceId, slug]);
          await tx.executeRaw(`INSERT INTO timeline_entries(page_id,date,source,summary,detail) SELECT id,'2026-08-09','markdown','Late arrival','' FROM pages WHERE source_id=$1 AND slug=$2`, [sourceId, slug]);
        }, TEST_WRITE_ATTRIBUTION));
      });
      try { expect(await page.put({ ...page.remote, ...caller } as OperationContext, `${head.replace('note', type)}Better widgets.\n\n${founded}\n`, { expected_revision: undefined, force: true })).toBe('timeline_rows_would_be_removed'); }
      finally { installFaultHook(undefined); }
      expect(await page.rows()).toEqual(['2026-08-09 Late arrival']);
    });
  }, 60_000);

  test('a page stored in segments is refused the same way', () => {
    const founded = TEXTS['a History section with dated entries'];
    const long = Array.from({ length: 12_000 }, (_, i) => `Widget number ${i} was made on a quiet morning, checked twice, packed in a box and sent to its new home.`).join('\n\n');
    return onPage(`${head}Widgets.\n\n${long}\n\n${founded}${TIMELINE}`, async page => {
      const [stored] = await page.local.engine.executeRaw<{ body_storage: string }>('SELECT body_storage FROM pages WHERE source_id=$1 AND slug=$2', [page.local.sourceId, slug]);
      expect(stored!.body_storage).toBe('segmented');
      expect(await page.put(page.remote, `${head}Better widgets.\n\n${long}\n\n${founded}\n`)).toBe('timeline_rows_would_be_removed');
      expect(await page.rows()).toEqual(ALL);
    });
  }, 120_000);

  test('a Timeline of dated headings loses the entry the caller takes out', () => {
    const entry = (date: string, title: string) => `### ${date} — ${title}\n\nWhat happened.`;
    const kept = entry('2026-08-01', 'Launch review');
    return onPage(`${head}Widgets.\n\n## Timeline\n\n${kept}\n\n${entry('2026-08-03', 'Pilot signed')}\n`, async page => {
      for (const ctx of [page.remote, page.local]) {
        expect(await page.put(ctx, `${head}Better widgets.\n\n## Timeline\n\n${kept}\n`)).toBe('saved');
        expect(await page.rows()).toEqual([ALL[0]!]);
      }
    });
  }, 60_000);

  test('a new Timeline section of plain dated bullets replaces the Timeline', () => onPage(`${head}Widgets.${TIMELINE}`, async page => {
    expect(await page.put(page.remote, `${head}Better widgets.\n\n## Timeline\n\n- 2026-08-05: Call held\n`)).toBe('saved');
    expect((await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!.timeline).toContain('Call held');
  }), 60_000);

  for (const [what, under] of [
    ['a code block', '  ```\n  bun run launch\n  ```'],
    ['a code block with a dated line', '  ~~~md\n  - 2026-08-02: An example\n  ~~~'],
    ['a code block that never closes', '  ```\n  bun run launch'],
    ['more words and a smaller list', '  It went well.\n\n  - alice-example spoke'],
  ] as const) {
    test(`a Timeline of plain dated bullets with ${what} under an entry stays the Timeline, save after save`, () => {
      const content = `${head}Widgets.\n\n## Timeline\n\n- 2026-08-01: Launch review\n${under}\n- 2026-08-03: Pilot signed\n`;
      return onPage(`${head}Widgets.${TIMELINE}`, async page => {
        const stored = async () => { const { compiled_truth, timeline } = (await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!; return { compiled_truth, timeline }; };
        expect(await page.put(page.local, content)).toBe('saved');
        const first = await stored();
        expect(first.timeline).toContain('Pilot signed');
        expect(first.compiled_truth.trim()).toBe('Widgets.');
        for (const ctx of [page.remote, page.local, page.remote]) {
          await page.put(ctx, content);
          expect(await stored()).toEqual(first);
        }
      });
    }, 60_000);
  }

  for (const caller of ['remote', 'local'] as const) {
    test(`a page whose Timeline is a History of plain dated bullets takes a corrected one from a ${caller} save`, () => onPage(`${head}Widgets.${TIMELINE}`, async page => {
      const own = (...entries: string[]) => `${head}Widgets.\n\n## History\n\n${entries.join('\n')}\n`;
      const [launch, pilot] = ['- 2026-08-01 - Launch review [Source: notes, 2026-08-01]', '- 2026-08-03 - Pilot signed [Source: notes, 2026-08-03]'];
      expect(await page.put(page.local, `${head}Widgets.\n`, { drop_timeline: true })).toBe('saved');
      expect(await page.put(page.local, own(launch, pilot))).toBe('saved');
      for (const entries of [[launch, pilot.replace('- 2026-08-03', '- 2026-08-04')], [launch]]) {
        expect(await page.put(page[caller], own(...entries))).toBe('saved');
        const { compiled_truth, timeline } = (await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!;
        expect(compiled_truth.trim()).toBe('Widgets.');
        expect(timeline.split('\n').filter(line => line.startsWith('- '))).toEqual(entries);
      }
    }), 60_000);
  }

  test('a new History section of plain dated bullets is text, and a local save keeps the entries beside it', () =>
    onPage(`${head}Widgets.${TIMELINE}`, async page => {
      const plain = `## History\n\n- 2026-08-05: Call held`;
      expect(await page.put(page.remote, `${head}Better widgets.\n\n${plain}\n`)).toBe('timeline_rows_would_be_removed');
      expect(await page.put(page.local, `${head}Better widgets.\n\n${plain}\n`)).toBe('saved');
      expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
      const stored = (await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!;
      expect(stored.compiled_truth).toContain(plain);
      for (const entry of ['Launch review', 'Pilot signed']) expect(stored.timeline).toContain(entry);
    }), 60_000);

  test('a prose History that gains a dated entry is still no Timeline', () => onPage(`${head}Widgets.\n\n${history}${TIMELINE}`, async page => {
    const grown = `${head}Widgets.\n\n${history.replace('\n\n## Products', '\n\n- **2026-07-01** | notes — Moved\n\n## Products')}\n`;
    expect(await page.put(page.remote, grown)).toBe('timeline_rows_would_be_removed');
    expect(await page.put(page.local, grown)).toBe('saved');
    expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
  }), 60_000);

  const founding = '- **2019-03-01** | notes — Founded', selling = '- **2020-05-01** | sales — First order';
  for (const [label, kept, sent] of [
    ['renamed', `## History\n\n${founding}`, `## Timeline of the company\n\n${founding}`],
    ['split in two', `## History\n\n${founding}\n${selling}`, `## History\n\n${founding}\n\n## History of sales\n\n${selling}`],
  ] as const) {
    test(`a dated History the page keeps in its text is no Timeline when it is ${label}`, () => onPage(`${head}Widgets.\n\n${kept}${TIMELINE}`, async page => {
      expect(await page.put(page.remote, `${head}Widgets.\n\n${sent}\n`)).toBe('timeline_rows_would_be_removed');
      expect(await page.put(page.local, `${head}Widgets.\n\n${sent}\n`)).toBe('saved');
      expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
    }), 60_000);
  }

  for (const caller of ['remote', 'local'] as const) for (const [label, entries, left] of [
    ['one entry fewer', [ENTRIES.split('\n')[0]!], [ALL[0]!]],
    ['one date corrected', [ENTRIES.replace('2026-08-03', '2026-08-04')], [ALL[0]!, '2026-08-04 Pilot signed']],
    ['a new entry', [ENTRIES, '- **2026-08-05** | notes — Call held'], [...ALL, '2026-08-05 Call held']],
  ] as const) {
    test(`the Timeline in place of a sentence under its heading, with ${label}, is the Timeline in a ${caller} save`, () =>
      onPage(`${head}Widgets.\n\n${TEXTS['a prose Timeline section']}${TIMELINE}`, async page => {
        expect(await page.put(page[caller], `${head}Widgets.\n\n## Timeline\n\n${entries.join('\n')}\n`)).toBe('saved');
        expect(await page.rows()).toEqual([...left]);
        expect((await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!.compiled_truth.trim()).toBe('Widgets.');
      }), 60_000);
  }

  for (const [label, section] of Object.entries({ 'a prose History': history, 'a prose Timeline': TEXTS['a prose Timeline section'] })) {
    test(`a dated line in the text of a page with ${label} and no Timeline is changed as it was`, () => onPage(`${head}Widgets.${TIMELINE}`, async page => {
      const dated = (date: string) => `${head}Widgets.\n\n${section}\n\n## Numbers\n\nRevenue is 3M. [Source: Board deck, ${date}]\n\n- **${date}** | Call with alice-example\n`;
      expect(await page.put(page.local, dated('2026-05-01'), { drop_timeline: true })).toBe('saved');
      expect(await page.put(page.remote, dated('2026-06-01'))).toBe('saved');
      expect((await page.rows()).every(row => row.startsWith('2026-06-01'))).toBe(true);
    }), 60_000);
  }

  for (const [label, first, later] of [
    ['beside entries added apart from it', `Widgets.\n\n## Timeline\n\nNewest first.\n\n${ENTRIES}\n`, '2026-08-09 Call held'],
    ['beside a History the page takes for its Timeline', `Widgets.\n\n## Timeline\n\nNewest first.\n\n${ENTRIES}\n\n## History\n\n- 2019: Joined\n`, undefined],
    ['in a section of another name', `Widgets.\n\n## Log\n\n${ENTRIES}\n\n<!-- timeline -->\n\n- 2019: Joined\n`, undefined],
    ['under no heading', `Widgets.\n\n${ENTRIES}\n\n<!-- timeline -->\n\n- 2019: Joined\n`, undefined],
  ] as const) for (const rest of ['', `\n\n${history}`])
    test(`dated entries in the text, ${label}, are left out like the Timeline${rest && ', with a prose History that stays'}`, () => onPage(`${head}${first}`, async page => {
      if (later) await submitPageMutation(page.local, { operation: 'put_page', params: { slug, content: `${head}${first}\n<!-- timeline -->\n\n- **2026-08-09** | notes — Call held\n`, force: true, request_id: randomUUID() } });
      const all = [...ALL, ...(later ? [later] : [])];
      expect(await page.rows()).toEqual(all);
      expect(await page.put(page.remote, `${head}Better widgets.${rest}\n`)).toBe('timeline_rows_would_be_removed');
      expect(await page.rows()).toEqual(all);
      expect(await page.put(page.local, `${head}Better widgets.${rest}\n`)).toBe('saved');
      expect(await page.rows()).toEqual(all);
      expect(await page.put(page.remote, `${head}Best widgets.${rest}\n`)).toBe('timeline_rows_would_be_removed');
    }), 60_000);

  test('dated entries below a code fence that never closes are left out like the Timeline', () =>
    onPage(`${head}Widgets.\n\n## History\n\nExample:\n\n    \`\`\`\n\n## Timeline\n\nNewest first.\n\n${ENTRIES}\n\n<!-- timeline -->\n\n- 2019: Joined\n`, async page => {
      const sent = `${head}\`\`\`tip\`\`\` about widgets.\n\n## History\n\nStarted small.\n`;
      expect(await page.put(page.remote, sent)).toBe('timeline_rows_would_be_removed');
      expect(await page.put(page.local, sent)).toBe('saved');
      expect(await page.rows()).toEqual(ALL);
    }), 60_000);

  test('a date corrected in the text by a local save that leaves the Timeline out is saved, and the old line is kept in the Timeline', () =>
    onPage(`${head}Widgets.\n\n## History\n\n${founding}${TIMELINE}`, async page => {
      expect(await page.put(page.local, `${head}Widgets.\n\n## History\n\n${founding.replace('03-01', '04-01')}\n`, { expected_revision: undefined, force: true })).toBe('saved');
      const stored = (await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!;
      expect(stored.compiled_truth).toBe(`Widgets.\n\n## History\n\n${founding.replace('03-01', '04-01')}`);
      expect(stored.timeline).toContain('2019-03-01');
      expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
    }), 60_000);

  for (const added of ['- 2021-05-01: First customer', '- 2021: First customer', '- **2021-05-01** | notes — First customer']) {
    test(`a second History section (${added}) leaves the first one in the text, and the next rewrite is refused`, () =>
      onPage(`${head}Widgets.\n\n## History\n\n${founding}${TIMELINE}`, async page => {
        const text = `## History\n\n${founding}\n\n## History of sales\n\n${added}`;
        const keep = { expected_revision: undefined, force: true };
        expect(await page.put(page.local, `${head}Widgets.\n\n${text}\n`, keep)).toBe('saved');
        expect((await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!.compiled_truth).toContain(founding);
        expect(await page.put(page.remote, `${head}Better widgets.\n\n${text}\n`)).toBe('timeline_rows_would_be_removed');
        expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
      }), 60_000);
  }

  const sales = '## History of sales\n\n- 2021-05-01: First customer', moved = founding.replace('03-01', '04-01');
  for (const [label, before, after] of [
    ['a date in its own History corrected', `## History\n\n${founding}`, `## History\n\n${moved}\n\n${sales}`],
    ['its own History below the new one', `## History\n\n${founding}`, `${sales}\n\n## History\n\n${founding}`],
    ['its own History in two pieces, one corrected', `## History\n\n${founding}\n${selling}`, `## History\n\n${moved}\n\n## History of orders\n\n${selling}\n\n${sales}`],
    ['its own History renamed to a Timeline and corrected', `## History\n\n${founding}\n${selling}`, `## Timeline of the company\n\n${moved}\n${selling}`],
  ] as const) {
    test(`a local save that brings a new History, with ${label}, keeps the text and the entries`, () => onPage(`${head}Widgets.\n\n${before}${TIMELINE}`, async page => {
      expect(await page.put(page.local, `${head}Widgets.\n\n${after}\n`, { expected_revision: undefined, force: true })).toBe('saved');
      expect((await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!.compiled_truth).toContain(after);
      expect(await page.put(page.remote, `${head}Better widgets.\n\n${after}\n`)).toBe('timeline_rows_would_be_removed');
      expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
    }), 60_000);
  }

  for (const entry of ['- **2026-08-05** | notes — Call held', '- 2026-08-05: Call held']) for (const before of ['', `\n\n${history}`]) {
    test(`a Timeline with one new entry (${entry})${before && ' below a prose History'} keeps the entries an earlier local save kept`, () =>
      onPage(`${head}Widgets.${before}${TIMELINE}`, async page => {
        const keep = { expected_revision: undefined, force: true };
        expect(await page.put(page.local, `${head}Better widgets.${before}\n`, keep)).toBe('saved');
        expect(await page.put(page.local, `${head}Better widgets.${before}\n\n## Timeline\n\n${entry}\n`, keep)).toBe('saved');
        expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
      }), 60_000);
  }

  const inText: Record<string, [body: string, corrected: [string, string]]> = {
    'dated headings': ['### 2026-08-01 — Launch review\n\nIt went well.\n\n### 2026-08-03 — Pilot signed\n\nTwo years.', ['### 2026-08-03', '### 2026-08-04']],
    'a sentence above its entries': [`What happened:\n\n${ENTRIES}`, ['**2026-08-03**', '**2026-08-04**']],
    'month headings': [`### August\n\n${ENTRIES}`, ['**2026-08-03**', '**2026-08-04**']],
    'cited bullets': ['- Launch review [Source: notes, 2026-08-01]\n- Pilot signed [Source: notes, 2026-08-03]', ['notes, 2026-08-03', 'notes, 2026-08-04']],
  };
  for (const [label, [body, [date, corrected]]] of Object.entries(inText)) for (const caller of ['remote', 'local'] as const) {
    test(`a Timeline with ${label} beside a prose History is the Timeline of the page: left out, corrected and dropped in a ${caller} save`, () => {
      const page_ = (timeline: string) => `${head}Widgets.\n\n## History\n\nStarted small.\n${timeline && `\n## Timeline\n\n${timeline}\n`}`;
      return onPage(page_(body), async page => {
        expect(await page.put(page[caller], page_(''))).toBe(caller === 'remote' ? 'timeline_rows_would_be_removed' : 'saved');
        expect(await page.rows()).toEqual(ALL);
        expect(await page.put(page.local, page_(body))).toBe('saved');
        expect(await page.put(page[caller], page_(body.replace(date, corrected)))).toBe('saved');
        expect(await page.rows()).toEqual([ALL[0]!, '2026-08-04 Pilot signed']);
        expect(await page.put(page[caller], page_(''), { drop_timeline: true })).toBe('saved');
        expect(await page.rows()).toEqual([]);
      });
    }, 60_000);
  }

  for (const caller of ['remote', 'local'] as const) for (const [label, before, after] of [
    ['an entry of the Timeline copied into the dated History', `## History\n\n${founding}${TIMELINE}`, `## History\n\n${founding}\n${ENTRIES.split('\n')[1]}`],
    ['that entry copied while the date beside it is corrected', `## History\n\n${founding}${TIMELINE}`, `## History\n\n${moved}\n${ENTRIES.split('\n')[1]}`],
    ['other words and a new dated line under a prose Timeline', `${TEXTS['a prose Timeline section']}${TIMELINE}`, '## Timeline\n\nWe plan to launch next summer.\n\n- **2026-09-01** | notes — Plan agreed'],
    ['the dated History that stood above a plain Timeline', `## History\n\n${founding}\n\n## Timeline\n\n${ENTRIES}\n`, `## History\n\n${founding}`],
  ] as const) {
    test(`${label} is not the whole Timeline in a ${caller} save`, () => onPage(`${head}Widgets.\n\n${before}`, async page => {
      expect(await page.put(page[caller], `${head}Widgets.\n\n${after}\n`)).toBe(caller === 'remote' ? 'timeline_rows_would_be_removed' : 'saved');
      expect(await page.rows()).toEqual(expect.arrayContaining(ALL));
    }), 60_000);
  }

  const BROKEN_BLOCKS: Record<string, [text: string, rule: string]> = {
    'never closes, above a rule': ['```\nmake build', '---\n\n'],
    'opens in a list and closes at the margin': ['- Build:\n\n    ```\n    make build\n```', ''],
    'closes with a word behind it': ['```sh\nmake build\n``` done', ''],
  };
  for (const caller of ['remote', 'local'] as const) for (const [label, [block, rule]] of Object.entries(BROKEN_BLOCKS))
    test(`a Timeline below a code block that ${label} is the Timeline in a ${caller} save`, () => {
      const [launch, pilot] = ENTRIES.split('\n') as [string, string], content = (word: string, entries: string[]) => `${head}${word} widgets.\n\n${block}\n\n${rule}## Timeline\n\n${entries.join('\n')}\n`;
      return onPage(content('New', [launch, pilot]), async page => {
        for (const [word, entries, left] of [['Better', [launch, pilot], ALL], ['Good', [launch, pilot.replace('08-03', '08-04')], [ALL[0]!, '2026-08-04 Pilot signed']], ['Best', [launch], [ALL[0]!]]] as const) {
          expect(await page.put(page[caller], content(word, [...entries]))).toBe('saved');
          expect(await page.rows()).toEqual([...left]);
          const stored = (await page.local.engine.getPage(slug, { sourceId: page.local.sourceId }))!;
          expect(stored.compiled_truth.trim()).toBe(`${word} widgets.\n\n${block}`);
          expect(stored.timeline).toContain(launch);
        }
      });
    }, 60_000);

  test('every example of what a save leaves out is refused for a remote caller and kept by a local one, save after save', () => onPage(`${head}Widgets.${TIMELINE}`, async page => {
    const { engine, sourceId } = page.local as { engine: BrainEngine; sourceId: string };
    const text = async () => { const { compiled_truth, timeline } = (await engine.readPageSnapshot(slug, { sourceId }))!.page; return `${compiled_truth}\n\n${timeline}`; };
    const says = (part: string) => part.split('\n').filter(line => line.trim());
    let hidden = 0;
    for (const example of examples.filter(each => each.left.length)) {
      const revision = (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
      expect(await page.put(page.local, `${head}Empty.\n\n## Timeline\n\n## History\n`, { force: undefined, expected_revision: revision })).toBe('saved');
      const seeded = await page.put(page.local, head + example.page);
      // Most broken tables can only come in with a file; a save refuses the page itself.
      if (example.hidden && seeded === 'invalid_params') continue;
      expect([example.name, seeded]).toEqual([example.name, 'saved']);
      hidden += Number(example.hidden ?? false);
      const stored = await text();
      expect([example.name, await page.put(page.remote, head + example.sent)]).toEqual([example.name, 'timeline_rows_would_be_removed']);
      expect(await text()).toBe(stored);
      // The parser takes a mark in a list for the Timeline's own, so there is no place below the text. What a broken table hides stays hidden.
      if (example.no_place || example.hidden) {
        expect([example.name, await page.put(page.local, head + example.sent)]).toEqual([example.name, 'timeline_rows_would_be_removed']);
        expect(await text()).toBe(stored);
        continue;
      }
      for (let i = 0; i < 2; i++) {
        expect([example.name, await page.put(page.local, head + example.sent)]).toEqual([example.name, 'saved']);
        const saved = (await text()).split('\n');
        for (const line of example.left.flatMap(says)) expect([example.name, line, saved.filter(each => each === line).length]).toEqual([example.name, line, `${example.sent}\n${example.left.join('\n')}`.split('\n').filter(each => each === line).length]);
      }
    }
    expect(hidden).toBeGreaterThan(0);
  }), 240_000);

  test('an example in a code block that was cut off is no Timeline', () => onPage(`${head}Widgets.${TIMELINE}`, async page => {
    expect(await page.put(page.remote, `${head}Better widgets.\n\n\`\`\`markdown\n---\n\n## Timeline\n\n- **2020-01-01** | example — An example\n`)).toBe('timeline_rows_would_be_removed');
    expect(await page.rows()).toEqual(ALL);
  }), 60_000);

  test('drop_timeline deletes them', () => onPage(`${head}Widgets.\n\n${history}${TIMELINE}`, async page => {
    expect(await page.put(page.remote, `${head}Better widgets.\n\n${history}\n`, { drop_timeline: true })).toBe('saved');
    expect(await page.rows()).toEqual([]);
  }), 60_000);

  test('capture, put_pages and a staged upload are refused the same way', () => onPage(`${head}Widgets.\n\n${history}${TIMELINE}`, async page => {
    const { engine, sourceId } = page.remote;
    const content = `${head}Better widgets.\n\n${history}\n`, sha = createHash('sha256').update(content).digest('hex');
    const expected_revision = (await engine.readPageSnapshot(slug, { sourceId }))!.revision;
    const call = async (op: string, params: Record<string, unknown>) => (await dispatchToolCall(engine, op, params, { remote: true, sourceId })).content.map(c => c.text).join('');
    const refused = { capture: await call('capture', { slug, content, expected_revision, request_id: randomUUID() }),
      put_pages: await call('put_pages', { pages: [{ slug, content, expected_revision }], request_id: randomUUID() }), commit_page_upload: '' };
    const begun = await call('begin_page_upload', { slug, mode: 'replace', total_bytes: Buffer.byteLength(content), sha256: sha, expected_revision, request_id: randomUUID() });
    const upload_id = (JSON.parse(begun) as { upload_id: string }).upload_id;
    await call('upload_page_part', { upload_id, part: 0, text: content, part_sha256: sha });
    refused.commit_page_upload = await call('commit_page_upload', { upload_id, wait_ms: 25_000 });
    for (const [op, text] of Object.entries(refused)) expect({ op, refused: text.includes('timeline_rows_would_be_removed'), text }).toMatchObject({ op, refused: true });
    expect(await page.rows()).toEqual(ALL);
  }), 60_000);
});

describe('which section of a rewrite is the Timeline', () => {
  const stored = (compiled_truth: string, timeline = ENTRIES, more = {}) => ({ page: { compiled_truth, timeline, ...more } }) as unknown as PageSnapshot;
  const dated = `## History\n\n${ENTRIES}`, prose = '## History\n\nStarted small.', grown = `${prose}\n\n- **2026-09-01** | notes — Moved`;
  for (const [label, content, prior, section] of [
    ['a dated history with no page behind it', `Text.\n\n${dated}`, null, 'present'],
    ['a dated history the page keeps beside its Timeline', `Text.\n\n${dated}`, stored(dated), 'omitted'],
    ['that history changed', `Text.\n\n${dated.replace('Pilot', 'Trial')}`, stored(dated), 'omitted'],
    ['that history and a Timeline', `Text.\n\n${dated}\n\n## Timeline\n\n${ENTRIES}`, stored(dated), 'present'],
    ['a dated section that is the only Timeline the page has', `Text.\n\n${dated}`, stored(dated, ''), 'present'],
    ['a dated history in place of a deleted page', `Text.\n\n${dated}`, stored(dated, ENTRIES, { deleted_at: new Date() }), 'present'],
    ['an empty heading the page keeps above its Timeline', 'Text.\n\n## Timeline\n', stored('Text.\n\n## Timeline\n'), 'omitted'],
    ['that heading with entries under it', `Text.\n\n## Timeline\n\n${ENTRIES}`, stored('Text.\n\n## Timeline\n'), 'present'],
    ['entries between prose', `Text.\n\n## Timeline\n\nWhat happened:\n\n${ENTRIES}`, null, 'present'],
    ['entries under smaller headings', `Text.\n\n## Timeline\n\n### August\n\n${ENTRIES}`, null, 'present'],
    ['only a comment in the section', 'Text.\n\n## Timeline\n\n<!-- none yet -->\n', null, 'emptied'],
    ['a rule before an empty heading', 'Text.\n\n---\n\n## Timeline\n', null, 'emptied'],
    ['Windows line ends', 'Text.\r\n\r\n## Timeline\r\n', null, 'emptied'],
    ['dated headings', 'Text.\n\n## Timeline\n\n### 2026-08-01 — Launch review\n\nIt went well.', null, 'present'],
    ['a marker below a code block that never closes', `Text.\n\n\`\`\`\nmake\n\n<!-- timeline -->\n\n${ENTRIES}`, null, 'present'],
    ['a marker the page also has in an example', `Text.\n\n<!-- timeline -->\n\n${ENTRIES}`, stored('Text.\n\n```\n<!-- timeline -->\n```'), 'present'],
    ['a prose history the page keeps, now with a dated entry', `Text.\n\n${grown}`, stored(prose), 'omitted'],
    ['that heading with nothing under it', 'Text.\n\n## History\n', stored(prose), 'emptied'],
    ['that prose history and a dated one', `Text.\n\n${prose}\n\n${dated}`, stored(prose), 'present'],
    ['cited bullets of the Timeline, one taken out', 'Text.\n\n## Timeline\n\n- Launch review held. [Source: notes, 2026-08-01]',
      stored('Text.', '## Timeline\n\n- Launch review held. [Source: notes, 2026-08-01]\n- Pilot signed. [Source: notes, 2026-08-03]'), 'present'],
    ['a dated heading, corrected, in place of a sentence', 'Text.\n\n## Timeline\n\n### 2026-08-02 — Launch review\n\nIt went well.',
      stored('Text.\n\n## Timeline\n\nWe plan to launch.', '### 2026-08-01 — Launch review\n\nIt went well.'), 'present'],
    ['a corrected History that is the Timeline, in place of prose', 'Text.\n\n## History\n\n- **2026-08-02** | notes — Launch review',
      stored('Text.\n\n## History of the company\n\nStarted small.', '## History\n\n- **2026-08-01** | notes — Launch review'), 'present'],
    ['an entry that also stood in the text', 'Text.\n\n## Timeline\n\n- **2026-08-01** | notes — Launch review', stored('Text.\n\n- **2026-08-01** | notes — Launch review'), 'present'],
    ['a new Timeline of plans', 'Text.\n\n## Timeline\n\nWe plan to launch next spring. [Source: notes, 2026-08-01]', stored('Text.'), 'omitted'],
    ['entries under the heading that holds a bullet GBrain wrote, and none of those below the mark', 'Text.\n\n## Timeline\n\n- **2026-07-09** | notes — Call held',
      stored(`Text.\n\n## Timeline\n\n${renderMaterializedBullet({ date: '2026-07-01', source: 'notes', summary: 'Budget talk' }, slug)}\n- **2026-07-09** | notes — Call held`), 'omitted'],
    ['those entries in one list with the ones below the mark, one left out', `Text.\n\n## Timeline\n\n- **2026-07-09** | notes — Call held\n${ENTRIES}`,
      stored(`Text.\n\n## Timeline\n\n${renderMaterializedBullet({ date: '2026-07-01', source: 'notes', summary: 'Budget talk' }, slug)}\n- **2026-07-09** | notes — Call held`), 'present'],
    ['a Timeline of plain dated bullets', 'Text.\n\n## Timeline\n\n- 2026-08-05: Call held\n', null, 'present'],
    ['plain dated bullets under a marker', 'Text.\n\n<!-- timeline -->\n\n- 2026-08-05: Call held\n', null, 'present'],
    ['a marker in a code example', 'Text.\n\n```\n<!-- timeline -->\n```\n', null, 'omitted'],
  ] as const) {
    test(`${label}: ${section}`, () => expect(timelineSectionOf(`${head}${content}`, slug, prior)).toBe(section));
  }

  test('a long weekly log with a History heading in each week does not take the page again for every heading', () => {
    const week = (i: number) => `## Week ${i}\n\n${Array.from({ length: 40 }, (_, k) => `Line ${k} of week ${i}, a quiet note about widgets and orders.`).join('\n')}\n\n## History of week ${i}\n\nWe talked about order ${i}.\n`;
    const text = Array.from({ length: 800 }, (_, i) => week(i)).join('\n'), from = performance.now();
    expect(timelineSectionOf(`${head}${text}`, slug, stored(text))).toBe('omitted');
    expect(performance.now() - from).toBeLessThan(5_000);
  }, 120_000);
});
