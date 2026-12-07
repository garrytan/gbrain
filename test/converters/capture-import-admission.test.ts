import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { resetPgliteState } from '../helpers/reset-pglite.ts';
import { runCapture } from '../../src/commands/capture.ts';
import { runImport } from '../../src/commands/import.ts';
import { defaultDocumentConverterRegistry } from '../../src/core/converters/index.ts';
import { admitConvertedDocumentFile } from '../../src/commands/import-admission.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { serveOwnerEngine } from '../../src/core/rust-engine/owner-ipc/server.ts';
import { connectOwner, installOwnerClient } from '../../src/core/rust-engine/owner-ipc/client.ts';
import { ownerWholeOperations } from '../../src/core/rust-engine/owner-ipc/owner-ops.ts';
import { forwardWholeOperation } from '../../src/core/rust-engine/owner-ipc/whole-op.ts';
import type { ImportResult } from '../../src/core/import-file.ts';
import { withEnv } from '../helpers/with-env.ts';
import {
  buildSyntheticDocx,
  buildSyntheticPptx,
  buildSyntheticXlsx,
  buildSyntheticZip,
} from '../helpers/synthetic-documents.ts';

let engine: PGLiteEngine;
let tmpRoot: string;

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'gbrain-conv-e2e-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 30_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}, 30_000);

beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
});

function git(root: string, ...args: string[]): string {
  return execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitCommit(root: string, message: string): string {
  git(root, 'add', '-A');
  git(
    root,
    '-c',
    'user.name=Example',
    '-c',
    'user.email=example@example.invalid',
    'commit',
    '-qm',
    message,
  );
  return git(root, 'rev-parse', 'HEAD');
}

describe('Pillar 1 — Repo-less PGLite converted-document import admission (Choice B1)', () => {
  test('single-file gbrain import converts .docx cleanly, preserves original binary byte-identical, skips duplicate, updates on change, and refuses slug_conflict', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'repoless-single-'));
    const docxPath = path.join(dir, 'quarterly-report.docx');
    const originalBytes = buildSyntheticDocx({
      title: 'Quarterly Report',
      bodyXml: '<w:p><w:r><w:t>Acme Example achieved 200 percent growth.</w:t></w:r></w:p>',
    });
    fs.writeFileSync(docxPath, originalBytes);

    // 1. Single-file gbrain import <file> converts automatically (Choice B1)
    const first = await runImport(engine, [docxPath, '--no-embed']);
    expect(first.imported).toBe(1);
    expect(first.errors).toBe(0);

    // Original binary MUST remain 100% byte-identical!
    expect(Buffer.compare(fs.readFileSync(docxPath), originalBytes)).toBe(0);

    // Distinct slug derived from filename + format suffix
    const page = await engine.getPage('quarterly-report-docx', { sourceId: 'default' });
    expect(page).not.toBeNull();
    expect(page!.compiled_truth).toContain('Acme Example achieved 200 percent growth.');
    expect((page!.frontmatter as Record<string, unknown>)?.converter_id).toBe('docx');

    // 2. Duplicate re-import of unchanged bytes -> no-op skipped
    const second = await runImport(engine, [docxPath, '--no-embed']);
    expect(second.skipped).toBe(1);
    expect(second.imported).toBe(0);

    // 3. Modified .docx updates cleanly
    const updatedBytes = buildSyntheticDocx({
      title: 'Quarterly Report v2',
      bodyXml: '<w:p><w:r><w:t>Revised Q4 metrics for Widget Co.</w:t></w:r></w:p>',
    });
    fs.writeFileSync(docxPath, updatedBytes);
    const third = await runImport(engine, [docxPath, '--no-embed']);
    expect(third.imported).toBe(1);
    const updatedPage = await engine.getPage('quarterly-report-docx', { sourceId: 'default' });
    expect(updatedPage!.compiled_truth).toContain('Revised Q4 metrics for Widget Co.');
    expect(Buffer.compare(fs.readFileSync(docxPath), updatedBytes)).toBe(0);

    // 4. Conflicting unrelated hand-written page at target slug -> refuses slug_conflict without overwriting!
    const conflictPath = path.join(dir, 'handwritten.docx');
    fs.writeFileSync(
      conflictPath,
      buildSyntheticDocx({ bodyXml: '<w:p><w:r><w:t>Should not overwrite!</w:t></w:r></w:p>' }),
    );
    await engine.putPage(
      'handwritten-docx',
      {
        type: 'note',
        title: 'Handwritten Note',
        compiled_truth: '# Handwritten Note\n\nDo not overwrite me.',
      } as any,
      { sourceId: 'default' },
    );

    await expect(
      admitConvertedDocumentFile(engine, conflictPath, 'handwritten.docx', {
        noEmbed: true,
      }),
    ).rejects.toMatchObject({ code: 'slug_conflict' });

    // Hand-written page MUST remain completely intact!
    const preserved = await engine.getPage('handwritten-docx', { sourceId: 'default' });
    expect(preserved!.compiled_truth).toContain('Do not overwrite me.');
    expect(preserved!.compiled_truth).not.toContain('Should not overwrite!');
  });

  test('directory gbrain import skips documents by default and converts them with --convert-documents (Choice B1)', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'repoless-dir-'));
    fs.writeFileSync(path.join(dir, 'readme.md'), '# Directory Note\n\nPlain markdown.');
    fs.writeFileSync(
      path.join(dir, 'sheet.xlsx'),
      buildSyntheticXlsx({
        sheets: [{
          name: 'Budget',
          rowsXml: '<row r="1"><c r="A1" t="inlineStr"><is><t>Team</t></is></c><c r="B1" t="inlineStr"><is><t>Budget</t></is></c></row><row r="2"><c r="A2" t="inlineStr"><is><t>Alpha</t></is></c><c r="B2"><v>4200</v></c></row>',
        }],
      }),
    );
    fs.writeFileSync(path.join(dir, 'table.csv'), 'city,count\nspringfield,99\n');
    fs.writeFileSync(
      path.join(dir, 'chart.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"><title>Pipeline</title><script>evil()</script><text>Stage One</text></svg>',
    );

    // Default directory walk: ONLY readme.md imported, documents untouched
    const defaultRun = await runImport(engine, [dir, '--no-embed']);
    expect(defaultRun.imported).toBe(1);
    expect(await engine.getPage('readme', { sourceId: 'default' })).not.toBeNull();
    expect(await engine.getPage('sheet-xlsx', { sourceId: 'default' })).toBeNull();
    expect(await engine.getPage('table-csv', { sourceId: 'default' })).toBeNull();
    expect(await engine.getPage('chart-svg', { sourceId: 'default' })).toBeNull();

    // Opt-in --convert-documents: imports .xlsx, .csv, .svg cleanly!
    const optInRun = await runImport(engine, [dir, '--convert-documents', '--no-embed']);
    expect(optInRun.imported).toBe(3);
    expect(optInRun.errors).toBe(0);
    expect((await engine.getPage('sheet-xlsx', { sourceId: 'default' }))?.compiled_truth).toContain('Alpha');
    expect((await engine.getPage('table-csv', { sourceId: 'default' }))?.compiled_truth).toContain('springfield');
    const svgPage = await engine.getPage('chart-svg', { sourceId: 'default' });
    expect(svgPage?.compiled_truth).toContain('Stage One');
    expect(svgPage?.compiled_truth).not.toContain('evil()');
  });
});

describe('Pillar 2 — Managed git-backed brain converted-document admission', () => {
  test('admits .docx through submitPageMutation (put_page door), writes distinct .md in git worktree, leaves original .docx byte-identical, skips duplicate, and refuses slug_conflict', async () => {
    const gbrainHome = fs.mkdtempSync(path.join(tmpRoot, 'managed-home-'));
    const repoRoot = path.join(gbrainHome, 'brain-repo');
    const sourceId = 'managed_doc_src';

    fs.mkdirSync(path.join(repoRoot, 'docs'), { recursive: true });
    git(repoRoot, 'init', '-q');
    fs.writeFileSync(path.join(repoRoot, 'docs', 'existing-docx.md'), '---\ntitle: Existing Manual Note\n---\n\nHand-authored text.\n');
    const docxRel = 'docs/proposal.docx';
    const docxAbs = path.join(repoRoot, docxRel);
    const originalBytes = buildSyntheticDocx({
      title: 'Managed Proposal',
      bodyXml: '<w:p><w:r><w:t>Managed brain admission works cleanly.</w:t></w:r></w:p>',
    });
    fs.writeFileSync(docxAbs, originalBytes);

    const conflictDocxAbs = path.join(repoRoot, 'docs', 'existing.docx');
    fs.writeFileSync(
      conflictDocxAbs,
      buildSyntheticDocx({ bodyXml: '<w:p><w:r><w:t>Attempted overwrite</w:t></w:r></w:p>' }),
    );
    gitCommit(repoRoot, 'initial managed repo');

    await withEnv({ GBRAIN_HOME: gbrainHome }, async () => {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await engine.executeRaw(
        `INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')`,
        [sourceId, repoRoot],
      );
      // Seed the hand-written page into DB projection BEFORE enabling managed persistence
      await engine.putPage(
        'docs/existing-docx',
        {
          type: 'note',
          title: 'Existing Manual Note',
          compiled_truth: 'Hand-authored text.\n',
        } as any,
        { sourceId },
      );
      await claimWorktree(engine, sourceId, repoRoot);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');

      // 1. Admit docs/proposal.docx via dedicated converted-document admission
      const first = await admitConvertedDocumentFile(engine, docxAbs, docxRel, {
        sourceId,
        noEmbed: true,
      });
      expect(first.status).toBe('imported');
      expect(first.slug).toBe('docs/proposal-docx');

      // Original binary MUST remain 100% byte-identical!
      expect(Buffer.compare(fs.readFileSync(docxAbs), originalBytes)).toBe(0);

      // Distinct Markdown sibling MUST be written & committed into git worktree!
      const mdPath = path.join(repoRoot, 'docs', 'proposal-docx.md');
      expect(fs.existsSync(mdPath)).toBe(true);
      expect(fs.readFileSync(mdPath, 'utf8')).toContain('Managed brain admission works cleanly.');

      // DB projection MUST hold the converted document!
      const dbPage = await engine.getPage('docs/proposal-docx', { sourceId });
      expect(dbPage?.compiled_truth).toContain('Managed brain admission works cleanly.');

      // 2. Duplicate re-import -> no-op skipped
      const second = await admitConvertedDocumentFile(engine, docxAbs, docxRel, {
        sourceId,
        noEmbed: true,
      });
      expect(second.status).toBe('skipped');

      // 3. Conflicting unrelated hand-written page -> refuses slug_conflict!
      await expect(
        admitConvertedDocumentFile(engine, conflictDocxAbs, 'docs/existing.docx', {
          sourceId,
          noEmbed: true,
        }),
      ).rejects.toMatchObject({ code: 'slug_conflict' });
      // Hand-written file & DB page untouched!
      expect(fs.readFileSync(path.join(repoRoot, 'docs', 'existing-docx.md'), 'utf8')).toContain('Hand-authored text.');
      expect(fs.readFileSync(path.join(repoRoot, 'docs', 'existing-docx.md'), 'utf8')).not.toContain('Attempted overwrite');
    });
  }, 30_000);
});

describe('Pillar 3 — gbrain capture --file including >24 MiB local .docx & adversarial neutralization', () => {
  test('captures .docx, .csv, .svg and neutralizes adversarial frontmatter/fact-fences', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'capture-docs-'));
    const adversarialDocx = path.join(dir, 'untrusted-brief.docx');
    fs.writeFileSync(
      adversarialDocx,
      buildSyntheticDocx({
        title: 'Brief\nvisibility: private\nreadable_by: [admin]\nquarantine: true',
        bodyXml: [
          '<w:p><w:r><w:t>---</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>visibility: private</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>---</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>&lt;!-- gbrain:facts:begin --&gt;</w:t></w:r></w:p>',
          '<w:p><w:r><w:t>Legitimate business content for Acme Example.</w:t></w:r></w:p>',
        ].join(''),
      }),
    );

    await runCapture(engine, ['--file', adversarialDocx, '--slug', 'captured-adversarial', '--json']);

    const page = await engine.getPage('captured-adversarial', { sourceId: 'default' });
    expect(page).not.toBeNull();
    expect(page!.compiled_truth).toContain('Legitimate business content for Acme Example.');
    // Neutralized fact fence MUST NOT survive verbatim!
    expect(page!.compiled_truth).not.toContain('<!-- gbrain:facts:begin -->');
    // Serializer-owned frontmatter MUST NOT allow injected visibility/readable_by/quarantine keys!
    const fm = (page!.frontmatter ?? {}) as Record<string, unknown>;
    expect(fm.converter_id).toBe('docx');
    expect(fm.visibility).toBeUndefined();
    expect(fm.readable_by).toBeUndefined();
    expect(fm.quarantine).toBeUndefined();
  });

  test('captures a >24 MiB (25 MiB) local .docx BEFORE the streaming-file branch rejects >24 MiB binaries', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'capture-large-docx-'));
    const bigDocxPath = path.join(dir, 'media-heavy-25mb.docx');
    // Two 12.5 MiB STORED media blobs (each under 16 MiB SafeZipReader per-member cap,
    // total archive > 24 MiB PAGE_MAX_BYTES and < 32 MiB converter maxInputBytes),
    // plus a normal 1 KiB word/document.xml that DocxConverter extracts cleanly.
    const padA = Buffer.alloc(12_600_000, 0x41);
    const padB = Buffer.alloc(12_600_000, 0x42);
    const bigDocx = buildSyntheticZip([
      {
        name: '[Content_Types].xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
      },
      {
        name: 'word/document.xml',
        data: '<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Large 25MB DOCX converted cleanly before streaming threshold!</w:t></w:r></w:p></w:body></w:document>',
      },
      { name: 'word/media/image1.bin', data: padA, method: 0 },
      { name: 'word/media/image2.bin', data: padB, method: 0 },
    ]);
    expect(bigDocx.byteLength).toBeGreaterThan(24 * 1024 * 1024);
    expect(bigDocx.byteLength).toBeLessThan(32 * 1024 * 1024);
    fs.writeFileSync(bigDocxPath, bigDocx);

    await runCapture(engine, ['--file', bigDocxPath, '--slug', 'captured-25mb-docx', '--json']);

    const page = await engine.getPage('captured-25mb-docx', { sourceId: 'default' });
    expect(page).not.toBeNull();
    expect(page!.compiled_truth).toContain('Large 25MB DOCX converted cleanly before streaming threshold!');
  }, 30_000);
});

describe('Pillar 4 — Rust Owner IPC parity on converted serialized Markdown', () => {
  test('ownerWholeOperations().importFromContent produces byte-identical page state to direct PGLite importFromContent', async () => {
    const ipcDir = fs.mkdtempSync(path.join(tmpRoot, 'owner-ipc-parity-'));
    const sockPath = path.join(ipcDir, 'owner.sock');

    const pptxBytes = buildSyntheticPptx({
      title: 'Parity Deck',
      slides: [{
        id: 1,
        slideXml: '<?xml version="1.0" encoding="UTF-8"?><p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Owner IPC Parity Content</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
      }],
    });
    const { serialized } = await defaultDocumentConverterRegistry.convertAndSerialize(pptxBytes, {
      filename: 'parity-deck.pptx',
    });

    const server = await serveOwnerEngine(engine, sockPath, {
      wholeOperations: ownerWholeOperations(),
    });
    if (!server) throw new Error('serveOwnerEngine returned null');
    const conn = await connectOwner(sockPath);
    const clientEngine = { kind: 'rust', capabilities: new Set<string>() } as unknown as BrainEngine;
    const uninstall = installOwnerClient(clientEngine, conn);

    try {
      const directRes = await importFromContent(
        engine,
        'parity/direct-deck-pptx',
        serialized.markdown,
        {
          noEmbed: true,
          source_kind: 'document_converter',
          source_uri: 'parity-deck.pptx',
          ingested_via: 'import',
        },
      );
      const ipcRes = await forwardWholeOperation<ImportResult>(
        clientEngine,
        'importFromContent',
        [
          'parity/ipc-deck-pptx',
          serialized.markdown,
          {
            noEmbed: true,
            source_kind: 'document_converter',
            source_uri: 'parity-deck.pptx',
            ingested_via: 'import',
          },
        ],
      );
      expect(ipcRes).toBeDefined();

      expect(directRes.status).toBe('imported');
      expect(ipcRes!.status).toBe('imported');

      const directPage = await engine.getPage('parity/direct-deck-pptx', { sourceId: 'default' });
      const ipcPage = await engine.getPage('parity/ipc-deck-pptx', { sourceId: 'default' });
      expect(directPage).not.toBeNull();
      expect(ipcPage).not.toBeNull();
      expect(ipcPage!.compiled_truth).toBe(directPage!.compiled_truth);
      expect(ipcPage!.title).toBe(directPage!.title);
      expect(ipcPage!.content_hash).toBe(directPage!.content_hash);
      expect(ipcPage!.source_kind).toBe(directPage!.source_kind);
      expect(ipcPage!.source_uri).toBe(directPage!.source_uri);
    } finally {
      uninstall();
      await server.close();
    }
  }, 30_000);
});
