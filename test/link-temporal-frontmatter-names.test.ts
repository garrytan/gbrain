import { afterAll, beforeAll, expect, test } from 'bun:test';
import { resetGateway } from '../src/core/ai/gateway.ts';
import { deriveTemporalEvidence } from '../src/core/link-temporal-evidence.ts';
import { parseMultirange } from '../src/core/link-validity.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => {
  await engine.disconnect();
  resetGateway();
});

async function put(slug: string, frontmatter: Record<string, unknown>) {
  const ctx: OperationContext = {
    engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} },
    remote: false, dryRun: false, sourceId: 'default',
  };
  const putPage = operations.find(op => op.name === 'put_page')!;
  await putPage.handler(ctx, { slug, content: `---\n${JSON.stringify(frontmatter)}\n---\n\nExample page.\n` });
}

test('employment dates follow the named company, including accents, punctuation and other scripts', async () => {
  const jobs = [
    { name: 'Volt/Arc', slug: 'companies/volt-arc' },
    { name: "Café d'Example", slug: 'companies/cafe-dexample' },
    { name: 'A&B No.2', slug: 'companies/ab-no.2' },
    { name: 'Widget電機', slug: 'companies/widget電機' },
  ];
  for (const { name, slug } of jobs) await put(slug, { type: 'company', title: name });
  await put('companies/widget', { type: 'company', title: 'Widget' });
  await put('people/example-worker', {
    type: 'person', title: 'Example Worker',
    company: [...jobs.map(({ name }) => ({ name, since: '2020-04', until: '2023-06' })), { name: 'Widget' }],
  });

  const rows = await engine.executeRaw<{ slug: string; status: string; ranges: string }>(
    `SELECT t.slug, r.status_now AS status, r.valid_ranges::text AS ranges
       FROM link_relationships r JOIN pages t ON t.id = r.to_page_id JOIN pages f ON f.id = r.from_page_id
      WHERE f.slug = 'people/example-worker' AND r.link_type = 'works_at' AND r.scope = 'all'`);
  const employers = new Map(rows.map(row => [row.slug, { status: row.status, stints: parseMultirange(row.ranges) }]));
  for (const { slug } of jobs) {
    expect(employers.get(slug)).toEqual({ status: 'ended', stints: [{ from: '2020-04-01', until: '2023-06-01' }] });
  }
  expect(employers.get('companies/widget')).toEqual({ status: 'live', stints: [{ from: null, until: null }] });
});

test('a qualified target takes precedence only within the relationship being dated', () => {
  const page = { slug: 'people/example-worker', compiled_truth: '', timeline: '',
    frontmatter: { company: { name: 'Volt/Arc', until: '2023-06' }, founded: { slug: 'volt/arc' } } };
  const employer = { from_slug: page.slug, to_slug: 'companies/volt-arc',
    link_type: 'works_at', link_source: 'frontmatter', origin_field: 'company' };
  const founded = { ...employer, to_slug: 'volt/arc', link_type: 'founded', origin_field: 'founded' };
  const datedTargets = (rows: typeof employer[]) => deriveTemporalEvidence(page, rows).transitions.map(t => t.to_slug);

  expect(datedTargets([employer, founded])).toEqual(['companies/volt-arc']);
  expect(datedTargets([employer, { ...employer, to_slug: 'volt/arc' }])).toEqual(['volt/arc']);
});
