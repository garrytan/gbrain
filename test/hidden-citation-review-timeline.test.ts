/**
 * PR11319 finding 7: direct timeline members must filter an unreadable source
 * mention before their LIMIT, including when the mention is a one-hop slug
 * alias. PGLite and Postgres are the reference engines; GBRAIN_TEST_RUST_ARM=1
 * adds the real Rust-store member arm.
 *
 * `read` applies the caller's page policy, while `access` applies only the
 * caller-access portion. A privacy-private page is therefore hidden by `read`
 * but remains visible to `access`. A caller allowed to read all pages must get
 * byte-identical results with and without the source-mention predicate.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { parityArms } from './engine-parity/harness.ts';
import { loadRustArmAddon, newRustBrain, removeBrainDir, rustArmRequested } from './engine-parity/rust-arm.ts';
import { testBackends } from './helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const nativeRustTest = test.skipIf(!rustArmRequested());

const ENTITY = 'people/timeline-source-target';
const HIDDEN_OLD = 'notes/timeline-source-old';
const HIDDEN_CURRENT = 'notes/timeline-source-current';
const OPEN = 'notes/timeline-source-open';

const HIDDEN_DAY = 'hidden aliased day';
const HIDDEN_NEWEST = 'hidden aliased newest';
const VISIBLE_DAY = 'visible day after hidden';
const VISIBLE_NEWEST = 'visible newest after hidden';

type TimelineRead = {
  timeline: unknown[];
  day: unknown[];
  since: unknown[];
  onThisDay: unknown[];
};

function summaries(read: TimelineRead): Record<keyof TimelineRead, string[]> {
  return Object.fromEntries(Object.entries(read).map(([name, rows]) => [name, rows.map((row) => (row as { summary: string }).summary)])) as Record<keyof TimelineRead, string[]>;
}

function bytes(read: TimelineRead): Record<keyof TimelineRead, string> {
  return Object.fromEntries(Object.entries(read).map(([name, rows]) => [name, JSON.stringify(rows)])) as Record<keyof TimelineRead, string>;
}

async function readLimited(engine: BrainEngine, hideSourceMentions?: 'read' | 'access'): Promise<TimelineRead> {
  const opts = hideSourceMentions === undefined ? { limit: 1 } : { limit: 1, hideSourceMentions };
  return {
    timeline: await engine.getTimeline(ENTITY, opts),
    day: await engine.getTimelineForDate('2026-06-10', opts),
    since: await engine.getSince('2026-06-10', opts),
    // getOnThisDay's public input type predates hideSourceMentions, but the
    // shared timeline member accepts the Chronicle option at runtime.
    onThisDay: await engine.getOnThisDay({ ...opts, date: '2027-06-10' } as never),
  };
}

parityTest('direct timeline members filter an aliased unreadable source before limit and preserve readable bytes', {
  methods: ['putPage', 'updateSlug', 'addTimelineEntry', 'getTimeline', 'getTimelineForDate', 'getSince', 'getOnThisDay'],
  timeout: 180_000,
}, async (engine) => {
  await engine.putPage(ENTITY, { type: 'person', title: 'Timeline target', compiled_truth: 'Target.', timeline: '', frontmatter: {} });
  await engine.putPage(OPEN, { type: 'note', title: 'Open source', compiled_truth: 'Open.', timeline: '', frontmatter: {} });
  await engine.putPage(HIDDEN_OLD, {
    type: 'note', title: 'Private source', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' },
  });
  // updateSlug records the one-hop alias PGLite/Postgres resolve in the SQL
  // predicate and the Rust store resolves before applying its PrivacyPolicy.
  expect(await engine.updateSlug(HIDDEN_OLD, HIDDEN_CURRENT)).toBe(1);

  // getTimeline is newest-first; the other three reads use their own order.
  // Each limited read encounters a hidden row first unless it filters before
  // applying its backend LIMIT.
  await engine.addTimelineEntry(ENTITY, { date: '2026-06-10', source: HIDDEN_OLD, summary: HIDDEN_DAY });
  await engine.addTimelineEntry(ENTITY, { date: '2026-06-10', source: OPEN, summary: VISIBLE_DAY });
  await engine.addTimelineEntry(ENTITY, { date: '2026-06-11', source: OPEN, summary: VISIBLE_NEWEST });
  await engine.addTimelineEntry(ENTITY, { date: '2026-06-12', source: HIDDEN_OLD, summary: HIDDEN_NEWEST });

  const read = await withCallerAccess({ identity: ['member:unlisted-example'], hidePrivate: true }, () => readLimited(engine, 'read'));
  expect(summaries(read)).toEqual({
    timeline: [VISIBLE_NEWEST],
    day: [VISIBLE_DAY],
    since: [VISIBLE_DAY],
    onThisDay: [VISIBLE_DAY],
  });
  expect(JSON.stringify(read)).not.toContain(HIDDEN_OLD);
  expect(JSON.stringify(read)).not.toContain(HIDDEN_CURRENT);

  // `access` is intentionally narrower than `read`: it keeps a source page
  // that is access-allowed but privacy-private, proving that the Rust adapter
  // serializes the two source-mention policies distinctly.
  const access = await withCallerAccess({ identity: ['member:unlisted-example'], hidePrivate: true }, () => readLimited(engine, 'access'));
  expect(summaries(access)).toEqual({
    timeline: [HIDDEN_NEWEST],
    day: [HIDDEN_DAY],
    since: [HIDDEN_DAY],
    onThisDay: [HIDDEN_DAY],
  });
  expect(JSON.stringify(access)).toContain(HIDDEN_OLD);

  const unfiltered = await withCallerAccess({ hidePrivate: false }, () => readLimited(engine));
  const allReadable = await withCallerAccess({ hidePrivate: false }, () => readLimited(engine, 'read'));
  // This is deliberately a byte comparison, not only a summary comparison:
  // enabling native pre-limit filtering cannot otherwise alter an all-readable
  // caller's row order, ids, dates, or nullable projection fields.
  expect(bytes(allReadable)).toEqual(bytes(unfiltered));

  // Keep the cross-engine parity observable free of generated row ids while
  // retaining every behavior the assertions above establish.
  return { read: summaries(read), access: summaries(access), allReadable: summaries(allReadable) };
});

/**
 * The public Rust-engine updateSlug member currently refuses under its `pages`
 * capability, so the cross-engine fixture above necessarily stops there when
 * the opt-in Rust arm is enabled. This is a hard native assertion instead: it
 * creates the rename alias through the addon store API and calls the four
 * store timeline methods directly. There is intentionally no caught refusal.
 */
nativeRustTest('native store filters an aliased source mention before every timeline limit', async () => {
  await loadRustArmAddon();
  const { engine, dir } = newRustBrain();
  try {
    await engine.connect({ engine: 'pglite', database_path: dir } as never);
    const brain = engine.openStore('hiddenCitationTimelineNative').brain;
    const put = (slug: string, frontmatter: Record<string, unknown> = {}) => brain.putPage(slug, {
      type: 'note', title: slug, compiled_truth: 'body', timeline: '', frontmatter,
    }, {});
    await put(ENTITY);
    await put(OPEN);
    await put(HIDDEN_CURRENT, { visibility: 'private' });
    await brain.recordRenameAlias('default', HIDDEN_OLD, HIDDEN_CURRENT);

    for (const [date, source, summary] of [
      ['2025-06-10', HIDDEN_OLD, HIDDEN_DAY],
      ['2025-06-11', OPEN, VISIBLE_DAY],
      ['2026-06-11', OPEN, VISIBLE_NEWEST],
      ['2026-06-12', HIDDEN_OLD, HIDDEN_NEWEST],
      ['2024-06-10', OPEN, 'visible old'],
    ] as const) {
      await brain.addTimelineEntry(ENTITY, { date, source, summary }, {});
    }

    const readPolicy = { honorAliases: true, entityPrivacy: true, ownerOnly: 'fn' };
    const read = await Promise.all([
      brain.getTimeline(ENTITY, { limit: 1, hideSourceMentions: readPolicy }),
      brain.getTimelineForDate('2025-06-10', { limit: 1, week: true, hideSourceMentions: readPolicy }),
      brain.getSince('2025-06-10', { limit: 1, hideSourceMentions: readPolicy }),
      brain.getOnThisDay({ date: '2027-06-10', limit: 1, hideSourceMentions: readPolicy }),
    ]);
    expect(read.map((rows) => rows.map((row: { summary: string }) => row.summary))).toEqual([
      [VISIBLE_NEWEST], [VISIBLE_DAY], [VISIBLE_DAY], ['visible old'],
    ]);

    // `access` omits the privacy conjunct but retains caller-access checks;
    // with no reader restriction, the renamed private source stays visible.
    const access = await brain.getTimeline(ENTITY, {
      limit: 1,
      hideSourceMentions: { ...readPolicy, entityPrivacy: false },
    });
    expect(access.map((row: { summary: string }) => row.summary)).toEqual([HIDDEN_NEWEST]);
  } finally {
    await engine.disconnect().catch(() => undefined);
    removeBrainDir(dir);
  }
}, 60_000);
