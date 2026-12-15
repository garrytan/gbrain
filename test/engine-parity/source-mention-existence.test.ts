/**
 * BrainEngine parity: the timeline reads' source-mention filter answers the same for a cited page that exists but is
 * hidden and for one that does not exist, on every arm and before every limit.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `hideSourceMentions` (engine-sql/timeline.ts sourceMentionVisibleSql, the Rust store's
 *    source_mention_visible) gives citationSourceHidden's answer in the WHERE clause. An empty source, and a bare word
 *    as written (no '/' once a Life Chronicle prefix is dropped), stay visible, whether or not a page carries that name.
 *    A path stays visible only when it names a live page that passes the policy, is not quarantined and meets the
 *    `sourceMentionFloor`; a private, quarantined, soft-deleted or missing path hides alike. getTimeline,
 *    getTimelineForDate, getSince, getOnThisDay and getLastSeen all decide alike, and a hidden row never consumes the
 *    limit or the newest-row selection.
 *  - Regression: the filter dropped a mention only when a page row existed and failed the policy, so a missing path
 *    stayed in the SQL result. getLastSeen has no row re-check, so it reported a date for a missing path and none for
 *    a private one, and a bare word naming a private page hid where a missing one showed: both told a remote writer
 *    whether the page exists.
 *  - Why existing coverage misses it: chronicle-last-seen-source-mention.test.ts and
 *    hidden-citation-review-timeline.test.ts cite existing pages only.
 *  - Seam: none. Real engines with a bound caller who is not a page reader. The harness counts a typed refusal on the
 *    Rust arm as a pass, so the scenario rethrows any error as a plain one: a refusal fails the case.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import type { TrustTier } from '../../src/core/trust/tier.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const DAY = '2026-06-10';
const QUARANTINED = { quarantine: { reason: 'junk', detail: 'fixture', assessed_at: '2026-06-01T00:00:00.000Z' } };
/** Each case cites one source from its own entity page, so getLastSeen and getTimeline judge it alone. */
const CASES = {
  open: 'notes/sm-open',
  privatePage: 'notes/sm-private',
  missing: 'notes/sm-missing',
  quarantined: 'notes/sm-quarantined',
  deleted: 'notes/sm-deleted',
  barePrivate: 'smprivate',
  bareMissing: 'smmissing',
  chronicleMissing: 'life-chronicle:event:notes/sm-missing',
  chronicleBarePrivate: 'life-chronicle:event:smprivate',
} as const;
type Case = keyof typeof CASES;
const NAMES = Object.keys(CASES) as Case[];
/** Entity slugs are lowercase: a case name maps to its own slug. */
const entity = (name: Case) => `people/sm-${name.toLowerCase()}`;
const CALLER = { identity: ['member:unlisted-example'], hidePrivate: true } as const;

async function seed(engine: BrainEngine): Promise<void> {
  const put = (slug: string, frontmatter: Record<string, unknown> = {}, type = 'note') =>
    engine.putPage(slug, { type, title: slug, compiled_truth: 'fixture', timeline: '', frontmatter }, { sourceId: 'default' });
  await put(CASES.open);
  await put(CASES.privatePage, { visibility: 'private' });
  await put(CASES.quarantined, QUARANTINED);
  await put(CASES.deleted);
  await put(CASES.barePrivate, { visibility: 'private' });
  for (const name of NAMES) {
    await put(entity(name), {}, 'person');
    await engine.addTimelineEntry(entity(name), { date: DAY, source: CASES[name], summary: `sm-entry-${name}` }, { sourceId: 'default' });
  }
  await engine.softDeletePage(CASES.deleted, { sourceId: 'default' });
}

const shown = (rows: Array<{ summary: string }>) => NAMES.filter(name => rows.some(row => row.summary === `sm-entry-${name}`));

/** Every timeline read under one source-mention check, as the case names it shows. */
async function reads(engine: BrainEngine, part: 'read' | 'access', floor?: TrustTier) {
  const opts = { hideSourceMentions: part, ...(floor ? { sourceMentionFloor: floor } : {}) };
  const limit = NAMES.length;
  return withCallerAccess(CALLER, async () => {
    const timeline: Case[] = [], lastSeen: Case[] = [];
    for (const name of NAMES) {
      if ((await engine.getTimeline(entity(name), { ...opts, sourceId: 'default' })).length) timeline.push(name);
      if ((await engine.getLastSeen(entity(name), { ...opts, asof: '2026-07-01' })).last_date !== null) lastSeen.push(name);
    }
    return {
      timeline,
      lastSeen,
      day: shown(await engine.getTimelineForDate(DAY, { ...opts, limit })),
      since: shown(await engine.getSince('2026-06-01', { ...opts, limit })),
      onThisDay: shown(await engine.getOnThisDay({ ...opts, date: '2027-06-10', limit })),
    };
  });
}

function same(value: Record<string, unknown>, visible: Case[]) {
  for (const key of ['timeline', 'lastSeen', 'day', 'since', 'onThisDay']) expect({ [key]: value[key] }).toEqual({ [key]: visible });
}

parityTest('a hidden cited path and a missing one answer alike, and bare words show, in every timeline read: every arm equals PGLite',
  { methods: ['putPage', 'addTimelineEntry', 'softDeletePage', 'getTimeline', 'getTimelineForDate', 'getSince', 'getOnThisDay', 'getLastSeen'], timeout: 180_000 },
  async (engine: BrainEngine) => {
    try {
      await seed(engine);
      const read = await reads(engine, 'read');
      const access = await reads(engine, 'access');
      const floored = await reads(engine, 'read', 'user_confirmed');
      const limited = await withCallerAccess(CALLER, () => engine.getSince('2026-06-01', { hideSourceMentions: 'read', limit: 2 }));
      const value = { read, access, floored, limited: shown(limited) };
      same(read, ['open', 'barePrivate', 'bareMissing', 'chronicleBarePrivate']);
      // `access` omits the privacy conjunct: the private path shows; a missing or deleted path still hides.
      same(access, ['open', 'privatePage', 'barePrivate', 'bareMissing', 'chronicleBarePrivate']);
      // A floor the open page's tier does not meet hides its path mention; bare words still show.
      same(floored, ['barePrivate', 'bareMissing', 'chronicleBarePrivate']);
      // A hidden row never consumes the limit: the first two visible rows fill it.
      expect(value.limited).toHaveLength(2);
      return value;
    } catch (error) {
      throw new Error(`the source-mention read did not serve: ${(error as Error).message}`);
    }
  });
