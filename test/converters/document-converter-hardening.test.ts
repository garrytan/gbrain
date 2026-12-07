import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCapture } from '../../src/commands/capture.ts';
import { admitConvertedDocumentFile } from '../../src/commands/import-admission.ts';
import { mergeConvertibleDocuments } from '../../src/commands/import-document.ts';
import { defaultDocumentConverterRegistry } from '../../src/core/converters/index.ts';
import { decodeGuardedIsobmffImage } from '../../src/core/converters/guards/image-guard.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { activatePersistence } from '../../src/core/persistence/activation.ts';
import { submitPageMutation } from '../../src/core/persistence/page-mutations.ts';
import type { OperationContext } from '../../src/core/operations.ts';
import {
  listPendingDropRecords,
  readAnchoredRegularFile,
  removePendingDropRecord,
  writeImmutableSnapshot,
} from '../../src/core/ingestion/snapshot-store.ts';
import { createInboxFolderSource, type InboxFolderSourceOpts } from '../../src/core/ingestion/sources/inbox-folder.ts';
import { IngestionDaemon } from '../../src/core/ingestion/daemon.ts';
import type { IngestionEvent } from '../../src/core/ingestion/types.ts';
import { makeIngestCaptureHandler } from '../../src/core/minions/handlers/ingest-capture.ts';
import type { MinionJobContext } from '../../src/core/minions/types.ts';
import {
  buildSyntheticDocx,
  buildSyntheticZip,
} from '../helpers/synthetic-documents.ts';
import { withEnv } from '../helpers/with-env.ts';

function makeStubWatcher() {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let readyFired = false;
  const watcher = {
    on(event: string, listener: (...args: unknown[]) => void) {
      const arr = listeners.get(event) ?? [];
      arr.push(listener);
      listeners.set(event, arr);
      if (event === 'ready' && readyFired) queueMicrotask(() => listener());
      return watcher;
    },
    once(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'ready' && readyFired) {
        queueMicrotask(() => listener());
        return watcher;
      }
      const wrapper = (...args: unknown[]) => {
        const arr = listeners.get(event) ?? [];
        listeners.set(event, arr.filter((fn) => fn !== wrapper));
        listener(...args);
      };
      return watcher.on(event, wrapper);
    },
    async close() {},
  } as unknown as ReturnType<NonNullable<InboxFolderSourceOpts['_watchFactory']>>;
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of listeners.get(event) ?? []) fn(...args);
  };
  return {
    watcher,
    fireReady: () => {
      readyFired = true;
      emit('ready');
    },
    fireAdd: (p: string) => emit('add', p),
  };
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

describe('document converter & ingestion hardening regressions (GST-5463)', () => {
  // #1: --convert-documents honors .gitignore and --include-gitignored
  test('#1 mergeConvertibleDocuments excludes .gitignore files unless includeGitignored is true', () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-doc-gitignore-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: repo });
      fs.writeFileSync(path.join(repo, '.gitignore'), 'private/\n*.secret.csv\n');
      fs.mkdirSync(path.join(repo, 'private'), { recursive: true });
      fs.mkdirSync(path.join(repo, 'public'), { recursive: true });
      const ignoredCsv = path.join(repo, 'private', 'payroll.csv');
      const ignoredRootCsv = path.join(repo, 'notes.secret.csv');
      const visibleCsv = path.join(repo, 'public', 'metrics.csv');
      fs.writeFileSync(ignoredCsv, 'name,val\nalice-example,1\n');
      fs.writeFileSync(ignoredRootCsv, 'k,v\na,b\n');
      fs.writeFileSync(visibleCsv, 'company,arr\nacme-example,100\n');

      const respected = (mergeConvertibleDocuments as (...args: unknown[]) => string[])([], repo, false, true, undefined, false);
      expect(respected).toContain(visibleCsv);
      expect(respected).not.toContain(ignoredCsv);
      expect(respected).not.toContain(ignoredRootCsv);

      const included = (mergeConvertibleDocuments as (...args: unknown[]) => string[])([], repo, false, true, undefined, true);
      expect(included).toContain(visibleCsv);
      expect(included).toContain(ignoredCsv);
      expect(included).toContain(ignoredRootCsv);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  // #3: .pending/ key validation & filename binding
  test('#3 pending drop store rejects traversal keys and ignores filename-mismatched JSON keys', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-pending-key-'));
    try {
      const pendingDir = path.join(tmp, '.pending');
      fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
      const outsideJson = path.join(tmp, 'keep-me.json');
      fs.writeFileSync(outsideJson, '{"precious":true}\n');

      await expect(removePendingDropRecord(pendingDir, '../keep-me')).rejects.toThrow();
      expect(fs.existsSync(outsideJson)).toBe(true);

      const validKey = 'a'.repeat(24);
      fs.writeFileSync(
        path.join(pendingDir, validKey + '.json'),
        JSON.stringify({
          key: '../keep-me',
          originalPath: path.join(tmp, 'drop.csv'),
          filename: 'drop.csv',
          contentHash: 'b'.repeat(64),
          createdAt: new Date().toISOString(),
        }),
      );
      const listed = await listPendingDropRecords(pendingDir);
      expect(listed).toHaveLength(0);
      expect(fs.existsSync(outsideJson)).toBe(true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #4: readAnchoredRegularFile returns fd identity and rejects escaped/symlinked ancestors
  test('#4 readAnchoredRegularFile rejects symlinked ancestors and exposes fd dev/ino identity', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-anchor-fd-'));
    try {
      const inbox = path.join(tmp, 'inbox');
      const outside = path.join(tmp, 'outside');
      fs.mkdirSync(inbox, { recursive: true });
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'secret.csv'), 'a,b\n1,2\n');
      fs.symlinkSync(outside, path.join(inbox, 'linkdir'));

      await expect(
        readAnchoredRegularFile(inbox, path.join(inbox, 'linkdir', 'secret.csv')),
      ).rejects.toThrow();

      const okFile = path.join(inbox, 'valid.csv');
      fs.writeFileSync(okFile, 'a,b\n1,2\n');
      const read = await readAnchoredRegularFile(inbox, okFile);
      expect(typeof (read as { dev?: number }).dev).toBe('number');
      expect(typeof (read as { ino?: number }).ino).toBe('number');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #7: DOCX hyperlink expansion bounded BEFORE parts.join
  test('#7 DocxConverter bounds repeated long hyperlink target expansion before materializing full paragraph', async () => {
    const longUrl = 'https://example.com/' + 'a'.repeat(2000);
    const linksXml = Array.from({ length: 120 }, (_, i) =>
      '<w:hyperlink r:id="rId1"><w:r><w:t>L' + i + '</w:t></w:r></w:hyperlink> ',
    ).join('');
    const docx = buildSyntheticDocx({
      title: 'Hyperlink Bomb',
      bodyXml: '<w:p>' + linksXml + '</w:p>',
      relsXml: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="' + longUrl + '" TargetMode="External"/></Relationships>',
    });

    const { result } = await defaultDocumentConverterRegistry.convertAndSerialize(
      docx,
      { filename: 'links.docx' },
      { maxOutputBytes: 4096 },
    );
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe('output_byte_limit');
    expect(Buffer.byteLength(result.markdown, 'utf8')).toBeLessThanOrEqual(4096 + 256);
  });

  // #14: DOCX traverses <w:sdt>/<w:sdtContent> content controls
  test('#14 DocxConverter renders text inside block and inline w:sdt / w:sdtContent controls', async () => {
    const docx = buildSyntheticDocx({
      title: 'Approval Form',
      bodyXml: [
        '<w:sdt><w:sdtPr><w:alias w:val="Status"/></w:sdtPr><w:sdtContent><w:p><w:r><w:t>Approved</w:t></w:r></w:p></w:sdtContent></w:sdt>',
        '<w:p><w:r><w:t>Reviewer: </w:t></w:r><w:sdt><w:sdtContent><w:r><w:t>alice-example</w:t></w:r></w:sdtContent></w:sdt></w:p>',
      ].join(''),
    });

    const { result } = await defaultDocumentConverterRegistry.convertAndSerialize(docx, {
      filename: 'approval-form.docx',
    });
    expect(result.markdown).toContain('Approved');
    expect(result.markdown).toContain('alice-example');
    expect(result.markdown).not.toContain('Empty Word document');
  });

  // #15a: XLSX preserves uncached formula cells
  test('#15a XlsxConverter renders formula text when cached <v> value is absent', async () => {
    const sheetXml = '<?xml version="1.0" encoding="UTF-8"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Total</t></is></c><c r="B1"><f>SUM(1,2)</f></c></row></sheetData>'
      + '</worksheet>';
    const xlsx = buildSyntheticZip([
      {
        name: 'xl/workbook.xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Totals" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    ]);

    const { result } = await defaultDocumentConverterRegistry.convertAndSerialize(xlsx, {
      filename: 'formulas.xlsx',
    });
    expect(result.markdown).toContain('Totals');
    expect(result.markdown).toContain('=SUM(1,2)');
  });

  // #15b: XLSX high-row-count sheet (>250k XML nodes) truncates at maxRowsPerSheet instead of refusing xml_node_limit
  test('#15b XlsxConverter truncates a 30k-row sheet (>250k XML nodes) cleanly at maxRowsPerSheet', async () => {
    const rows: string[] = [];
    for (let r = 1; r <= 30_000; r++) {
      rows.push('<row r="' + r + '"><c r="A' + r + '"><v>' + r + '</v></c><c r="B' + r + '"><v>' + (r + 1) + '</v></c><c r="C' + r + '"><v>' + (r + 2) + '</v></c><c r="D' + r + '"><v>' + (r + 3) + '</v></c></row>');
    }
    const sheetXml = '<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>' + rows.join('') + '</sheetData></worksheet>';
    const xlsx = buildSyntheticZip([
      {
        name: 'xl/workbook.xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="BigData" sheetId="1" r:id="rId1"/></sheets></workbook>',
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      },
      { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
    ]);

    const { result } = await defaultDocumentConverterRegistry.convertAndSerialize(
      xlsx,
      { filename: 'big.xlsx' },
      { maxRowsPerSheet: 20 },
    );
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toContain('max_rows');
    expect(result.markdown).toContain('BigData');
  });

  // #9: Pending recovery replays immutable snapshot even when original inbox file vanished
  test('#9 InboxFolderSource startup recovery replays immutable snapshot when original vanished', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-inbox-replay-'));
    try {
      const inboxDir = path.join(tmp, 'inbox');
      fs.mkdirSync(inboxDir, { recursive: true });
      const stub1 = makeStubWatcher();
      const source1 = createInboxFolderSource({
        inboxDir,
        debounceMs: 10,
        _watchFactory: () => stub1.watcher,
      });

      const failedLogs: string[] = [];
      const ac1 = new AbortController();
      const start1 = source1.start({
        engine: null as never,
        config: {},
        emit: () => {},
        emitWithAck: async () => ({ accepted: false, reason: 'dispatch_failed' }),
        abortSignal: ac1.signal,
        logger: {
          info() {},
          warn(m) { failedLogs.push(m); },
          error(m) { failedLogs.push(m); },
        },
      });
      stub1.fireReady();
      await start1;

      const fileA = path.join(inboxDir, 'vanished.csv');
      const v1Bytes = Buffer.from('col\noriginal-v1\n', 'utf8');
      const v1Sha = createHash('sha256').update(v1Bytes).digest('hex');
      fs.writeFileSync(fileA, v1Bytes);
      stub1.fireAdd(fileA);

      await waitFor(() => failedLogs.some((m) => m.includes('not acknowledged')), 2000);
      await source1.stop();

      fs.unlinkSync(fileA);

      const replayed: IngestionEvent[] = [];
      const stub2 = makeStubWatcher();
      const source2 = createInboxFolderSource({
        inboxDir,
        debounceMs: 10,
        _watchFactory: () => stub2.watcher,
      });
      const ac2 = new AbortController();
      const start2 = source2.start({
        engine: null as never,
        config: {},
        emit: () => {},
        emitWithAck: async (ev) => {
          replayed.push(ev);
          return { accepted: true };
        },
        abortSignal: ac2.signal,
        logger: { info() {}, warn() {}, error() {} },
      });
      stub2.fireReady();
      await start2;

      await waitFor(() => replayed.length === 1, 2000);
      expect(replayed[0]!.metadata?.snapshot_sha256).toBe(v1Sha);
      expect(replayed[0]!.content).toBe('snapshot:sha256:' + v1Sha);
      await source2.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #10: Concurrent in-flight dedup hit awaits first dispatch outcome
  test('#10 IngestionDaemon awaits in-flight dispatch instead of acknowledging concurrent duplicate prematurely', async () => {
    let releaseDispatch!: (outcome: { kind: 'failed'; error: string } | { kind: 'queued'; jobId: number }) => void;
    let dispatchStarted!: () => void;
    const startedPromise = new Promise<void>((r) => { dispatchStarted = r; });

    const daemon = new IngestionDaemon({
      engine: null as never,
      logger: { info() {}, warn() {}, error() {} },
      dispatch: async () => {
        dispatchStarted();
        return new Promise((resolve) => {
          releaseDispatch = resolve;
        });
      },
    });

    let sourceCtx!: Parameters<Parameters<IngestionDaemon['register']>[0]['source']['start']>[0];
    daemon.register({
      source: {
        id: 'inflight-test',
        kind: 'inbox-folder',
        async start(ctx) { sourceCtx = ctx; },
        async stop() {},
        async healthCheck() { return { status: 'ok' }; },
      },
    });
    await daemon.start();

    const ev: IngestionEvent = {
      source_id: 'inflight-test',
      source_kind: 'inbox-folder',
      source_uri: '/tmp/drop.csv',
      received_at: new Date().toISOString(),
      content_type: 'text/csv',
      content: 'snapshot:sha256:' + 'c'.repeat(64),
      content_hash: 'd'.repeat(64),
      untrusted_payload: false,
    };

    const p1 = sourceCtx.emitWithAck!(ev);
    await startedPromise;

    let secondResolvedEarly = false;
    const p2 = sourceCtx.emitWithAck!(ev).then((res) => {
      secondResolvedEarly = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 30));
    expect(secondResolvedEarly).toBe(false);

    releaseDispatch({ kind: 'failed', error: 'queue unavailable' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.accepted).toBe(false);
    expect(r2.accepted).toBe(false);
    await daemon.stop();
  });

  // #11: Post-ack archive race does not archive a replacement file written mid-dispatch
  test('#11 InboxFolderSource does not archive a replacement written while dispatch ack is pending', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-inbox-race-'));
    try {
      const inboxDir = path.join(tmp, 'inbox');
      fs.mkdirSync(inboxDir, { recursive: true });
      const stub = makeStubWatcher();
      const source = createInboxFolderSource({
        inboxDir,
        debounceMs: 10,
        _watchFactory: () => stub.watcher,
      });

      const emitted: IngestionEvent[] = [];
      let releaseFirstAck!: () => void;
      let firstInFlight!: () => void;
      const firstInFlightPromise = new Promise<void>((r) => { firstInFlight = r; });

      const ac = new AbortController();
      const startP = source.start({
        engine: null as never,
        config: {},
        emit: () => {},
        emitWithAck: async (ev) => {
          emitted.push(ev);
          if (emitted.length === 1) {
            firstInFlight();
            await new Promise<void>((r) => { releaseFirstAck = r; });
          }
          return { accepted: true };
        },
        abortSignal: ac.signal,
        logger: { info() {}, warn() {}, error() {} },
      });
      stub.fireReady();
      await startP;

      const dropPath = path.join(inboxDir, 'live.csv');
      const v1 = 'k,v\nv1,1\n';
      const v2 = 'k,v\nv2-must-not-be-lost,2\n';
      const v2Sha = createHash('sha256').update(v2).digest('hex');
      fs.writeFileSync(dropPath, v1);
      stub.fireAdd(dropPath);

      await firstInFlightPromise;
      const tmpReplace = path.join(tmp, 'replace.csv');
      fs.writeFileSync(tmpReplace, v2);
      fs.renameSync(tmpReplace, dropPath);

      releaseFirstAck();

      await waitFor(() => emitted.some((e) => e.metadata?.snapshot_sha256 === v2Sha), 3000);
      expect(emitted.length).toBeGreaterThanOrEqual(2);
      await source.stop();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // #12: Killable isolated subprocess path for compiled binaries (real decode + SIGKILL timeout)
  test('#12 decodeGuardedIsobmffImage subprocess path decodes HEIC/AVIF and kills slow decodes at timeoutMs', async () => {
    const tinyHeic = fs.readFileSync(path.join(process.cwd(), 'test/fixtures/images/tiny.heic'));
    const tinyAvif = fs.readFileSync(path.join(process.cwd(), 'test/fixtures/images/tiny.avif'));

    const heicRes = await decodeGuardedIsobmffImage('.heic', tinyHeic, {
      timeoutMs: 10_000,
      _subprocess: { force: true },
    });
    expect(heicRes.mime).toBe('image/png');
    expect(heicRes.width).toBeGreaterThan(0);
    expect(heicRes.height).toBeGreaterThan(0);

    const avifRes = await decodeGuardedIsobmffImage('.avif', tinyAvif, {
      timeoutMs: 10_000,
      _subprocess: { force: true },
    });
    expect(avifRes.mime).toBe('image/png');
    expect(avifRes.width).toBeGreaterThan(0);

    const t0 = Date.now();
    await expect(
      decodeGuardedIsobmffImage('.heic', tinyHeic, {
        timeoutMs: 150,
        _subprocess: { force: true, testDelayMs: 5000 },
      }),
    ).rejects.toMatchObject({
      code: 'document_limit_exceeded',
      docReason: 'image_decode_timeout',
    });
    expect(Date.now() - t0).toBeLessThan(3000);

    // Real bun --compile binary test: prove compiled binary ($bunfs) spawns itself with
    // GBRAIN_INTERNAL_IMAGE_DECODE=1, decodes tiny.heic, AND enforces timeoutMs via SIGKILL!
    const compileTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-compiled-img-'));
    try {
      const entryTs = path.join(compileTmp, 'entry.ts');
      const outBin = path.join(compileTmp, 'img-bin');
      const repoRoot = process.cwd();
      fs.writeFileSync(
        entryTs,
        [
          "import { readFileSync } from 'node:fs';",
          `import { runImageDecodeSubprocess } from ${JSON.stringify(path.join(repoRoot, 'src/core/converters/guards/image-decode-worker.ts'))};`,
          `import { decodeGuardedIsobmffImage } from ${JSON.stringify(path.join(repoRoot, 'src/core/converters/guards/image-guard.ts'))};`,
          "if (process.env.GBRAIN_INTERNAL_IMAGE_DECODE === '1') {",
          '  const keep = setInterval(() => {}, 60_000);',
          '  await runImageDecodeSubprocess();',
          '  clearInterval(keep);',
          '  process.exit(0);',
          '}',
          'const buf = readFileSync(process.argv[2]!);',
          'const okRes = await decodeGuardedIsobmffImage(".heic", buf, { timeoutMs: 10_000 });',
          'let timedOutCode = "";',
          'try {',
          '  await decodeGuardedIsobmffImage(".heic", buf, { timeoutMs: 120, _subprocess: { testDelayMs: 5000 } });',
          '} catch (err) {',
          '  timedOutCode = (err as { docReason?: string }).docReason ?? "";',
          '}',
          'console.log(JSON.stringify({ ok: okRes.width > 0 && okRes.height > 0, width: okRes.width, timedOutCode }));',
        ].join('\n'),
      );
      execFileSync(process.execPath, ['build', '--compile', '--no-compile-autoload-bunfig', '--outfile', outBin, entryTs], {
        cwd: repoRoot,
        stdio: 'pipe',
      });
      const stdout = execFileSync(outBin, [path.join(repoRoot, 'test/fixtures/images/tiny.heic')], {
        cwd: compileTmp,
        encoding: 'utf8',
      }).trim();
      const parsed = JSON.parse(stdout) as { ok: boolean; width: number; timedOutCode: string };
      expect(parsed.ok).toBe(true);
      expect(parsed.width).toBeGreaterThan(0);
      expect(parsed.timedOutCode).toBe('image_decode_timeout');
    } finally {
      fs.rmSync(compileTmp, { recursive: true, force: true });
    }
  }, 45_000);
});

describe('database-backed hardening regressions (#2, #5, #6, #8, #13)', () => {
  let engine: PGLiteEngine;
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-doc-hardening-db-'));
    engine = new PGLiteEngine();
    await engine.connect({ database_path: path.join(tmpRoot, 'pglite') });
    await engine.initSchema();
  }, 30_000);

  afterAll(async () => {
    await engine.disconnect();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }, 30_000);

  // #5: Basename collision across distinct single-file paths + null filename refused
  test('#5 single-file import refuses basename collision from a different path and refuses null filename ownership', async () => {
    const dirA = path.join(tmpRoot, 'team-a');
    const dirB = path.join(tmpRoot, 'team-b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const fileA = path.join(dirA, 'report.csv');
    const fileB = path.join(dirB, 'report.csv');
    fs.writeFileSync(fileA, 'team,val\nteam-a,10\n');
    fs.writeFileSync(fileB, 'team,val\nteam-b,20\n');

    const resA = await admitConvertedDocumentFile(engine, fileA, 'report.csv', { noEmbed: true });
    expect(resA.status).toBe('imported');
    expect(resA.slug).toBe('report-csv');

    await expect(
      admitConvertedDocumentFile(engine, fileB, 'report.csv', { noEmbed: true }),
    ).rejects.toMatchObject({ code: 'slug_conflict' });

    fs.writeFileSync(fileA, 'team,val\nteam-a,15\n');
    const resA2 = await admitConvertedDocumentFile(engine, fileA, 'report.csv', { noEmbed: true });
    expect(resA2.status).toBe('imported');

    const stored = await engine.getPage('report-csv', { sourceId: 'default' });
    expect(stored?.compiled_truth).toContain('team-a');
    expect(stored?.compiled_truth).not.toContain('team-b');
  });

  // #6: Unmanaged transactional CAS expectedBaseRevision catches concurrent creation
  test('#6 unmanaged document admission enforces expectedBaseRevision on concurrent create', async () => {
    const csvPath = path.join(tmpRoot, 'cas-create.csv');
    fs.writeFileSync(csvPath, 'a,b\n1,2\n');

    let injected = false;
    const origGetPage = engine.getPage.bind(engine);
    engine.getPage = async (slug, opts) => {
      const res = await origGetPage(slug, opts);
      if (!injected && slug === 'cas-create-csv') {
        injected = true;
        await engine.putPage('cas-create-csv', {
          title: 'Concurrent Note',
          type: 'note',
          compiled_truth: 'Do not clobber me',
          timeline: '',
          frontmatter: { title: 'Concurrent Note', type: 'note' },
          content_hash: createHash('sha256').update('Do not clobber me').digest('hex'),
        }, { sourceId: 'default' });
      }
      return res;
    };

    try {
      await expect(
        admitConvertedDocumentFile(engine, csvPath, 'cas-create.csv', { noEmbed: true }),
      ).rejects.toThrow(/revision|conflict/i);
    } finally {
      delete (engine as unknown as Record<string, unknown>).getPage;
    }

    const survivor = await engine.getPage('cas-create-csv', { sourceId: 'default' });
    expect(survivor?.compiled_truth).toBe('Do not clobber me');
  });

  // #8: Production makeIngestCaptureHandler(engine) with NO handlerOpts resolves configured ingestion.inbox_dir
  test('#8 makeIngestCaptureHandler(engine) without opts resolves configured ingestion.inbox_dir and snapshot_subdir', async () => {
    const customInbox = path.join(tmpRoot, 'custom-inbox');
    const customSnapDir = path.join(customInbox, '.custom-snaps');
    const csvBytes = Buffer.from('col,val\ncustom-dir,42\n', 'utf8');
    const sha = createHash('sha256').update(csvBytes).digest('hex');
    await writeImmutableSnapshot(customSnapDir, csvBytes, sha);

    await engine.setConfig('ingestion.inbox_dir', customInbox);
    await engine.setConfig('ingestion.snapshot_subdir', '.custom-snaps');
    try {
      const handler = makeIngestCaptureHandler(engine);
      const ev: IngestionEvent = {
        source_id: 'inbox-folder',
        source_kind: 'inbox-folder',
        source_uri: path.join(customInbox, 'metrics.csv'),
        received_at: new Date().toISOString(),
        content_type: 'text/csv',
        content: 'snapshot:sha256:' + sha,
        content_hash: sha,
        untrusted_payload: false,
        metadata: {
          original_filename: 'metrics.csv',
          snapshot_sha256: sha,
          is_text: false,
        },
      };
      const job: MinionJobContext = {
        id: 1,
        name: 'ingest_capture',
        data: { event: ev, slug: 'inbox/custom-dir-csv', sourceId: 'default' },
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
      const out = await handler(job);
      expect(out.status).toBe('imported');
      const page = await engine.getPage('inbox/custom-dir-csv', { sourceId: 'default' });
      expect(page?.compiled_truth).toContain('custom-dir');
    } finally {
      await engine.setConfig('ingestion.inbox_dir', '');
      await engine.setConfig('ingestion.snapshot_subdir', '');
    }
  });

  // #13: runCapture(null, ..., { getEngine }) reads ingestion.zip_max_ratio on local brains
  test('#13 runCapture resolves ingestion.zip_max_ratio via lazy getEngine on local brains', async () => {
    // >1 MiB deflated DOCX with ~80-150x compression ratio: passes default 200x,
    // MUST refuse when local brain sets stricter ingestion.zip_max_ratio = '10'!
    const repeated = 'A'.repeat(1_200_000);
    const docx = buildSyntheticZip([
      {
        name: '[Content_Types].xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      },
      {
        name: 'word/document.xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>' + repeated + '</w:t></w:r></w:p></w:body></w:document>',
        method: 8,
      },
    ]);
    const docxPath = path.join(tmpRoot, 'ratio-test.docx');
    fs.writeFileSync(docxPath, docx);

    await engine.setConfig('ingestion.zip_max_ratio', '10');
    const fakeHome = path.join(tmpRoot, 'capture-home');
    fs.mkdirSync(fakeHome, { recursive: true });
    let capturedOut = '';
    const origLog = console.log;
    const origErr = console.error;
    console.log = (...a: unknown[]) => { capturedOut += a.join(' ') + '\n'; };
    console.error = (...a: unknown[]) => { capturedOut += a.join(' ') + '\n'; };
    try {
      await withEnv({ GBRAIN_HOME: fakeHome }, async () => {
        await runCapture(null, ['--file', docxPath, '--json'], {
          getEngine: async () => engine,
        });
      });
      expect(capturedOut).toMatch(/zip_member_ratio_limit|zip_aggregate_ratio_limit|document_limit_exceeded|compression ratio/i);

      // Also verify thin-client config NEVER invokes getEngine during capture conversion.
      let thinGetEngineCalled = false;
      const thinHome = path.join(tmpRoot, 'thin-home');
      fs.mkdirSync(path.join(thinHome, '.gbrain'), { recursive: true });
      fs.writeFileSync(
        path.join(thinHome, '.gbrain', 'config.json'),
        JSON.stringify({
          engine: 'pglite',
          remote_mcp: {
            issuer_url: 'https://example.com',
            mcp_url: 'https://example.com/mcp',
            oauth_client_id: 'test-client',
          },
        }),
      );
      const smallCsv = path.join(tmpRoot, 'thin.csv');
      fs.writeFileSync(smallCsv, 'a,b\n1,2\n');
      await withEnv({ GBRAIN_HOME: thinHome }, async () => {
        try {
          await runCapture(null, ['--file', smallCsv, '--json'], {
            getEngine: async () => {
              thinGetEngineCalled = true;
              return engine;
            },
          });
        } catch {
          // Thin-client remote transport is unconfigured in unit test; only verify getEngine wasn't called.
        }
      });
      expect(thinGetEngineCalled).toBe(false);
    } finally {
      console.log = origLog;
      console.error = origErr;
      await engine.setConfig('ingestion.zip_max_ratio', '');
    }
  });

});

describe('managed document admission noEmbed isolation (#2)', () => {
  let mEngine: PGLiteEngine;
  let mDir: string;

  beforeAll(async () => {
    mDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-managed-noembed-'));
    mEngine = new PGLiteEngine();
    await mEngine.connect({ database_path: path.join(mDir, 'pglite') });
    await mEngine.initSchema();
  }, 30_000);

  afterAll(async () => {
    await mEngine.disconnect();
    fs.rmSync(mDir, { recursive: true, force: true });
  }, 30_000);

  test('#2 managed admitConvertedDocumentFile honors noEmbed without queueing embedding effect, and remote put_page refuses defer_embedding', async () => {
    await withEnv({ GBRAIN_HOME: path.join(mDir, 'home') }, async () => {
      await mEngine.setConfig('sync.write_through', 'false');
      await activatePersistence(mEngine, { confirmQuiesced: true });

      const csvPath = path.join(mDir, 'noembed.csv');
      fs.writeFileSync(csvPath, 'k,v\nsecret-col,123\n');

      const res = await admitConvertedDocumentFile(mEngine, csvPath, 'noembed.csv', {
        noEmbed: true,
      });
      expect(res.status).toBe('imported');

      const effects = await mEngine.executeRaw<{ kind: string }>(
        "SELECT kind FROM persistence_effects WHERE kind = 'embedding'",
      );
      expect(effects).toHaveLength(0);

      const remoteCtx: OperationContext = {
        engine: mEngine,
        config: { engine: mEngine.kind } as OperationContext['config'],
        sourceId: 'default',
        remote: true,
        dryRun: false,
        logger: { info() {}, warn() {}, error() {} },
      };
      await expect(
        submitPageMutation(remoteCtx, {
          operation: 'put_page',
          params: {
            slug: 'remote-defer-attempt',
            content: '---\ntitle: Remote\ntype: note\n---\nBody\n',
            defer_embedding: true,
          },
        }),
      ).rejects.toMatchObject({ code: 'invalid_params' });
    });
  }, 30_000);
});
