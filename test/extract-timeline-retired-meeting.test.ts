import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { extractTimelineFromMeetings } from '../src/core/extract-timeline-from-meetings.ts';
import type { Gazetteer } from '../src/core/by-mention.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 240_000);

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
});

async function seedMeeting(slug: string, frontmatter: Record<string, unknown>): Promise<void> {
  await engine.putPage(slug, {
    type: 'meeting',
    title: 'Team Sync',
    compiled_truth: 'Meeting discussion notes.',
    timeline: '',
    frontmatter,
    effective_date: new Date('2026-04-20T00:00:00.000Z'),
  });
}

describe('extractTimelineFromMeetings retired meetings', () => {
  it('writes no timeline entry for a meeting merged into another, but does for the survivor', async () => {
    await engine.putPage('people/alice-example', {
      type: 'person', title: 'Alice Example', compiled_truth: 'Alice', timeline: '', frontmatter: {},
    });
    await seedMeeting('meetings/team-sync', {});
    await seedMeeting('meetings/team-sync-copy', { merged_into: 'meetings/team-sync' });
    await engine.addLinksBatch([
      { from_slug: 'meetings/team-sync', to_slug: 'people/alice-example', link_type: 'attended', link_source: 'manual' },
      { from_slug: 'meetings/team-sync-copy', to_slug: 'people/alice-example', link_type: 'attended', link_source: 'manual' },
    ]);

    const gazetteer: Gazetteer = new Map();
    await extractTimelineFromMeetings(engine, { gazetteer });

    const timeline = await engine.getTimeline('people/alice-example', { sourceId: 'default' });
    expect(timeline.map(t => t.source)).toEqual(['extract-timeline-from-meetings:meetings/team-sync']);
  });
});
