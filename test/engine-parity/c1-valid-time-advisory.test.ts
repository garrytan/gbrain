import { test, expect } from 'bun:test';
import { createHash } from 'node:crypto';
import { renderFactsTable } from '../../src/core/facts-fence.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { parityArms, createSource } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { withValidTimeAdvisory } from '../../src/core/persistence/valid-time-advisory.ts';
import { validTimeWriteAdvisory } from '../../src/core/valid-time.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
const { arms, resetArm, parityTest } = parityArms(testBackends());
type Row = { frontmatter: unknown; compiled_truth: string | null; timeline: string | null; body_storage: string | null; content_hash: string | null };
type Reader = BrainEngine & { readValidTimeAdvisoryRow(source: string, slug: string): Promise<Row | null> };
const key = (r: Row) => r.body_storage === 'segmented' ? `s:${r.content_hash ?? ''}` : `t:${r.compiled_truth ?? ''}\u0001${r.timeline ?? ''}`;
const object = (v: unknown) => typeof v === 'string' ? JSON.parse(v) : v ?? {};

parityTest('valid-time exact stored row sees an uncommitted write, exact spelling and source isolation', {
  methods: ['putPage', 'readValidTimeAdvisoryRow'],
}, async (engine, backend) => {
  const e = engine as Reader;
  await createSource(e, backend, 'other-source');
  const seen = await e.transaction(async tx => {
    let observed: Row | null = null;
    const wrapped = new Proxy(tx, { get(t, name) {
      if (name === 'readValidTimeAdvisoryRow') return async (...args: [string, string]) => {
        observed = await (tx as Reader).readValidTimeAdvisoryRow(...args); return observed;
      };
      const value = Reflect.get(t, name); return typeof value === 'function' ? value.bind(t) : value;
    } });
    const prepared = withValidTimeAdvisory({ operation: 'put_page', source_id: 'default', slug: 'notes/café' } as never, {
      apply: async () => {
        await tx.putPage('notes/café', { type: 'note', title: 'Composed', frontmatter: { valid_from: '2026-01-01' }, compiled_truth: 'Uncommitted', timeline: 'Event.' });
        return { status: 'stored' };
      },
    } as never);
    await prepared.apply(wrapped, null);
    return observed as Row | null;
  });
  expect(seen?.compiled_truth).toBe('Uncommitted');
  await e.putPage('notes/café', { type: 'note', title: 'Other', compiled_truth: 'Other source' }, { sourceId: 'other-source' });
  expect(await e.readValidTimeAdvisoryRow('default', 'notes/cafe\u0301')).toBeNull();
  expect(await e.readValidTimeAdvisoryRow('default', 'NOTES/CAFÉ')).toBeNull();
  expect(await e.readValidTimeAdvisoryRow('default', 'notes/missing')).toBeNull();
  expect((await e.readValidTimeAdvisoryRow('other-source', 'notes/café'))?.compiled_truth).toBe('Other source');
  return { ...seen, frontmatter: object(seen!.frontmatter) };
});

for (const backend of [...testBackends(), ...(process.env.GBRAIN_TEST_RUST_ARM === '1' ? ['rust'] : [])]) {
  test(`valid-time advisory exact output and noop no-call ${backend}`, async () => {
    const arm = arms().find(a => a.backend === backend)!; await resetArm(arm);
    const e = arm.engine as Reader;
    for (const mode of ['new', 'changed', 'unchanged', 'frontmatter', 'deleted', 'missing', 'noop']) {
      const slug = `notes/${mode}`;
      const before = mode === 'new' || mode === 'missing' ? null : await e.putPage(slug, { type: 'note', title: mode, frontmatter: { valid_from: '2026-01-01' }, compiled_truth: 'Before', timeline: '' });
      const calls: string[] = [];
      await e.transaction(async tx => {
        const reader = (tx as Reader).readValidTimeAdvisoryRow.bind(tx);
        const wrapped = new Proxy(tx, { get(t, name) {
          if (name === 'executeRaw') return () => { throw new Error('advisory raw SQL forbidden'); };
          if (name === 'readValidTimeAdvisoryRow') return (...args: [string, string]) => { calls.push('read'); return reader(...args); };
          const value = Reflect.get(t, name); return typeof value === 'function' ? value.bind(t) : value;
        } });
        const outcome = { status: 'stored' };
        const prepared = withValidTimeAdvisory({ operation: 'put_page', source_id: 'default', slug } as never, {
          noop: mode === 'noop', apply: async () => {
            calls.push('apply');
            if (mode !== 'missing') {
              await tx.putPage(slug, { type: 'note', title: mode, frontmatter: { valid_from: mode === 'frontmatter' ? '2026-02-01' : '2026-01-01' }, compiled_truth: mode === 'changed' ? 'After' : 'Before', timeline: '' });
              if (mode === 'deleted') await tx.deletePage(slug);
            }
            return outcome;
          },
        } as never);
        const got = await prepared.apply(wrapped, before ? { page: before } as never : null);
        const after = mode === 'noop' ? null : await reader('default', slug);
        const advisory = after && validTimeWriteAdvisory(before && !before.deleted_at ? { frontmatter: object(before.frontmatter), body: key(before as Row) } : null, { frontmatter: object(after.frontmatter), body: key(after) });
        expect(JSON.stringify(got)).toBe(JSON.stringify(advisory ? { ...outcome, valid_time: advisory } : outcome));
        expect(calls).toEqual(mode === 'noop' ? ['apply'] : ['apply', 'read']);
      });
    }
  });
}

parityTest('valid-time stored reader preserves segmented null text and content hash without hydration', {
  methods: ['readValidTimeAdvisoryRow', 'createSegmentedPageShell', 'flipBodyGeneration'],
}, async engine => {
  await publishSegmentedPage(engine, 'notes/segmented-advisory', [segmentText('Stored segmented body.\n')]);
  const row = await (engine as Reader).readValidTimeAdvisoryRow('default', 'notes/segmented-advisory');
  expect(row).toMatchObject({ compiled_truth: null, timeline: null, body_storage: 'segmented' });
  expect(row!.content_hash).toMatch(/^[0-9a-f]{64}$/);
  const prepared = withValidTimeAdvisory({ operation: 'put_page', source_id: 'default', slug: 'notes/segmented-advisory' } as never, { apply: async () => ({ status: 'stored' }) } as never);
  const got = await prepared.apply(engine, { page: { ...row, frontmatter: { valid_from: '2026-01-01' }, content_hash: '0'.repeat(64) } } as never);
  const advisory = validTimeWriteAdvisory({ frontmatter: object(row!.frontmatter), body: `s:${'0'.repeat(64)}` }, { frontmatter: object(row!.frontmatter), body: key(row!) });
  expect(JSON.stringify(got)).toBe(JSON.stringify(advisory ? { status: 'stored', valid_time: advisory } : { status: 'stored' }));
  return { row, got };
});

parityTest('valid-time stored reader ignores withdrawal and purge overlays', {
  methods: ['putPage', 'readValidTimeAdvisoryRow'],
}, async (engine, backend) => {
  const slug = 'notes/fenced';
  const claim = 'stored claim';
  const text = renderFactsTable([{ rowNum: 1, claim, kind: 'fact', confidence: 1, visibility: 'world', notability: 'high', active: true }] as never);
  await engine.putPage(slug, { type: 'note', title: 'Fenced', frontmatter: { valid_from: '2026-01-01' }, compiled_truth: text });
  if (backend === 'rust') {
    const brain = (engine as RustEngine).openStore('putPage').brain;
    await brain.insertFactWithdrawal('default', 'world', claim, slug, null);
  } else await engine.insertFactWithdrawal('default', 'world', claim, slug, null);
  await engine.insertFactPurge({ sourceId: 'default', visibility: 'world', subject: '*', factHash: createHash('sha256').update(claim).digest('hex'), requestId: null, actor: 'fixture', reason: 'fixture' });
  const row = await (engine as Reader).readValidTimeAdvisoryRow('default', slug);
  expect(row!.compiled_truth).toBe(text);
  return row;
});

test('valid-time reader keeps SQL row shape and sends exact statement on transaction executor', async () => {
  const { readValidTimeAdvisoryRow } = await import('../../src/core/engine-sql/pages.ts');
  const expectedSql = `SELECT frontmatter, compiled_truth, timeline, body_storage, content_hash FROM pages
      WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`;
  for (const frontmatter of [{ valid_from: '2026-01-01' }, '{"valid_from":"2026-01-01"}']) {
    const row = { frontmatter, compiled_truth: 'Raw', timeline: null, body_storage: 'inline', content_hash: null };
    const calls: unknown[] = [];
    expect(await readValidTimeAdvisoryRow({ executeRaw: async (...args: unknown[]) => { calls.push(args); return [row]; } } as never, 's', 'Exact')).toBe(row);
    expect(calls).toHaveLength(1);
    expect((calls[0] as unknown[])[0]).toBe(expectedSql);
    expect((calls[0] as unknown[])[1]).toEqual(['s', 'Exact']);
  }
  expect(await readValidTimeAdvisoryRow({ executeRaw: async () => [] } as never, 's', 'none')).toBeNull();
});

test('segmented advisory compares stored hashes rather than absent inline text', async () => {
  const before = { frontmatter: { valid_from: '2026-01-01' }, compiled_truth: null, timeline: null, body_storage: 'segmented', content_hash: 'old' };
  const after = { ...before, content_hash: 'new' };
  const prepared = withValidTimeAdvisory({ operation: 'put_page', source_id: 'default', slug: 's' } as never, { apply: async () => ({ stored: true }) } as never);
  const got = await prepared.apply({ readValidTimeAdvisoryRow: async () => after } as never, { page: before } as never);
  const expected = validTimeWriteAdvisory({ frontmatter: before.frontmatter, body: 's:old' }, { frontmatter: after.frontmatter, body: 's:new' });
  expect(expected).not.toBeNull();
  expect(got).toEqual({ stored: true, valid_time: expected });
});
