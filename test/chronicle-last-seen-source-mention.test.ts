/**
 * PR11319 chronicle_last_seen follow-up: the newest-sighting read must filter an
 * unreadable source mention BEFORE it selects the newest row, exactly as
 * getTimeline/getTimelineForDate/getSince/getOnThisDay already do. The leak: a
 * public entity whose newest timeline row cites an inaccessible page leaked that
 * row's date (and the derived days_ago) to a reader without access, through both
 * the direct getLastSeen member and the chronicle_last_seen operation (which
 * never threaded the source-mention policy at all). An older visible sighting,
 * when one exists, must be returned instead.
 *
 * PGLite and Postgres are the reference engines (GBRAIN_TEST_RUST_ARM=1 adds the
 * real Rust-store arm). `read` applies the caller's page policy, while `access`
 * applies only the caller-access portion, mirroring
 * test/hidden-citation-review-timeline.test.ts. A caller allowed to read every
 * page must get byte-identical results with and without the policy.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { operations } from '../src/core/operations.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { parityArms } from './engine-parity/harness.ts';
import { testBackends } from './helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const ENTITY = 'people/last-seen-target';
const HIDDEN_SOURCE = 'notes/last-seen-hidden-source';
const OPEN_SOURCE = 'notes/last-seen-open-source';

const HIDDEN_NEWEST = 'hidden newest sighting';
const VISIBLE_OLDER = 'visible older sighting';
const ASOF = '2026-07-01';

async function seed(engine: BrainEngine): Promise<void> {
  await engine.putPage(ENTITY, { type: 'person', title: 'Last seen target', compiled_truth: 'Target.', timeline: '', frontmatter: {} });
  await engine.putPage(OPEN_SOURCE, { type: 'note', title: 'Open source', compiled_truth: 'Open.', timeline: '', frontmatter: {} });
  await engine.putPage(HIDDEN_SOURCE, { type: 'note', title: 'Private source', compiled_truth: 'Private.', timeline: '', frontmatter: { visibility: 'private' } });
  // Newest row cites the inaccessible page; an older visible sighting exists.
  await engine.addTimelineEntry(ENTITY, { date: '2026-06-11', source: OPEN_SOURCE, summary: VISIBLE_OLDER });
  await engine.addTimelineEntry(ENTITY, { date: '2026-06-12', source: HIDDEN_SOURCE, summary: HIDDEN_NEWEST });
}

const CALLER = { identity: ['member:unlisted-example'], hidePrivate: true } as const;

parityTest('getLastSeen filters an unreadable source mention before the newest-row selection', {
  methods: ['putPage', 'addTimelineEntry', 'getLastSeen'],
  timeout: 180_000,
}, async (engine) => {
  await seed(engine);

  // The newest row cites a page this caller cannot read: the older visible
  // sighting answers, and the hidden source's identity never surfaces.
  const read = await withCallerAccess(CALLER, () => engine.getLastSeen(ENTITY, { asof: ASOF, hideSourceMentions: 'read' }));
  expect(read.last_date).toBe('2026-06-11');
  expect(read.last_event_slug).toBeNull();
  expect(JSON.stringify(read)).not.toContain(HIDDEN_SOURCE);
  expect(JSON.stringify(read)).not.toContain(HIDDEN_NEWEST);

  // `access` is intentionally narrower than `read`: the privacy-private source
  // stays visible, so the newest row answers.
  const access = await withCallerAccess(CALLER, () => engine.getLastSeen(ENTITY, { asof: ASOF, hideSourceMentions: 'access' }));
  expect(access.last_date).toBe('2026-06-12');

  // Without the policy the newest (hidden-source) row answers — the leak.
  const unfiltered = await engine.getLastSeen(ENTITY, { asof: ASOF });
  expect(unfiltered.last_date).toBe('2026-06-12');

  // A caller allowed to read every page gets byte-identical bytes with and
  // without the policy: the filter can never change a full-visibility read.
  const allReadable = await withCallerAccess({ hidePrivate: false }, () => engine.getLastSeen(ENTITY, { asof: ASOF, hideSourceMentions: 'read' }));
  expect(JSON.stringify(allReadable)).toEqual(JSON.stringify(unfiltered));
});

function opCtx(engine: BrainEngine): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as OperationContext['logger'],
    dryRun: false,
    remote: true,
    transport: 'stdio',
  } as OperationContext;
}

const chronicle_last_seen = operations.find((o) => o.name === 'chronicle_last_seen')!;

parityTest('chronicle_last_seen threads the source-mention policy for a remote caller', {
  methods: ['putPage', 'addTimelineEntry', 'getLastSeen'],
  timeout: 180_000,
}, async (engine) => {
  await seed(engine);

  // A remote caller whose page policy hides the cited source gets the older
  // visible sighting, never the hidden row's date or derived days_ago.
  const remote = await withCallerAccess(CALLER, () => chronicle_last_seen.handler(opCtx(engine), { entity: ENTITY, asof: ASOF }) as Promise<{ last_date: string | null; last_event_slug: string | null; days_ago: number | null }>);
  expect(remote.last_date).toBe('2026-06-11');
  expect(remote.last_event_slug).toBeNull();
  expect(remote.days_ago).toBe(20);
  expect(JSON.stringify(remote)).not.toContain(HIDDEN_SOURCE);

  // A trusted local read (no remote policy) still sees the newest row: the
  // operation's own semantics are unchanged for a full-visibility caller.
  const local = await withCallerAccess({ hidePrivate: false }, () => chronicle_last_seen.handler({ ...opCtx(engine), remote: false } as OperationContext, { entity: ENTITY, asof: ASOF }) as Promise<{ last_date: string | null }>);
  expect(local.last_date).toBe('2026-06-12');
});
