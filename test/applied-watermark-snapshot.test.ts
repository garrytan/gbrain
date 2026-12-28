/**
 * A watermark must derive its pending journal state and fallback maximum from one
 * MVCC statement snapshot. Admission after that statement must not make the
 * returned watermark claim the newly queued request settled.
 */
import { describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { readWriteWatermarkRow } from '../src/core/engine-sql/applied-watermark-reads.ts';
import { readWriteWatermark } from '../src/core/persistence/applied-watermark.ts';

const SOURCE = 'snapshot-source';
const INCARNATION = 'snapshot-incarnation';

async function withAdmissionAfterFirstRead<T>(read: (exec: { executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> }) => Promise<T>): Promise<T> {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE sources (id text PRIMARY KEY, incarnation text, last_commit text, last_sync_at timestamptz);
      CREATE TABLE persistence_requests (source_id text, source_incarnation text, sequence bigint, state text, created_at timestamptz);
      INSERT INTO sources VALUES ('${SOURCE}', '${INCARNATION}', NULL, NULL)`);
    let reads = 0;
    const exec = {
      executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> => {
        const rows = (await db.query(sql, params)).rows as R[];
        if (++reads === 1) await db.query(`INSERT INTO persistence_requests VALUES ($1, $2, 1, 'queued', now())`, [SOURCE, INCARNATION]);
        return rows;
      },
    };
    return await read(exec);
  } finally {
    await db.close();
  }
}

async function withJournalAndMissingSource<T>(read: (exec: { executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> }) => Promise<T>): Promise<T> {
  const db = new PGlite();
  try {
    await db.exec(`CREATE TABLE sources (id text PRIMARY KEY, incarnation text, last_commit text, last_sync_at timestamptz);
      CREATE TABLE persistence_requests (source_id text, source_incarnation text, sequence bigint, state text, created_at timestamptz);
      INSERT INTO persistence_requests VALUES ('other-source', 'other-incarnation', 7, 'committed', now())`);
    return await read({ executeRaw: async <R = Record<string, unknown>>(sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as R[] });
  } finally {
    await db.close();
  }
}

describe('write watermark statement snapshots', () => {
  test('the direct member does not report a post-snapshot queued request as newest', async () => {
    const row = await withAdmissionAfterFirstRead(exec => readWriteWatermarkRow(exec, SOURCE));
    expect(row).toMatchObject({ pending_min: null, pending_count: 0, newest_sequence: null });
  });

  test('the original applied watermark does not advance through a post-snapshot queued request', async () => {
    const watermark = await withAdmissionAfterFirstRead(exec => readWriteWatermark(exec, SOURCE, 0));
    expect(watermark).toMatchObject({ committed_through_request: null, requests_pending: { count: 0 } });
  });

  test('missing sources retain the global journal maximum fallback', async () => {
    const row = await withJournalAndMissingSource(exec => readWriteWatermarkRow(exec, SOURCE));
    const watermark = await withJournalAndMissingSource(exec => readWriteWatermark(exec, SOURCE, 0));
    expect(row).toMatchObject({ pending_min: null, pending_count: 0, newest_sequence: 7 });
    expect(watermark).toMatchObject({ committed_through_request: 7, requests_pending: { count: 0 } });
  });
});
