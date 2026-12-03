/**
 * BrainEngine parity: the text-mention read keeps only the frontmatter keys its callers read, and refuses a read whose rows pass 16 MiB
 * in all (slice g3, review pass 10 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) `readTextMentionPages` answers each page with the frontmatter keys
 *    `account` and `quarantine` only, whatever else the page's frontmatter holds; and a read whose matched rows hold more than 16 MiB
 *    of text in all (here 24 pages of 1 MiB titles) is refused with the code `probe_too_large`, where a read of 8 of the same pages is
 *    answered whole.
 *  - Regression: the read answered every matched page's whole frontmatter, so one in-bound call that matched thousands of pages with
 *    large frontmatter held gigabytes in one answer.
 *  - Why existing coverage misses it: hidden-refusals-2.test.ts reads pages whose frontmatter is one short key.
 *  - Seam: none. Pages are written with putPage; the read is the engine's.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: 'Short.', timeline: '', frontmatter });

parityTest('the text-mention read answers only the frontmatter keys its callers read', {
  methods: ['putPage', 'readTextMentionPages'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const filler = 'x'.repeat(64 * 1024);
  await engine.putPage('notes/tm-account', page('Account', { account: 'alice-example', filler, nested: { filler } }));
  await engine.putPage('notes/tm-quarantine', page('Quarantine', { quarantine: { reason: 'held' }, filler }));
  await engine.putPage('notes/tm-plain', page('Plain', { filler, topic: 'widgets' }));
  const rows = await engine.readTextMentionPages(['default'], ['notes/tm-account', 'notes/tm-quarantine', 'notes/tm-plain']);
  const answer = rows.map(r => ({ slug: r.slug, frontmatter: r.frontmatter })).sort((a, b) => a.slug.localeCompare(b.slug));
  expect(answer).toEqual([
    { slug: 'notes/tm-account', frontmatter: { account: 'alice-example' } },
    { slug: 'notes/tm-plain', frontmatter: {} },
    { slug: 'notes/tm-quarantine', frontmatter: { quarantine: { reason: 'held' } } },
  ]);
  return answer;
});

parityTest('the text-mention read refuses rows that pass 16 MiB in all, and answers a smaller read of the same pages whole', {
  methods: ['putPage', 'readTextMentionPages'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const title = 't'.repeat(1024 * 1024);
  const slugs = Array.from({ length: 24 }, (_, n) => `notes/tm-big-${String(n).padStart(2, '0')}`);
  for (const slug of slugs) await engine.putPage(slug, page(title));
  const refused = await engine.readTextMentionPages(['default'], slugs).then(() => null, (error: unknown) => String((error as { code?: unknown } | null)?.code));
  const whole = await engine.readTextMentionPages(['default'], slugs.slice(0, 8));
  expect({ refused, whole: whole.length }).toEqual({ refused: 'probe_too_large', whole: 8 });
  return { refused, whole: whole.length };
});
