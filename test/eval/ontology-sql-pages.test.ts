/**
 * The ontology-sql page exporter (eval/runner/ontology-sql/to-pages.ts) and its gbrain import.
 *
 * Exporting the committed CI slice twice gives the same bytes, and the export matches the golden file. Every page
 * imports through gbrain's file import, and each declared foreign key reads back as a typed `references` link. Keyless:
 * the provider keys are stripped and gbrain runs keyword-only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { enterHermeticEnv, type HermeticEnv } from '../../eval/runner/hermetic-env.ts';
import { loadCiSlice } from '../../eval/runner/ontology-sql/datasets.ts';
import { exportPages, introspectSchema, loadIntoGbrain, writeExport } from '../../eval/runner/ontology-sql/to-pages.ts';
import { gbrainTools } from '../../eval/runner/ontology-sql/agent-loop.ts';

const GOLDEN = resolve(import.meta.dir, 'fixtures/ontology-sql/ci-slice-pages.golden.json');
let work: string;
let env: HermeticEnv;
beforeAll(() => { env = enterHermeticEnv('osql-pages-test'); work = mkdtempSync(join(tmpdir(), 'osql-pages-')); });
afterAll(() => { rmSync(work, { recursive: true, force: true }); env.restore(); });

const exported = async (dir: string) => {
  const db = loadCiSlice(dir).databases[0]!;
  return exportPages(db, await introspectSchema(db));
};

const files = (dir: string): Record<string, string> => Object.fromEntries(
  (readdirSync(dir, { recursive: true }) as string[]).filter(f => f.endsWith('.md')).sort().map(f => [f, readFileSync(join(dir, f), 'utf8')]));

describe('ontology-sql page exporter', () => {
  test('the same database exports byte-identical pages, equal to the golden file', async () => {
    const a = await exported(join(work, 'a'));
    const b = await exported(join(work, 'b'));
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    writeExport(a, join(work, 'pages-a'));
    writeExport(b, join(work, 'pages-b'));
    expect(files(join(work, 'pages-a'))).toEqual(files(join(work, 'pages-b')));
    expect(JSON.stringify(a, null, 2) + '\n').toBe(readFileSync(GOLDEN, 'utf8'));
  });

  test('one page per table and per saved analysis, one references link per declared foreign key', async () => {
    const exp = await exported(join(work, 'c'));
    expect(exp.pages.filter(p => p.kind === 'table').map(p => p.slug)).toEqual(['tables/customers', 'tables/order-lines', 'tables/orders', 'tables/stock-items']);
    expect(exp.pages.filter(p => p.kind === 'analysis')).toHaveLength(2);
    expect(exp.links.map(l => `${l.from}->${l.to}:${l.type}`)).toEqual(['tables/order-lines->tables/orders:references', 'tables/order-lines->tables/stock-items:references', 'tables/orders->tables/customers:references']);
    const orders = exp.pages.find(p => p.slug === 'tables/orders')!.content;
    expect(orders).toContain('| is_backorder | INTEGER not null |  | 1 when the order was placed as a backorder |');
    expect(orders).toContain('foreign key to customers.customer_id');
    expect(exp.pages.map(p => p.content).join('\n')).not.toMatch(/Tailspin|Lisco|Harbor Gifts/);
  });

  test('gbrain imports every page and serves the typed links through its read tools', async () => {
    const brain = await loadIntoGbrain(await exported(join(work, 'd')));
    try {
      expect(brain.skipped).toEqual([]);
      const tools = gbrainTools(brain.engine);
      const links = JSON.parse(await tools.execute('get_links', { slug: 'tables/orders' })) as Array<{ to_slug: string; link_type: string }>;
      expect(links.map(l => [l.to_slug, l.link_type])).toEqual([['tables/customers', 'references']]);
      const page = await tools.execute('get_page', { slug: 'tables/stock-items' });
      expect(page).toContain('is_chiller_stock');
      expect(page).not.toContain('quoted conversation excerpt');
      expect(await tools.execute('query', { query: 'customers without a credit limit' })).toContain('analyses/customers-without-a-credit-limit');
    } finally {
      await brain.close();
    }
  }, 60_000);
});
