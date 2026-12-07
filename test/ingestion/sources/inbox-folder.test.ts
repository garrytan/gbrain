/**
 * InboxFolderSource tests. Mix of helper-pure tests (no fs / chokidar)
 * and stubbed-chokidar lifecycle tests using tmp dirs for the archive
 * move semantics.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import * as crypto from 'node:crypto';
import {
  createInboxFolderSource,
  __testing,
} from '../../../src/core/ingestion/sources/inbox-folder.ts';
import { IngestionDaemon } from '../../../src/core/ingestion/daemon.ts';
import { writeImmutableSnapshot, readConfinedSnapshot, writePendingDropRecord } from '../../../src/core/ingestion/snapshot-store.ts';
import { IngestionTestHarness } from '../../../src/core/ingestion/test-harness.ts';
import type { FSWatcher } from 'chokidar';

let tmpRoot: string;
let inboxDir: string;

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-inbox-test-'));
  inboxDir = path.join(tmpRoot, 'inbox');
});

afterEach(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

/** Stub with deferred-ready replay (see file-watcher.test.ts for design notes). */
function makeStubWatcher() {
  const emitter = new EventEmitter();
  const closed = { current: false };
  const state = { readyFired: false, errorFired: null as Error | null };
  const stub = {
    on(event: string, handler: (...args: unknown[]) => void) {
      if (event === 'ready' && state.readyFired) {
        queueMicrotask(() => handler());
        return stub;
      }
      if (event === 'error' && state.errorFired) {
        const err = state.errorFired;
        queueMicrotask(() => handler(err));
        return stub;
      }
      emitter.on(event, handler);
      return stub;
    },
    once(event: string, handler: (...args: unknown[]) => void) {
      if (event === 'ready' && state.readyFired) {
        queueMicrotask(() => handler());
        return stub;
      }
      if (event === 'error' && state.errorFired) {
        const err = state.errorFired;
        queueMicrotask(() => handler(err));
        return stub;
      }
      emitter.once(event, handler);
      return stub;
    },
    off(event: string, handler: (...args: unknown[]) => void) { emitter.off(event, handler); return stub; },
    close: async () => { closed.current = true; emitter.removeAllListeners(); },
    getWatched: () => ({ '/': ['watched'] }),
    add: () => {},
    unwatch: () => {},
  } as unknown as FSWatcher;
  return {
    watcher: stub,
    fireAdd: (p: string) => emitter.emit('add', p),
    fireReady: () => { state.readyFired = true; emitter.emit('ready'); },
    closed,
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`waitFor: predicate did not become true within ${timeoutMs}ms`);
}

describe('detectContentType (helper)', () => {
  test('routes markdown to text/markdown', () => {
    expect(__testing.detectContentType('foo.md')).toBe('text/markdown');
    expect(__testing.detectContentType('foo.markdown')).toBe('text/markdown');
    expect(__testing.detectContentType('FOO.MD')).toBe('text/markdown');
  });

  test('routes text to text/plain', () => {
    expect(__testing.detectContentType('note.txt')).toBe('text/plain');
  });

  test('routes html', () => {
    expect(__testing.detectContentType('page.html')).toBe('text/html');
    expect(__testing.detectContentType('page.htm')).toBe('text/html');
  });

  test('routes images to image/*', () => {
    expect(__testing.detectContentType('shot.png')).toBe('image/*');
    expect(__testing.detectContentType('photo.jpeg')).toBe('image/*');
    expect(__testing.detectContentType('anim.gif')).toBe('image/*');
  });

  test('routes audio to audio/*', () => {
    expect(__testing.detectContentType('voice.m4a')).toBe('audio/*');
    expect(__testing.detectContentType('song.mp3')).toBe('audio/*');
  });

  test('routes video to video/*', () => {
    expect(__testing.detectContentType('clip.mp4')).toBe('video/*');
    expect(__testing.detectContentType('movie.mkv')).toBe('video/*');
  });

  test('routes pdf to application/pdf', () => {
    expect(__testing.detectContentType('doc.pdf')).toBe('application/pdf');
  });

  test('routes json to application/json', () => {
    expect(__testing.detectContentType('data.json')).toBe('application/json');
  });

  test('unknown extension routes to unknown', () => {
    expect(__testing.detectContentType('foo.xyz')).toBe('unknown');
    expect(__testing.detectContentType('no-extension')).toBe('unknown');
  });
});

describe('archiveDateFolder (helper)', () => {
  test('formats UTC date as YYYY-MM-DD', () => {
    expect(__testing.archiveDateFolder(new Date('2026-05-20T12:00:00Z'))).toBe('2026-05-20');
    expect(__testing.archiveDateFolder(new Date('2026-01-05T00:00:00Z'))).toBe('2026-01-05');
  });
});

describe('uniqueArchivePath (helper)', () => {
  test('returns the candidate when no collision', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'arch-'));
    const result = __testing.uniqueArchivePath(dir, 'note.md');
    expect(result).toBe(path.join(dir, 'note.md'));
  });

  test('suffixes with -1, -2 on collision', () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'arch-'));
    fs.writeFileSync(path.join(dir, 'note.md'), '');
    fs.writeFileSync(path.join(dir, 'note-1.md'), '');
    const result = __testing.uniqueArchivePath(dir, 'note.md');
    expect(result).toBe(path.join(dir, 'note-2.md'));
  });
});

describe('InboxFolderSource — startup', () => {
  test('requires inboxDir', () => {
    expect(() => createInboxFolderSource({ inboxDir: '' as never })).toThrow(/inboxDir is required/);
  });

  test('creates inbox + archive dirs if missing', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      _watchFactory: () => stub.watcher,
    });
    expect(fs.existsSync(inboxDir)).toBe(false);
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;
    expect(fs.existsSync(inboxDir)).toBe(true);
    expect(fs.existsSync(path.join(inboxDir, '.archived'))).toBe(true);
    await harness.stop();
  });

  test('warns when inbox dir is world-writable', async () => {
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o777 });
    fs.chmodSync(inboxDir, 0o777);
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;
    expect(harness.logs.some((l) => l.level === 'warn' && l.msg.includes('world-writable'))).toBe(true);
    await harness.stop();
  });
});

describe('InboxFolderSource — file ingestion', () => {
  test('text file: read content, emit, archive', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 30,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    const f = path.join(inboxDir, 'capture.md');
    fs.writeFileSync(f, '# captured thought');
    stub.fireAdd(f);

    await waitFor(() => harness.events.length === 1, 1500);
    expect(harness.events[0]?.content_type).toBe('text/markdown');
    expect(harness.events[0]?.content).toBe('# captured thought');
    expect(harness.events[0]?.source_uri).toBe(f);
    // metadata should report it was text
    expect(harness.events[0]?.metadata?.is_text).toBe(true);

    // File should have been archived. Wait for staged publication to land in .archived/,
    // not merely for the original path to leave inboxDir (archive stages via .pending/ first).
    let archived = '';
    await waitFor(() => {
      const candidate = path.join(inboxDir, '.archived', __testing.archiveDateFolder(new Date()), 'capture.md');
      if (!fs.existsSync(f) && fs.existsSync(candidate)) {
        archived = candidate;
        return true;
      }
      return false;
    }, 1500);
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.existsSync(archived)).toBe(true);
    expect(fs.readFileSync(archived, 'utf8')).toBe('# captured thought');
    await harness.stop();
  });

  test('binary media file emits an opaque marker rather than leaking a raw local path', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 30,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    const f = path.join(inboxDir, 'photo.png');
    fs.writeFileSync(f, Buffer.from([0x89, 0x50, 0x4e, 0x47])); // PNG magic
    stub.fireAdd(f);

    await waitFor(() => harness.events.length === 1, 1500);
    expect(harness.events[0]?.content_type).toBe('image/*');
    // Opaque marker — never leaks the local filesystem path into event.content.
    expect(harness.events[0]?.content).toMatch(/^unsupported:image\/\*:[0-9a-f]{16}$/);
    expect(harness.events[0]?.content).not.toContain(f);
    expect(harness.events[0]?.metadata?.is_text).toBe(false);
    await harness.stop();
  });

  test('symlink is rejected and logged', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 30,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    // Create the target outside the inbox.
    const target = path.join(tmpRoot, 'sensitive.md');
    fs.writeFileSync(target, '# secret');
    const link = path.join(inboxDir, 'evil.md');
    fs.symlinkSync(target, link);

    stub.fireAdd(link);
    await new Promise((r) => setTimeout(r, 150));
    expect(harness.events).toHaveLength(0);
    expect(harness.logs.some((l) => l.level === 'warn' && l.msg.includes('rejected symlink'))).toBe(true);
    await harness.stop();
  });

  test('events under .archived are ignored (no re-ingestion loop)', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 30,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    // Simulate chokidar accidentally firing 'add' for an archived path.
    const archivedFile = path.join(inboxDir, '.archived', '2026-05-20', 'old.md');
    fs.mkdirSync(path.dirname(archivedFile), { recursive: true });
    fs.writeFileSync(archivedFile, '# old');
    stub.fireAdd(archivedFile);

    await new Promise((r) => setTimeout(r, 150));
    expect(harness.events).toHaveLength(0);
    await harness.stop();
  });

  test('archiveAfterEmit=false leaves the file in place', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 30,
      archiveAfterEmit: false,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    const f = path.join(inboxDir, 'no-archive.md');
    fs.writeFileSync(f, '# stays');
    stub.fireAdd(f);

    await waitFor(() => harness.events.length === 1, 1500);
    expect(fs.existsSync(f)).toBe(true);
    await harness.stop();
  });

  test('rapid duplicate add events coalesce via debounce', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 50,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    const f = path.join(inboxDir, 'dup.md');
    fs.writeFileSync(f, '# once');
    // Fire 5 rapid 'add' events on the same path before debounce settles.
    for (let i = 0; i < 5; i++) {
      stub.fireAdd(f);
      await new Promise((r) => setTimeout(r, 5));
    }
    await waitFor(() => harness.events.length === 1, 800);
    expect(harness.events).toHaveLength(1);
    await harness.stop();
  });

  test('healthCheck reports ok when watcher is alive', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;
    const h = await harness.healthCheck();
    expect(h.status).toBe('ok');
    await harness.stop();
  });

  test('unrecognized extensions (.yaml/.xml/.env/no-extension) are refused in place with sidecar reasons and never emit raw paths', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 20,
      writeRejectedReason: true,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    const cases: Array<[string, Buffer | string]> = [
      ['config.yaml', 'owner: alice-example\n'],
      ['feed.xml', '<root><item>ok</item></root>'],
      ['.env', 'SYNTHETIC_TOKEN=placeholder-value\n'],
      ['plain-note', 'extensionless body'],
    ];

    const files = cases.map(([name, body]) => {
      const f = path.join(inboxDir, name);
      fs.writeFileSync(f, body);
      stub.fireAdd(f);
      return f;
    });

    await waitFor(
      () => harness.logs.filter((l) => l.level === 'warn' && l.msg.includes('refused unsupported file')).length === files.length,
      2000,
    );

    expect(harness.events).toHaveLength(0);
    for (const f of files) {
      expect(fs.existsSync(f)).toBe(true);
    }
    // Sidecar reasons are written under .rejected/
    const rejectedDir = path.join(inboxDir, '.rejected');
    expect(fs.existsSync(path.join(rejectedDir, 'config.yaml.reason.txt'))).toBe(true);
    await harness.stop();
  });

  test('convertible documents (.docx/.xlsx/.pptx/.csv/.tsv/.svg) write private 0600 snapshots under .snapshots/ and never emit raw paths', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 20,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    const zipMagic = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const cases: Array<[string, Buffer | string, import('../../../src/core/ingestion/types.ts').IngestionContentType]> = [
      ['report.docx', zipMagic, 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      ['budget.xlsx', zipMagic, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
      ['deck.pptx', zipMagic, 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
      ['metrics.csv', 'company,arr\nacme-example,1000\n', 'text/csv'],
      ['scores.tsv', 'company\tarr\nacme-example\t1000\n', 'text/tab-separated-values'],
      ['diagram.svg', '<svg xmlns="http://www.w3.org/2000/svg"><title>Flow</title></svg>', 'image/svg+xml'],
    ];

    for (const [name, body] of cases) {
      const f = path.join(inboxDir, name);
      fs.writeFileSync(f, body);
      stub.fireAdd(f);
    }

    await waitFor(() => harness.events.length === cases.length, 3000);

    const snapshotDir = path.join(inboxDir, '.snapshots');
    expect(fs.statSync(snapshotDir).mode & 0o777).toBe(0o700);

    for (const [name, , expectedMime] of cases) {
      const ev = harness.events.find((e) => e.metadata?.original_filename === name);
      expect(ev).toBeDefined();
      expect(ev!.content_type).toBe(expectedMime);
      expect(ev!.content).toMatch(/^snapshot:sha256:[0-9a-f]{64}$/);
      expect(ev!.content).not.toContain(inboxDir);
      const sha = String(ev!.metadata?.snapshot_sha256 ?? '');
      expect(sha).toMatch(/^[0-9a-f]{64}$/);
      const snapPath = path.join(snapshotDir, sha);
      expect(fs.existsSync(snapPath)).toBe(true);
      expect(fs.statSync(snapPath).mode & 0o777).toBe(0o600);
    }
    await harness.stop();
  });

  test('ack-before-archive keeps the file in place on dispatch failure and recovers on retry', async () => {
    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 20,
      _watchFactory: () => stub.watcher,
    });

    let shouldFail = true;
    const emitted: unknown[] = [];
    const logs: Array<{ level: string; msg: string }> = [];
    const ac = new AbortController();
    const ctx = {
      engine: null as never,
      config: {},
      emit: () => {},
      emitWithAck: async (ev: unknown) => {
        if (shouldFail) throw new Error('downstream dispatch failed');
        emitted.push(ev);
        return { accepted: true };
      },
      abortSignal: ac.signal,
      logger: {
        info: (msg: string) => { logs.push({ level: 'info', msg }); },
        warn: (msg: string) => { logs.push({ level: 'warn', msg }); },
        error: (msg: string) => { logs.push({ level: 'error', msg }); },
      },
    };

    const startPromise = source.start(ctx);
    stub.fireReady();
    await startPromise;

    const f = path.join(inboxDir, 'retry-me.csv');
    fs.writeFileSync(f, 'col\nval\n');
    stub.fireAdd(f);

    await waitFor(
      () => logs.some((l) => l.level === 'error' && l.msg.includes('dispatch failed')),
      2000,
    );
    // File MUST NOT have been archived because emitWithAck rejected.
    expect(fs.existsSync(f)).toBe(true);
    expect(emitted).toHaveLength(0);
    // Pending marker remains on disk for recovery.
    const pendingDir = path.join(inboxDir, '.pending');
    expect(fs.readdirSync(pendingDir).filter((n) => n.endsWith('.json')).length).toBe(1);

    // Now simulate restart recovery with a succeeding dispatcher.
    await source.stop();
    shouldFail = false;

    const stub2 = makeStubWatcher();
    const source2 = createInboxFolderSource({
      inboxDir,
      debounceMs: 20,
      _watchFactory: () => stub2.watcher,
    });
    const start2 = source2.start(ctx);
    stub2.fireReady();
    await start2;

    await waitFor(() => emitted.length === 1, 2000);
    // After successful ack, the file is archived and .pending/ is cleared (archive stages
    // via .pending/ before publishing to .archived/ and removing the .pending/*.json record).
    await waitFor(
      () => !fs.existsSync(f) && fs.readdirSync(pendingDir).filter((n) => n.endsWith('.json')).length === 0,
      2000,
    );
    expect(fs.existsSync(f)).toBe(false);
    expect(fs.readdirSync(pendingDir).filter((n) => n.endsWith('.json')).length).toBe(0);
    await source2.stop();
  });

  test('forged .pending record pointing outside inboxDir is dropped on startup reconcile without moving or emitting', async () => {
    const outsideFile = path.join(tmpRoot, 'outside-photo.png');
    fs.writeFileSync(outsideFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const pendingDir = path.join(inboxDir, '.pending');
    await writePendingDropRecord(pendingDir, {
      key: '1'.repeat(24),
      originalPath: outsideFile,
      filename: 'outside-photo.png',
      contentHash: 'a'.repeat(64),
      createdAt: new Date().toISOString(),
    });

    const stub = makeStubWatcher();
    const source = createInboxFolderSource({
      inboxDir,
      debounceMs: 20,
      _watchFactory: () => stub.watcher,
    });
    const harness = new IngestionTestHarness();
    const startPromise = harness.run(source);
    stub.fireReady();
    await startPromise;

    await waitFor(
      () => harness.logs.some((l) => l.level === 'warn' && l.msg.includes('escapes inbox root')),
      1500,
    );
    expect(harness.events).toHaveLength(0);
    expect(fs.existsSync(outsideFile)).toBe(true);
    expect(fs.readdirSync(pendingDir).filter((n) => n.endsWith('.json'))).toHaveLength(0);
    await harness.stop();
  });

  test('writeImmutableSnapshot atomically writes and self-heals a crash-leftover corrupted snapshot', async () => {
    const snapDir = path.join(inboxDir, '.snapshots');
    const body = Buffer.from('col1,col2\nval1,val2\n', 'utf8');
    const sha = crypto.createHash('sha256').update(body).digest('hex');
    fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(snapDir, sha), 'partial');

    const res = await writeImmutableSnapshot(snapDir, body, sha);
    expect(res.sha256).toBe(sha);
    const verified = await readConfinedSnapshot(snapDir, sha);
    expect(Buffer.compare(verified, body)).toBe(0);
  });

  test('IngestionDaemon emitWithAck unmarks dedup on rate_limited and dispatch_failed so retries dispatch instead of returning dedup_hit', async () => {
    let nowMs = 1_000_000;
    let failNext = false;
    const dispatched: string[] = [];
    const daemon = new IngestionDaemon({
      engine: null as never,
      logger: { info() {}, warn() {}, error() {} },
      rateLimit: { capacity: 1, windowMs: 60_000 },
      _now: () => nowMs,
      dispatch: async (ev) => {
        if (failNext) {
          failNext = false;
          return { kind: 'failed', error: 'transient queue error' };
        }
        dispatched.push(ev.content);
        return { kind: 'queued', jobId: dispatched.length };
      },
    });

    let capturedCtx: any;
    daemon.register({
      source: {
        id: 'ack-test',
        kind: 'inbox-folder',
        async start(ctx) { capturedCtx = ctx; },
        async stop() {},
        async healthCheck() { return { status: 'ok' }; },
      },
    });
    await daemon.start();

    const makeEv = (text: string) => ({
      source_id: 'ack-test',
      source_kind: 'inbox-folder',
      source_uri: `/inbox/${text}.md`,
      received_at: new Date(nowMs).toISOString(),
      content_type: 'text/markdown' as const,
      content: text,
      content_hash: crypto.createHash('sha256').update(text).digest('hex'),
      untrusted_payload: false,
    });

    expect(await capturedCtx.emitWithAck(makeEv('first'))).toEqual({ accepted: true });
    expect(dispatched).toEqual(['first']);

    expect(await capturedCtx.emitWithAck(makeEv('second'))).toEqual({ accepted: false, reason: 'rate_limited' });

    nowMs += 61_000;
    expect(await capturedCtx.emitWithAck(makeEv('second'))).toEqual({ accepted: true });
    expect(dispatched).toEqual(['first', 'second']);

    nowMs += 61_000;
    failNext = true;
    expect(await capturedCtx.emitWithAck(makeEv('third'))).toEqual({ accepted: false, reason: 'dispatch_failed' });
    nowMs += 61_000;
    expect(await capturedCtx.emitWithAck(makeEv('third'))).toEqual({ accepted: true });
    expect(dispatched).toEqual(['first', 'second', 'third']);

    nowMs += 61_000;
    expect(await capturedCtx.emitWithAck(makeEv('third'))).toEqual({ accepted: true, reason: 'dedup_hit' });
    expect(dispatched).toEqual(['first', 'second', 'third']);

    await daemon.stop();
  });
});
