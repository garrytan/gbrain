/**
 * A deleted `life/events/*` page takes its row on the depth page's timeline with it, as `gbrain day` already shows it:
 * get_timeline and get_page's timeline entries drop the row at the delete, for a local and a remote caller, and a restore
 * brings it back. The purge removes the row itself. PGLite, and an isolated Postgres database when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const LOCAL = { remote: false, transport: 'stdio', sourceId: 'default' };
const REMOTE = { remote: true, transport: 'http', sourceId: 'default',
  auth: { token: 't', clientId: 'cl-example', principal: { kind: 'oauth_client', id: 'cl-example' }, scopes: ['read', 'write'], sourceId: 'default', allowedSources: ['default'] } };

for (const kind of testBackends()) describe(`timeline of a page whose event was deleted (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    await engine.executeRaw(`INSERT INTO oauth_clients (client_id, client_name, scope, source_id) VALUES ('cl-example', 'cl-example', 'read write', 'default')`);
  }, 120_000);
  afterAll(async () => { await close?.(); });

  const call = async (op: string, params: Record<string, unknown>, caller: object) => {
    const result = await dispatchToolCall(engine, op, params, caller as never);
    return (result.content[0] as { text: string }).text;
  };

  for (const [who, caller] of [['local', LOCAL], ['remote', REMOTE]] as const) {
    test(`${who}: the row goes with the event page and comes back with it`, async () => {
      const meeting = `meetings/${who}-example`, event = `life/events/2026-06-18-${who}`;
      await engine.putPage(meeting, { type: 'meeting', title: 'Example meeting', compiled_truth: 'Notes.' });
      await engine.putPage(event, { type: 'event', title: 'Example event', compiled_truth: 'Event.', frontmatter: { event: { kind: 'meeting', who: [] } },
        effective_date: new Date('2026-06-18T10:00:00Z'), effective_date_source: 'event_date' });
      await engine.addTimelineEntry(meeting, { date: '2026-06-17', source: 'notes', summary: 'Ordinary row' });
      await engine.upsertEventProjection({ depthSlug: meeting, eventSlug: event, date: '2026-06-18', summary: 'Wrong event' });
      const reads = async () => ({
        timeline: await call('get_timeline', { slug: meeting }, caller),
        page: await call('get_page', { slug: meeting, include_timeline_entries: true }, caller),
        engine: (await engine.getTimeline(meeting)).map(row => row.summary).join(),
        scoped: (await engine.getTimeline(meeting, { sourceId: 'default', limit: 1 })).map(row => row.summary).join(),
      });

      for (const [name, text] of Object.entries(await reads())) expect(`${name}: ${text}`).toContain('Wrong event');

      expect((await engine.softDeletePage(event))?.slug).toBe(event);
      const deleted = await reads();
      for (const [name, text] of Object.entries(deleted)) {
        expect(`${name}: ${text}`).not.toContain('Wrong event');
        expect(`${name}: ${text}`).toContain('Ordinary row');
      }

      expect(await engine.restorePage(event)).toBe(true);
      for (const [name, text] of Object.entries(await reads())) expect(`${name}: ${text}`).toContain('Wrong event');
    }, 60_000);
  }
});
