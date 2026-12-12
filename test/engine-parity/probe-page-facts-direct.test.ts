/**
 * Contract: deleteProbePageFacts (bootstrap verify's probe-fact cleanup) deletes every fact row on the named probe
 * pages in one source, the rows master's raw `DELETE FROM facts WHERE source_id = $1 AND source_markdown_slug IN (...)`
 * deleted: a fence row, a `cli:` row and a soft-expired row without a row number. A fact on a user page and a probe
 * row in another source stay.
 * Regression: a cleanup that lists the page's fence rows first leaves the `cli:` and soft-expired rows behind; a
 * cleanup that drops the source filter deletes the other source's probe row.
 * Rust, PGLite and Postgres must return the same JSON string. Typed engine members only, local throwaway brains.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { VERIFY_PROBE_SLUG } from '../../src/core/bootstrap/verify-probe.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const OTHER = 'probe-other';
const USER_PAGE = 'notes/user-page';
const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });

async function seed(e: BrainEngine, row: Record<string, unknown>, sourceId = 'default'): Promise<number> {
  const out = await e.insertFacts([{ kind: 'fact', visibility: 'world', source: 'fence', embedding: null, entity_slug: null, ...row }] as never, { source_id: sourceId });
  return Number(out.ids[0]);
}

parityTest('deleteProbePageFacts deletes every fact row on the probe page in that source and keeps the user page and the other source', {
  methods: ['deleteProbePageFacts', 'insertFacts', 'expireFact', 'getFactsByIds'],
}, async (engine, backend) => {
  await createSource(engine, backend, OTHER);
  await engine.putPage(VERIFY_PROBE_SLUG, note('Probe'));
  await engine.putPage(USER_PAGE, note('User page'));
  await engine.putPage(VERIFY_PROBE_SLUG, note('Probe'), { sourceId: OTHER });
  const ids = {
    fence: await seed(engine, { fact: 'probe fence fact', row_num: 1, source_markdown_slug: VERIFY_PROBE_SLUG }),
    cli: await seed(engine, { fact: 'probe cli fact', row_num: 2, source_markdown_slug: VERIFY_PROBE_SLUG, source: 'cli:probe' }),
    expiredLegacy: await seed(engine, { fact: 'probe expired legacy fact', row_num: null, source_markdown_slug: VERIFY_PROBE_SLUG }),
    user: await seed(engine, { fact: 'user page fact', row_num: 1, source_markdown_slug: USER_PAGE }),
    otherSource: await seed(engine, { fact: 'other source probe fact', row_num: 1, source_markdown_slug: VERIFY_PROBE_SLUG }, OTHER),
  };
  expect(await engine.expireFact(ids.expiredLegacy)).toBe(true);
  const name = new Map(Object.entries(ids).map(([k, id]) => [id, k]));
  const left = async () => (await engine.getFactsByIds(Object.values(ids)))
    .map(r => ({ name: name.get(Number(r.id)) ?? `unknown:${r.id}`, source_id: r.source_id, expired: r.expired_at != null }))
    .sort((a, b) => a.name.localeCompare(b.name));
  const before = await left();
  await engine.deleteProbePageFacts('default', []);
  const afterEmpty = await left();
  await engine.deleteProbePageFacts('default', [VERIFY_PROBE_SLUG, VERIFY_PROBE_SLUG]);
  const after = await left();
  expect(before.map(r => r.name)).toEqual(['cli', 'expiredLegacy', 'fence', 'otherSource', 'user']);
  expect(afterEmpty).toEqual(before);
  expect(after).toEqual([{ name: 'otherSource', source_id: OTHER, expired: false }, { name: 'user', source_id: 'default', expired: false }]);
  return JSON.stringify({ before, afterEmpty, after });
});
