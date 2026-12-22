/**
 * Regression tests for #12063: fallbackChunks reports accurate 1-based
 * startLine / endLine ranges across text-fallback paths without bumping
 * CHUNKER_VERSION.
 */

import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import {
  chunkCodeText,
  chunkCodeTextFull,
  stripChunkHeader,
  CHUNKER_VERSION,
  chunkerStamp,
} from '../../src/core/chunkers/code.ts';
import { chunkFallbackWithLines } from '../../src/core/chunkers/code-fallback.ts';
import { chunkText } from '../../src/core/chunkers/recursive.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { importCodeFile } from '../../src/core/import-file.ts';

const stripWs = (s: string) => s.replace(/\s+/g, '');

function assertTightLineRange(
  source: string,
  body: string,
  startLine: number,
  endLine: number,
): void {
  const srcLines = source.replace(/\r\n/g, '\n').split('\n');
  const bodyLines = body.replace(/\r\n/g, '\n').split('\n');

  expect(startLine).toBeGreaterThanOrEqual(1);
  expect(endLine).toBeGreaterThanOrEqual(startLine);
  expect(endLine).toBeLessThanOrEqual(srcLines.length);

  // Tight bounds: the chunk's first line sits on startLine and its last line sits on endLine.
  expect(srcLines[startLine - 1]).toContain(bodyLines[0]!);
  expect(srcLines[endLine - 1]).toContain(bodyLines[bodyLines.length - 1]!);

  // Containment: the source slice [startLine..endLine] holds the entire chunk body (modulo collapsed whitespace).
  const claimedSlice = srcLines.slice(startLine - 1, endLine).join('\n');
  expect(stripWs(claimedSlice)).toContain(stripWs(body));
}

function makeUniqueHtml(rows: number): string {
  return [
    '<html><body>',
    ...Array.from({ length: rows }, (_, i) =>
      `  <div class="row" data-id="row-${String(i).padStart(4, '0')}">entry ${i} alpha beta gamma delta epsilon zeta</div>`,
    ),
    '</body></html>',
  ].join('\n');
}

describe('fallbackChunks accurate 1-based line ranges (#12063)', () => {
  test('CHUNKER_VERSION remains strictly unbumped at 8', () => {
    expect(CHUNKER_VERSION).toBe(8);
    expect(chunkerStamp().startsWith('8;')).toBe(true);
  });

  test('HTML fallback (!TOP_LEVEL_TYPES) reports exact 1-based startLine/endLine and headers', async () => {
    const html = makeUniqueHtml(200);
    const chunks = await chunkCodeText(html, 'views/page.html');
    expect(chunks.length).toBeGreaterThanOrEqual(4);

    for (const chunk of chunks) {
      const body = stripChunkHeader(chunk.text);
      const { startLine, endLine } = chunk.metadata;
      assertTightLineRange(html, body, startLine, endLine);
      expect(chunk.text.startsWith(`[HTML] views/page.html:${startLine}-${endLine} module\n\n`)).toBe(true);
    }

    expect(chunks[0]!.metadata.startLine).toBe(1);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i]!.metadata.startLine).toBeGreaterThan(1);
      expect(chunks[i]!.metadata.startLine).toBeGreaterThan(chunks[i - 1]!.metadata.startLine);
    }
    expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(202);
  });

  test('chunk bodies and indices stay byte-identical to recursive chunkText', async () => {
    const html = makeUniqueHtml(200);
    const codeChunks = await chunkCodeText(html, 'views/page.html');
    const rawChunks = chunkText(html, { chunkSize: 300, chunkOverlap: 50 });
    expect(codeChunks.length).toBe(rawChunks.length);
    for (let i = 0; i < rawChunks.length; i++) {
      expect(codeChunks[i]!.index).toBe(rawChunks[i]!.index);
      expect(stripChunkHeader(codeChunks[i]!.text)).toBe(rawChunks[i]!.text);
    }
  });

  test('JSON, YAML, and undetected-language Terraform (.tf) fallback files report exact line ranges', async () => {
    const json = [
      '{',
      ...Array.from({ length: 180 }, (_, i) =>
        `  "key_${String(i).padStart(4, '0')}": "value ${i} alpha beta gamma delta epsilon zeta"${i < 179 ? ',' : ''}`,
      ),
      '}',
    ].join('\n');

    const yaml = Array.from({ length: 180 }, (_, i) =>
      `service_${String(i).padStart(4, '0')}: "description ${i} alpha beta gamma delta epsilon zeta"`,
    ).join('\n');

    const tf = Array.from({ length: 140 }, (_, i) =>
      `resource "null_resource" "item_${String(i).padStart(4, '0')}" { triggers = { tag = "val ${i} alpha beta gamma delta" } }`,
    ).join('\n');

    for (const [path, src] of [
      ['config/data.json', json],
      ['config/stack.yaml', yaml],
      ['infra/main.tf', tf],
    ] as const) {
      const chunks = await chunkCodeText(src, path);
      expect(chunks.length).toBeGreaterThanOrEqual(3);
      for (const chunk of chunks) {
        assertTightLineRange(src, stripChunkHeader(chunk.text), chunk.metadata.startLine, chunk.metadata.endLine);
      }
      expect(chunks[0]!.metadata.startLine).toBe(1);
      expect(chunks[1]!.metadata.startLine).toBeGreaterThan(1);
      expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(src.split('\n').length);
    }
  });

  test('comment-only TS file (semanticNodes.length === 0) reports exact line ranges', async () => {
    const commentsOnly = Array.from({ length: 180 }, (_, i) =>
      `// comment-row-${String(i).padStart(4, '0')}: alpha beta gamma delta epsilon zeta eta theta`,
    ).join('\n');

    const chunks = await chunkCodeText(commentsOnly, 'notes.ts');
    expect(chunks.length).toBeGreaterThanOrEqual(3);
    expect(chunks.every((c) => c.metadata.symbolType === 'module')).toBe(true);
    for (const chunk of chunks) {
      assertTightLineRange(commentsOnly, stripChunkHeader(chunk.text), chunk.metadata.startLine, chunk.metadata.endLine);
    }
    expect(chunks[1]!.metadata.startLine).toBeGreaterThan(1);
    expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(180);
  });

  test('collapsed blank lines between paragraphs do not under-report endLine', async () => {
    const paragraphs = Array.from({ length: 40 }, (_, i) =>
      `<section id="sec-${String(i).padStart(3, '0')}">paragraph ${i} has words one two three four five six seven eight nine ten eleven twelve</section>`,
    );
    const html = paragraphs.join('\n\n\n\n\n');
    const chunks = await chunkCodeText(html, 'sparse.html', { fallbackChunkSizeWords: 60, fallbackOverlapWords: 10 });
    expect(chunks.length).toBeGreaterThanOrEqual(3);

    let sawCollapsedGap = false;
    for (const chunk of chunks) {
      const body = stripChunkHeader(chunk.text);
      assertTightLineRange(html, body, chunk.metadata.startLine, chunk.metadata.endLine);
      if (chunk.metadata.endLine - chunk.metadata.startLine + 1 > body.split('\n').length) {
        sawCollapsedGap = true;
      }
    }
    expect(sawCollapsedGap).toBe(true);
    expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(html.split('\n').length);
  });

  test('repeated identical boilerplate blocks still get distinct advancing line ranges', async () => {
    const line = '<div class="tile">identical boilerplate words alpha beta gamma delta epsilon zeta eta</div>';
    const html = Array.from({ length: 200 }, () => line).join('\n');
    const chunks = await chunkCodeText(html, 'repeated.html');
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks[0]!.metadata.startLine).toBe(1);
    for (let i = 0; i < chunks.length; i++) {
      const bodyLines = stripChunkHeader(chunks[i]!.text).split('\n').length;
      expect(chunks[i]!.metadata.endLine - chunks[i]!.metadata.startLine + 1).toBe(bodyLines);
      if (i > 0) {
        expect(chunks[i]!.metadata.startLine).toBeGreaterThan(chunks[i - 1]!.metadata.startLine);
        expect(chunks[i]!.metadata.endLine).toBeGreaterThan(chunks[i - 1]!.metadata.endLine);
      }
    }
    expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(200);
  });

  test('hard-capped runs (capByChars > 6000 chars) and trailing overlap report exact line ranges', async () => {
    // Long lines with few whitespace-separated words trigger recursiveChunk's 6000-char capByChars windowing.
    const denseLines = Array.from({ length: 90 }, (_, i) =>
      `row_${String(i).padStart(4, '0')}=${'x'.repeat(110)}_end_${String(i).padStart(4, '0')}`,
    );
    const tailLines = Array.from({ length: 80 }, (_, i) =>
      `tail_${String(i).padStart(4, '0')}: alpha beta gamma delta epsilon zeta eta theta`,
    );
    const src = [...denseLines, '', ...tailLines].join('\n');
    const chunks = await chunkCodeText(src, 'dense.yaml');
    expect(chunks.length).toBeGreaterThanOrEqual(3);

    for (const chunk of chunks) {
      assertTightLineRange(src, stripChunkHeader(chunk.text), chunk.metadata.startLine, chunk.metadata.endLine);
    }
    expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(src.split('\n').length);
  });

  test('CRLF line endings and multi-byte UTF-8 (CJK + astral emoji) map to exact 1-based lines', async () => {
    const crlf = Array.from({ length: 120 }, (_, i) =>
      `  <p data-k="crlf-${String(i).padStart(4, '0')}">😀 🚀 𠀋 日本語と한국어 line ${i} alpha beta</p>`,
    ).join('\r\n');

    // Verify chunkFallbackWithLines directly (every recursive chunk tight to its exact line span)
    const fallback = chunkFallbackWithLines(crlf, { chunkSize: 120, chunkOverlap: 20 });
    expect(fallback.length).toBeGreaterThanOrEqual(4);
    for (const c of fallback) {
      assertTightLineRange(crlf, c.text, c.startLine, c.endLine);
    }
    expect(fallback[0]!.startLine).toBe(1);
    expect(fallback[1]!.startLine).toBeGreaterThan(1);
    expect(fallback[fallback.length - 1]!.endLine).toBe(120);

    // And end-to-end through chunkCodeText
    const chunks = await chunkCodeText(crlf, 'i18n.html', { fallbackChunkSizeWords: 120, fallbackOverlapWords: 20 });
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    for (const chunk of chunks) {
      assertTightLineRange(crlf, stripChunkHeader(chunk.text), chunk.metadata.startLine, chunk.metadata.endLine);
    }
    expect(chunks[chunks.length - 1]!.metadata.endLine).toBe(120);
  });

  test('leading blank lines and masked .svelte markup preserve exact line ranges', async () => {
    const leadingBlank = '\n\n\n\n\n<div>starts on line 6</div>\n<div>ends on line 7</div>\n';
    const single = await chunkCodeText(leadingBlank, 'offset.html');
    expect(single.length).toBe(1);
    expect(single[0]!.metadata.startLine).toBe(6);
    expect(single[0]!.metadata.endLine).toBe(7);

    const svelte = [
      '<script lang="ts">',
      ...Array.from({ length: 20 }, (_, i) => `  const v${i} = ${i};`),
      '</script>',
      '',
      '<main>',
      '  <h1>Visible markup starts after script</h1>',
      '</main>',
    ].join('\n');
    const result = await chunkCodeTextFull(svelte, 'App.svelte');
    const htmlChunks = result.chunks.filter((c) => c.metadata.language === 'html');
    expect(htmlChunks.length).toBeGreaterThanOrEqual(1);
    expect(htmlChunks[htmlChunks.length - 1]!.metadata.endLine).toBe(svelte.split('\n').length);
  });

  test('oversized fallback chunks split by capOversizedChunks inherit accurate parent chunk ranges', async () => {
    const html = makeUniqueHtml(180);
    const chunks = await chunkCodeText(html, 'capped.html', { maxChunkTokens: 180 });
    expect(chunks.length).toBeGreaterThan(5);
    expect(chunks.some((c) => c.metadata.startLine > 1)).toBe(true);
    const maxEnd = Math.max(...chunks.map((c) => c.metadata.endLine));
    expect(maxEnd).toBe(182);
  });

  test('edge inputs: empty/whitespace returns [] and single-line file returns 1-1', async () => {
    expect(await chunkCodeText('', 'empty.tf')).toEqual([]);
    expect(await chunkCodeText('   \n\t  ', 'blank.tf')).toEqual([]);

    const oneLine = await chunkCodeText('{"ok": true}', 'one.json');
    expect(oneLine.length).toBe(1);
    expect(oneLine[0]!.metadata.startLine).toBe(1);
    expect(oneLine[0]!.metadata.endLine).toBe(1);
  });
});

describe('importCodeFile persists accurate fallback start_line/end_line (#12063)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60_000);

  afterAll(async () => {
    await engine.disconnect();
  }, 30_000);

  test('persisted content_chunks rows carry accurate start_line and end_line for HTML', async () => {
    const html = makeUniqueHtml(160);
    const res = await importCodeFile(engine, 'web/index.html', html, { noEmbed: true });
    expect(res.status).toBe('imported');
    expect(res.chunks).toBeGreaterThanOrEqual(3);

    const rows = await engine.getChunks(res.slug);
    expect(rows.length).toBe(res.chunks);
    for (const row of rows) {
      assertTightLineRange(html, stripChunkHeader(row.chunk_text), row.start_line!, row.end_line!);
    }
    expect(rows[0]!.start_line).toBe(1);
    expect(rows[1]!.start_line).toBeGreaterThan(1);
    expect(rows[rows.length - 1]!.end_line).toBe(162);
  });
});
