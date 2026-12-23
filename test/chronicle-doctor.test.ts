/**
 * Life Chronicle (#2390) doctor chronicle_projection_health: a timeline projection whose event page is soft-deleted is
 * hidden at read time, so the doctor counts it and asks for the cleanup. The real check runs here (doctorReportRemote),
 * so a query that stops finding orphans, or one that counts another source's, fails.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { doctorReportRemote } from '../src/commands/doctor/report-remote.ts';
import { runChronicleExtract, type ChronicleJudge } from '../src/core/chronicle/extract-events.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ database_url: '' });
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });

const health = async (sourceIds?: string[]) =>
  (await doctorReportRemote(engine, { sourceIds })).checks.find(c => c.name === 'chronicle_projection_health');

describe('chronicle_projection_health', () => {
  test('is ok while the event page is live and warns with the count once it is soft-deleted', async () => {
    await engine.putPage('meetings/d', { type: 'meeting', title: 'd', compiled_truth: 'x'.repeat(120), effective_date: new Date('2026-06-18T12:00:00Z') });
    const judge: ChronicleJudge = async () => ({ events: [{ when: '2026-06-18T12:00:00Z', who: [], what: 'an event', kind: 'meeting' }] });
    await runChronicleExtract(engine, { slug: 'meetings/d', judge });
    const [projected] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM timeline_entries WHERE event_page_id IS NOT NULL');
    expect(Number(projected!.n)).toBe(1);
    expect(await health()).toMatchObject({ status: 'ok', message: 'No orphaned event projections' });

    await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE type = 'event'`);
    const orphaned = await health();
    expect(orphaned).toMatchObject({ status: 'warn' });
    expect(orphaned!.message).toStartWith('1 timeline projection(s) point to soft-deleted event pages');
    expect(await health(['default'])).toMatchObject({ status: 'warn' });
    expect(await health(['another-source-example'])).toMatchObject({ status: 'ok' });
  });
});
