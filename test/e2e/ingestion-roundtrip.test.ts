/**
 * E2E roundtrip for the v0.38 ingestion substrate.
 *
 * Wires the daemon + inbox-folder source + dispatcher together against
 * an in-memory PGLite (no DATABASE_URL needed) and verifies:
 *   1. A file dropped into the inbox dir produces an IngestionEvent
 *      that flows through the daemon's validate → dedup → rate-limit
 *      → dispatch pipeline.
 *   2. The dispatched event reaches the ingest_capture Minion handler.
 *   3. The handler routes through importFromContent and lands a page
 *      in the DB with the expected slug + content.
 *   4. The page is queryable by content via getPage.
 *   5. Dedup catches a repeat-drop of the same file content within the
 *      24h window.
 *
 * This is the substrate-level e2e — it's the unit-test concept lifted
 * one layer up to the daemon+handler wiring. The full server-process
 * e2e (gbrain serve --http + POST /ingest + real OAuth) is a separate
 * test that requires DATABASE_URL.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { IngestionDaemon, type IngestionDispatcher } from '../../src/core/ingestion/daemon.ts';
import { createInboxFolderSource } from '../../src/core/ingestion/sources/inbox-folder.ts';
import {
  buildSyntheticDocx,
  buildSyntheticXlsx,
  buildSyntheticPptx,
} from '../helpers/synthetic-documents.ts';
import { watch, type ChokidarOptions, type FSWatcher } from 'chokidar';

// E2E determinism: force chokidar into polling mode via the source's
// `_watchFactory` seam so file-drop detection never depends on macOS fsevents
// timing. The native-events path occasionally missed the first add under load,
// timing out the 15s waitFor (the documented first-drop flake). Polling at a
// 20ms interval is deterministic and still fast. Production keeps native events.
const pollingWatchFactory = (paths: string, opts: ChokidarOptions): FSWatcher =>
  watch(paths, { ...opts, usePolling: true, interval: 20, binaryInterval: 20 });
import { makeIngestCaptureHandler } from '../../src/core/minions/handlers/ingest-capture.ts';
import type { IngestionEvent } from '../../src/core/ingestion/types.ts';
import type { MinionJobContext } from '../../src/core/minions/types.ts';

// Fake job-context constructor so we can drive the handler directly
// from the dispatcher without spinning up a Minion worker.
function makeFakeJobCtx(data: Record<string, unknown>): MinionJobContext {
  return {
    id: Math.floor(Math.random() * 1_000_000),
    name: 'ingest_capture',
    data,
    attempts_made: 1,
    idempotency_key: null,
    signal: new AbortController().signal,
    deadlineAtMs: null,
    shutdownSignal: new AbortController().signal,
    updateProgress: async () => {},
    updateTokens: async () => {},
    log: async () => {},
    isActive: async () => true,
    readInbox: async () => [],
  };
}

let engine: PGLiteEngine;
let tmpRoot: string;
let inboxDir: string;
let brainDir: string;
const daemons: IngestionDaemon[] = [];
const pendingDispatches: Promise<unknown>[] = [];
const releaseDispatchGates: Array<() => void> = [];

/** The production dispatcher only enqueues. This fixture executes the entire
 * handler, so its completion signal must follow the DB write, not precede it. */
function captureDispatcher(handler: ReturnType<typeof makeIngestCaptureHandler>, completed: IngestionEvent[], beforeIngest?: (event: IngestionEvent) => Promise<void>): IngestionDispatcher {
  return event => {
    const pending = (async () => {
      await beforeIngest?.(event);
      await handler(makeFakeJobCtx({ event }));
      completed.push(event);
      return { kind: 'queued' as const };
    })();
    pendingDispatches.push(pending);
    return pending;
  };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  // 200ms grace period for the previous test's chokidar watchers to fully
  // release OS-level FSEvents handles on macOS. Without this, the second
  // test's watcher events queue behind the first test's pending cleanup
  // and the waitFor(15s) for the first file drop times out. See
  // ingestion-roundtrip cross-test contamination notes.
  await new Promise((r) => setTimeout(r, 200));
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-e2e-roundtrip-'));
  inboxDir = path.join(tmpRoot, 'inbox');
  brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(brainDir, { recursive: true });
  await engine.setConfig('sync.repo_path', brainDir);
});

afterEach(async () => {
  // Assertions may throw before a test's explicit stop. Stop producers and
  // drain the fixture's inline handlers BEFORE the next test truncates sources.
  for (const release of releaseDispatchGates.splice(0)) release();
  try {
    const stops = await Promise.allSettled(daemons.splice(0).map(daemon => daemon.stop()));
    const writes = await Promise.allSettled(pendingDispatches.splice(0));
    for (const result of [...stops, ...writes]) if (result.status === 'rejected') throw result.reason;
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const captureLogger = () => {
  const messages: Array<{ level: string; msg: string }> = [];
  return {
    logger: {
      info: (msg: string) => { messages.push({ level: 'info', msg }); },
      warn: (msg: string) => { messages.push({ level: 'warn', msg }); },
      error: (msg: string) => { messages.push({ level: 'error', msg }); },
    },
    messages,
  };
};

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitFor: predicate did not become true within ${timeoutMs}ms`);
}

describe('ingestion roundtrip — inbox-folder → daemon → ingest_capture → DB', () => {
  test('full pipeline: file drop → page in DB', async () => {
    const { logger } = captureLogger();
    const handler = makeIngestCaptureHandler(engine);
    const dispatchedEvents: IngestionEvent[] = [];
    const startedEvents: IngestionEvent[] = [];
    let releaseHandler!: () => void;
    const handlerGate = new Promise<void>(resolve => { releaseHandler = resolve; });
    releaseDispatchGates.push(releaseHandler);
    await engine.executeRaw(
      `INSERT INTO sources (id, name) VALUES ('inbox-folder', 'inbox-folder')`,
    );

    const daemon = new IngestionDaemon({
      engine,
      logger,
      dispatch: captureDispatcher(handler, dispatchedEvents, async event => {
        startedEvents.push(event);
        await handlerGate;
      }),
    });
    daemons.push(daemon);

    // Create the inbox dir BEFORE starting the watcher to eliminate a race
    // where chokidar hasn't attached yet when the first write fires (the
    // 6s→15s waitFor flake on the source.) Without this, the test relies on
    // chokidar's polling fallback to notice the dir, which is timing-dependent.
    fs.mkdirSync(inboxDir, { recursive: true });

    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 50,
      awaitStabilityMs: 100,
      _watchFactory: pollingWatchFactory,
    });
    daemon.register({ source });

    // Drop the file BEFORE start so the initial scan (ignoreInitial:false)
    // emits it deterministically. The full emit → dispatch → handler → DB →
    // archive pipeline still runs end to end; only the inherently timing-
    // dependent post-start watcher detection is removed (covered robustly by
    // the dedup test's polled second drop below).
    const captured = path.join(inboxDir, 'roundtrip.md');
    fs.writeFileSync(captured, '---\ntitle: Roundtrip\n---\n\nfull e2e flow');

    await daemon.start();
    // Hold the handler to make the former race deterministic: seeing a
    // dispatched event is insufficient evidence that its page exists.
    await waitFor(() => startedEvents.length === 1, 15000);
    const expectedSlug = `inbox/${new Date().toISOString().slice(0, 10)}-${startedEvents[0]!.content_hash.slice(0, 16)}`;
    expect(dispatchedEvents).toHaveLength(0);
    expect(await engine.getPage(expectedSlug, { sourceId: 'inbox-folder' })).toBeNull();
    releaseHandler();
    // Wait for the actual handler to finish before reading or resetting DB state.
    await waitFor(() => dispatchedEvents.length === 1, 15000);

    // The handler defaults to inbox/<date>-<hash16> if no slug provided by
    // the source. inbox-folder source doesn't set metadata.slug so the
    // handler computes the default.
    const fetched = await engine.getPage(expectedSlug, { sourceId: 'inbox-folder' });
    expect(fetched).not.toBeNull();
    expect(fetched?.compiled_truth).toContain('full e2e flow');
    expect(fetched?.source_id).toBe('inbox-folder');
    expect(fetched?.source_kind).toBe('inbox-folder');
    expect(fetched?.source_uri).toBe(captured);
    expect(fetched?.ingested_via).toBe('ingest_capture');
    expect(await engine.getPage(expectedSlug, { sourceId: 'default' })).toBeNull();

    // File was archived after ingestion (the inbox-folder source's
    // post-emit archive step). The archive (mkdir+rename) runs ASYNC
    // relative to the dispatch that satisfied the waits above — emit is
    // fire-and-forget — so poll rather than asserting immediately.
    await waitFor(() => !fs.existsSync(captured));
    const archiveDate = new Date().toISOString().slice(0, 10);
    expect(fs.existsSync(path.join(inboxDir, '.archived', archiveDate, 'roundtrip.md'))).toBe(true);

    await daemon.stop();
  }, 15_000);

  test('repeat drop of same content dedups silently', async () => {
    const { logger } = captureLogger();
    const handler = makeIngestCaptureHandler(engine);
    const dispatchedEvents: IngestionEvent[] = [];

    const daemon = new IngestionDaemon({
      engine,
      logger,
      dispatch: captureDispatcher(handler, dispatchedEvents),
    });
    daemons.push(daemon);

    // mkdirSync BEFORE daemon.start to eliminate chokidar attach race.
    fs.mkdirSync(inboxDir, { recursive: true });

    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 50,
      awaitStabilityMs: 100,
      _watchFactory: pollingWatchFactory,
    });
    daemon.register({ source });

    // Drop file 1 BEFORE start so the initial scan (ignoreInitial:false) emits
    // it deterministically — removes the post-start watcher race that flaked.
    const drop1 = path.join(inboxDir, 'dup-1.md');
    fs.writeFileSync(drop1, '# duplicate content\n\nidentical body');

    await daemon.start();
    await waitFor(() => dispatchedEvents.length === 1, 15000);

    // Drop file 2 with byte-identical content (different filename) AFTER start;
    // the watcher catches it and dedup intercepts before dispatch.
    const drop2 = path.join(inboxDir, 'dup-2.md');
    fs.writeFileSync(drop2, '# duplicate content\n\nidentical body');

    // Poll for the dedup hit instead of a fixed sleep so a slow watcher tick
    // can't make the assertion flake.
    let dedupHits = 0;
    for (let i = 0; i < 240; i++) {
      dedupHits = (await daemon.healthCheck()).dedup.hits;
      if (dedupHits >= 1) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // Only ONE event made it through dispatch (dedup intercepted the second).
    expect(dispatchedEvents).toHaveLength(1);
    // The daemon's dedup stats reflect a hit.
    expect(dedupHits).toBeGreaterThanOrEqual(1);

    await daemon.stop();
  }, 15_000);
});

describe('ingestion roundtrip — multi-source coordination', () => {
  test('two sources see different content; daemon ingests both', async () => {
    const { logger } = captureLogger();
    const handler = makeIngestCaptureHandler(engine);
    const dispatchedEvents: IngestionEvent[] = [];

    const daemon = new IngestionDaemon({
      engine,
      logger,
      dispatch: captureDispatcher(handler, dispatchedEvents),
    });
    daemons.push(daemon);

    // Two distinct inbox dirs, two sources. Create the dirs BEFORE
    // daemon.start to eliminate the chokidar attach race (same fix as
    // the single-source tests above).
    const inboxA = path.join(tmpRoot, 'inbox-a');
    const inboxB = path.join(tmpRoot, 'inbox-b');
    fs.mkdirSync(inboxA, { recursive: true });
    fs.mkdirSync(inboxB, { recursive: true });
    const sourceA = createInboxFolderSource({
      id: 'inbox-a',
      inboxDir: inboxA,
      debounceMs: 50,
      awaitStabilityMs: 100,
      _watchFactory: pollingWatchFactory,
    });
    const sourceB = createInboxFolderSource({
      id: 'inbox-b',
      inboxDir: inboxB,
      debounceMs: 50,
      awaitStabilityMs: 100,
      _watchFactory: pollingWatchFactory,
    });
    daemon.register({ source: sourceA });
    daemon.register({ source: sourceB });

    // Drop both files BEFORE start. With ignoreInitial:false the initial scan
    // emits an `add` for each on chokidar `ready`, so both sources ingest
    // deterministically — no dependency on the post-start watcher catching a
    // freshly written file (the source of the residual flake).
    fs.writeFileSync(path.join(inboxA, 'from-a.md'), 'content from A');
    fs.writeFileSync(path.join(inboxB, 'from-b.md'), 'content from B');

    await daemon.start();

    await waitFor(() => dispatchedEvents.length === 2, 15000);

    const fromA = dispatchedEvents.find((e) => e.source_id === 'inbox-a');
    const fromB = dispatchedEvents.find((e) => e.source_id === 'inbox-b');
    expect(fromA).toBeDefined();
    expect(fromB).toBeDefined();
    expect(fromA?.content).toContain('content from A');
    expect(fromB?.content).toContain('content from B');

    await daemon.stop();
  }, 15_000);

  test('convertible inbox drops (.docx/.xlsx/.pptx/.csv/.svg) convert cleanly via private snapshots while unrecognized (.yaml/.env) are refused in place without leaking paths', async () => {
    const { logger, messages } = captureLogger();
    const snapshotDir = path.join(inboxDir, '.snapshots');
    const handler = makeIngestCaptureHandler(engine, { snapshotDir });
    const dispatchedEvents: IngestionEvent[] = [];

    const daemon = new IngestionDaemon({
      engine,
      logger,
      dispatch: captureDispatcher(handler, dispatchedEvents),
    });
    daemons.push(daemon);

    fs.mkdirSync(inboxDir, { recursive: true });
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 50,
      awaitStabilityMs: 100,
      _watchFactory: pollingWatchFactory,
    });
    daemon.register({ source });

    const convertibleDrops: Array<[string, Buffer | string]> = [
      ['proposal.docx', buildSyntheticDocx({ bodyXml: '<w:p><w:r><w:t>Proposal Docx Body</w:t></w:r></w:p>' })],
      ['model.xlsx', buildSyntheticXlsx({
        sheets: [{
          name: 'Summary',
          rowsXml: '<row r="1"><c r="A1" t="inlineStr"><is><t>Org</t></is></c><c r="B1" t="inlineStr"><is><t>Tier</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>acme-example</t></is></c><c r="B2" t="inlineStr"><is><t>pro</t></is></c></row>',
        }],
      })],
      ['slides.pptx', buildSyntheticPptx({
        slides: [{
          id: 1,
          slideXml: '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Slide Deck Summary</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
        }],
      })],
      ['table.csv', 'org,tier\nwidget-co,enterprise\n'],
      ['diagram.svg', '<svg xmlns="http://www.w3.org/2000/svg"><title>Diagram</title><text>Architecture Node</text></svg>'],
    ];
    for (const [name, body] of convertibleDrops) {
      fs.writeFileSync(path.join(inboxDir, name), body);
    }

    const refusedDrops: Array<[string, string]> = [
      ['config.yaml', 'owner: alice-example\n'],
      ['.env', 'SYNTHETIC_SECRET=placeholder\n'],
    ];
    const refusedPaths = refusedDrops.map(([name, body]) => {
      const p = path.join(inboxDir, name);
      fs.writeFileSync(p, body);
      return p;
    });

    const mdPath = path.join(inboxDir, 'note.md');
    const txtPath = path.join(inboxDir, 'memo.txt');
    fs.writeFileSync(mdPath, '# Inbox markdown note\n\nStill works identically.');
    fs.writeFileSync(txtPath, 'Plain text inbox memo body.');

    await daemon.start();
    await waitFor(
      () =>
        dispatchedEvents.length >= 7 &&
        messages.filter((m) => m.level === 'warn' && m.msg.includes('refused unsupported file')).length === refusedPaths.length,
      15000,
    );

    expect(dispatchedEvents).toHaveLength(7);
    const rows = await engine.executeRaw<{ slug: string; compiled_truth: string }>(
      'SELECT slug, compiled_truth FROM pages ORDER BY slug',
    );
    expect(rows).toHaveLength(7);
    for (const row of rows) {
      for (const refusedPath of refusedPaths) {
        expect(row.compiled_truth).not.toContain(refusedPath);
      }
      expect(row.compiled_truth).not.toContain(inboxDir);
      expect(row.compiled_truth).not.toContain('SYNTHETIC_SECRET');
    }
    expect(rows.some((r) => r.compiled_truth.includes('Proposal Docx Body'))).toBe(true);
    expect(rows.some((r) => r.compiled_truth.includes('acme-example'))).toBe(true);
    expect(rows.some((r) => r.compiled_truth.includes('Slide Deck Summary'))).toBe(true);
    expect(rows.some((r) => r.compiled_truth.includes('widget-co'))).toBe(true);
    expect(rows.some((r) => r.compiled_truth.includes('Architecture Node'))).toBe(true);
    expect(rows.some((r) => r.compiled_truth.includes('Still works identically.'))).toBe(true);
    expect(rows.some((r) => r.compiled_truth.includes('Plain text inbox memo body.'))).toBe(true);

    for (const refusedPath of refusedPaths) {
      expect(fs.existsSync(refusedPath)).toBe(true);
    }

    await daemon.stop();
  }, 15_000);
});
