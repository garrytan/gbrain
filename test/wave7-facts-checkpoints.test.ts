/**
 * GST-6193 / #11391 & #11394:
 *  - #11391: runSegmentedBackstop does not checkpoint an aborted extraction window
 *    as done when the extractor returns zero inserts after cancellation, while a
 *    clean zero-insert replay settles the window exactly once.
 *  - #11394: recordReextractMemo stamps the version hash carried by an inline
 *    terminal audit fact rather than a post-edit page hash read after completion.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { runSegmentedBackstop } from '../src/core/facts/backstop-segments.ts';
import { conversationPaidSql, recordReextractMemo } from '../src/core/facts/conversation-memo.ts';
import { regularPageVersionToken, terminalAuditFact } from '../src/core/facts/conversation-window-extract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PAID_MODEL } from './helpers/conversation-facts-incremental-cases.ts';
import { segmentPage } from './helpers/segmented-chunks-fixture.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 60_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11391 backstop-segments abort leaves unread window replayable', () => {
  test('aborted mid-extraction window stays partial and clean zero-insert replay settles once', async () => {
    const slug = 'wave7/aborted-backstop';
    const { pageId } = await segmentPage(engine, slug, {
      generation: 1,
      occurrences: [
        { id: 1, byteStart: 0, genFrom: 1, chunks: [{ text: 'Alice Example met Bob Example about Q4 planning.' }] },
      ],
    });

    const controller = new AbortController();
    const first = await runSegmentedBackstop({
      engine,
      page: { id: pageId, body_storage: 'segmented' },
      model: PAID_MODEL,
      observation: null,
      signal: controller.signal,
      extract: async () => {
        controller.abort();
        return { inserted: 0 };
      },
    });
    expect(first.stop).toBe('skipped');

    const afterAbort = await engine.readSegmentDerivations(pageId, { kind: 'facts_backstop' });
    expect(afterAbort).toHaveLength(1);
    expect(afterAbort[0]!.state).toBe('partial');

    let replayCalls = 0;
    const second = await runSegmentedBackstop({
      engine,
      page: { id: pageId, body_storage: 'segmented' },
      model: PAID_MODEL,
      observation: null,
      extract: async () => {
        replayCalls++;
        return { inserted: 0 };
      },
    });
    expect(second.stop).toBeNull();
    expect(replayCalls).toBe(1);

    const afterReplay = await engine.readSegmentDerivations(pageId, { kind: 'facts_backstop' });
    expect(afterReplay).toHaveLength(1);
    expect(afterReplay[0]!.state).toBe('done');

    const third = await runSegmentedBackstop({
      engine,
      page: { id: pageId, body_storage: 'segmented' },
      model: PAID_MODEL,
      observation: null,
      extract: async () => {
        replayCalls++;
        return { inserted: 0 };
      },
    });
    expect(third.stop).toBeNull();
    expect(replayCalls).toBe(1);
  });
});

describe('#11394 conversation-memo binds completion to terminal fact version hash', () => {
  async function isPaid(slug: string): Promise<boolean> {
    const [row] = await engine.executeRaw<{ paid: boolean }>(
      `SELECT ${conversationPaidSql} AS paid FROM facts f WHERE f.source_id='default' AND f.source_markdown_slug=$1 ORDER BY f.id DESC LIMIT 1`,
      [slug],
    );
    return Boolean(row?.paid);
  }

  test('concurrent edit before recordReextractMemo keeps edited replacement eligible', async () => {
    const slug = 'wave7/concurrent-edit-memo';
    await engine.putPage(slug, {
      type: 'note',
      title: 'Concurrent Memo',
      compiled_truth: 'First version of conversation.',
      timeline: '',
    });
    const original = await engine.getPage(slug);
    expect(original?.content_hash).toBeTruthy();

    await engine.insertFacts([terminalAuditFact(slug, 1, regularPageVersionToken(original!))], {
      source_id: 'default',
    });

    // Simulate a concurrent edit updating body and content_hash before recordReextractMemo reads pages.
    const nextHash = createHash('sha256').update('Updated version of conversation.').digest('hex');
    await engine.executeRaw(
      "UPDATE pages SET compiled_truth='Updated version of conversation.', content_hash=$1 WHERE source_id='default' AND slug=$2",
      [nextHash, slug],
    );

    await recordReextractMemo(engine, 'default', slug);
    expect(await isPaid(slug)).toBe(false);
  });

  test('unchanged inline page (including with effective_date) still marks paid, then clears on edit + re-memo', async () => {
    const slug = 'wave7/unchanged-dated-memo';
    await engine.putPage(slug, {
      type: 'note',
      title: 'Dated Memo',
      compiled_truth: 'Dated original conversation.',
      timeline: '',
      effective_date: new Date('2026-11-15T00:00:00.000Z'),
    });
    const original = await engine.getPage(slug);
    await engine.insertFacts([terminalAuditFact(slug, 1, regularPageVersionToken(original!))], {
      source_id: 'default',
    });

    await recordReextractMemo(engine, 'default', slug);
    expect(await isPaid(slug)).toBe(true);

    const editedHash = createHash('sha256').update('Dated replacement conversation.').digest('hex');
    await engine.executeRaw(
      "UPDATE pages SET compiled_truth='Dated replacement conversation.', content_hash=$1 WHERE source_id='default' AND slug=$2",
      [editedHash, slug],
    );
    expect(await isPaid(slug)).toBe(false);

    // Re-running recordReextractMemo against the stale terminal row must not mark the edited page paid.
    await recordReextractMemo(engine, 'default', slug);
    expect(await isPaid(slug)).toBe(false);
  });

  test('effective_date-only change (post-memo and concurrent) invalidates paid eligibility', async () => {
    const slug = 'wave7/date-only-memo';
    await engine.putPage(slug, {
      type: 'note',
      title: 'Date Only Memo',
      compiled_truth: 'Same body across date backfill.',
      timeline: '',
      effective_date: new Date('2026-10-01T00:00:00.000Z'),
    });
    const original = await engine.getPage(slug);
    await engine.insertFacts([terminalAuditFact(slug, 1, regularPageVersionToken(original!))], {
      source_id: 'default',
    });

    await recordReextractMemo(engine, 'default', slug);
    expect(await isPaid(slug)).toBe(true);

    // Date-only backfill changes effective_date without changing content_hash.
    await engine.executeRaw(
      "UPDATE pages SET effective_date = '2026-11-20T00:00:00.000Z' WHERE source_id='default' AND slug=$1",
      [slug],
    );
    expect(await isPaid(slug)).toBe(false);

    // Re-running recordReextractMemo against the stale date token must not re-mark the page paid.
    await recordReextractMemo(engine, 'default', slug);
    expect(await isPaid(slug)).toBe(false);
  });

  test('non-inline sidecar terminal fact still records current page hash', async () => {
    const slug = 'wave7/sidecar-memo';
    await engine.putPage(slug, {
      type: 'note',
      title: 'Sidecar Memo',
      compiled_truth: 'Sidecar stub.',
      timeline: '',
    });
    await engine.insertFacts([terminalAuditFact(slug, 1, 'sidecar-sha256-abc123')], {
      source_id: 'default',
    });

    await recordReextractMemo(engine, 'default', slug);
    expect(await isPaid(slug)).toBe(true);
  });
});
