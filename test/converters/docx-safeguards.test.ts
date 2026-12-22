import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCapture } from '../../src/commands/capture.ts';
import { runWithConversionBudget } from '../../src/core/converters/budget.ts';
import { DocxConverter } from '../../src/core/converters/docx.ts';
import { defaultDocumentConverterRegistry } from '../../src/core/converters/index.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
} from '../../src/core/converters/types.ts';
import { writeImmutableSnapshot } from '../../src/core/ingestion/snapshot-store.ts';
import { computeContentHash } from '../../src/core/ingestion/types.ts';
import { makeIngestCaptureHandler } from '../../src/core/minions/handlers/ingest-capture.ts';
import type { MinionJobContext } from '../../src/core/minions/types.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { buildSyntheticDocx, buildSyntheticZip } from '../helpers/synthetic-documents.ts';

const WPS_NS =
  'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
  'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
  'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"';
const MC_NS = 'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"';
const VML_NS = 'xmlns:v="urn:schemas-microsoft-com:vml"';

const run = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
const rtlRun = (text: string) => `<w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">${text}</w:t></w:r>`;
const txbx = (innerXml: string) => `<w:txbxContent>${innerXml}</w:txbxContent>`;
const drawingBox = (innerXml: string) =>
  `<w:drawing ${WPS_NS}><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx>${txbx(innerXml)}</wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>`;
const vmlBox = (innerXml: string) =>
  `<w:pict ${VML_NS}><v:shape><v:textbox>${txbx(innerXml)}</v:textbox></v:shape></w:pict>`;

describe('DOCX converter safeguards and wrapper extraction (#13073)', () => {
  test('(a) extracts inline and block-level w:moveTo while excluding w:del, w:delText, and w:moveFrom everywhere', async () => {
    const docx = buildSyntheticDocx({
      bodyXml: [
        `<w:p>${run('Lead ')}<w:moveTo w:id="1" w:author="alice-example">${run('inline moved destination')}</w:moveTo><w:moveFrom w:id="2" w:author="alice-example">${run('inline moved source')}</w:moveFrom><w:del w:id="3" w:author="alice-example"><w:r><w:delText>inline deleted copy</w:delText></w:r></w:del></w:p>`,
        `<w:moveTo w:id="4" w:author="alice-example"><w:p>${run('Block-level moved paragraph')}</w:p><w:tbl><w:tr><w:tc><w:p>${run('Block-level moved table cell')}</w:p></w:tc></w:tr></w:tbl></w:moveTo>`,
        `<w:moveFrom w:id="5" w:author="alice-example"><w:p>${run('Block-level moved-from ghost')}</w:p></w:moveFrom>`,
        `<w:del w:id="6" w:author="alice-example"><w:p><w:r><w:delText>Block-level deleted ghost</w:delText></w:r></w:p></w:del>`,
        // Deleted and moved-from text boxes must NEVER be resurrected; moved-to text box IS kept.
        `<w:p><w:del w:id="7" w:author="alice-example"><w:r>${drawingBox(`<w:p>${run('Deleted drawing box ghost')}</w:p>`)}</w:r></w:del></w:p>`,
        `<w:p><w:moveFrom w:id="8" w:author="alice-example"><w:r>${vmlBox(`<w:p>${run('Moved-from VML box ghost')}</w:p>`)}</w:r></w:moveFrom></w:p>`,
        `<w:p><w:moveTo w:id="9" w:author="alice-example"><w:r>${drawingBox(`<w:p>${run('Moved-to drawing box active')}<w:del w:id="10"><w:r><w:delText>Nested box deleted ghost</w:delText></w:r></w:del></w:p>`)}</w:r></w:moveTo></w:p>`,
        // Nested deleted block inside a table + moved-to table cell content.
        `<w:tbl><w:tr><w:tc><w:moveTo w:id="11"><w:p>${run('Moved table cell text')}</w:p></w:moveTo><w:del w:id="12"><w:p><w:r><w:delText>Deleted table cell ghost</w:delText></w:r></w:p></w:del><w:moveFrom w:id="13"><w:p>${run('Moved-from table cell ghost')}</w:p></w:moveFrom></w:tc></w:tr></w:tbl>`,
      ].join(''),
    });

    const result = await defaultDocumentConverterRegistry.convert(docx, { filename: 'tracked-moves.docx' });
    expect(result.truncated ?? false).toBe(false);
    expect(result.markdown).toContain('inline moved destination');
    expect(result.markdown).toContain('Block-level moved paragraph');
    expect(result.markdown).toContain('Block-level moved table cell');
    expect(result.markdown).toContain('Moved-to drawing box active');
    expect(result.markdown).toContain('Moved table cell text');

    expect(result.markdown).not.toContain('inline moved source');
    expect(result.markdown).not.toContain('inline deleted copy');
    expect(result.markdown).not.toContain('Block-level moved-from ghost');
    expect(result.markdown).not.toContain('Block-level deleted ghost');
    expect(result.markdown).not.toContain('Deleted drawing box ghost');
    expect(result.markdown).not.toContain('Moved-from VML box ghost');
    expect(result.markdown).not.toContain('Nested box deleted ghost');
    expect(result.markdown).not.toContain('Deleted table cell ghost');
    expect(result.markdown).not.toContain('Moved-from table cell ghost');
  });

  test('(b) extracts DrawingML/VML text boxes and handles mc:AlternateContent without duplication or unconditional Fallback loss', async () => {
    const docx = buildSyntheticDocx({
      bodyXml: [
        // 1. Both Choice and Fallback carry the same text box -> emit ONCE (from Choice).
        `<w:p><w:r><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">${drawingBox(`<w:p>${run('Invoice Total EUR 48,200')}</w:p>`)}</mc:Choice><mc:Fallback>${vmlBox(`<w:p>${run('Invoice Total EUR 48,200')}</w:p>`)}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
        // 2. Choice has NO extractable text (unsupported drawing/chart with <a:t>), Fallback carries VML text box -> fall back ONCE.
        `<w:p><w:r><mc:AlternateContent ${MC_NS}><mc:Choice Requires="w16se"><w:drawing ${WPS_NS}><wp:inline><a:graphic><a:graphicData><a:chart><a:tx><a:p><a:r><a:t>Unsupported chart label</a:t></a:r></a:p></a:tx></a:chart></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice><mc:Fallback>${vmlBox(`<w:p>${run('Fallback VML callout recovered')}</w:p>`)}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
        // 3. Choice has ONLY deleted text inside its text box -> must NOT resurrect Fallback text.
        `<w:p><w:r><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">${drawingBox('<w:p><w:del w:id="20"><w:r><w:delText>Suppressed choice text</w:delText></w:r></w:del></w:p>')}</mc:Choice><mc:Fallback>${vmlBox(`<w:p>${run('Suppressed choice text')}</w:p>`)}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
        // 4. Cross-representation: Choice has DrawingML text box, Fallback has inline run -> emit ONCE (no split-branch duplication).
        `<w:p><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:r>${drawingBox(`<w:p>${run('Cross-branch callout once')}</w:p>`)}</w:r></mc:Choice><mc:Fallback>${run('Cross-branch callout once')}</mc:Fallback></mc:AlternateContent></w:p>`,
        // 5. Multiple Choice branches: first empty, second active, plus Fallback -> emit second Choice ONCE.
        `<w:p><w:r><mc:AlternateContent ${MC_NS}><mc:Choice Requires="w16"><w:drawing/></mc:Choice><mc:Choice Requires="wps">${drawingBox(`<w:p>${run('Second choice wins once')}</w:p>`)}</mc:Choice><mc:Fallback>${vmlBox(`<w:p>${run('Second choice wins once')}</w:p>`)}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
        // 6. Nested text box inside a text box -> emitted ONCE, not duplicated.
        `<w:p><w:r>${drawingBox(`<w:p>${run('Outer box note')}<w:r>${vmlBox(`<w:p>${run('Nested inner box note')}</w:p>`)}</w:r></w:p>`)}</w:r></w:p>`,
        // 7. Text box anchored inside a table cell -> extracted ONCE without duplication.
        `<w:tbl><w:tr><w:tc><w:p>${run('Table cell anchor')}<w:r>${drawingBox(`<w:p>${run('Table cell textbox once')}</w:p>`)}</w:r></w:p></w:tc></w:tr></w:tbl>`,
      ].join(''),
    });

    const result = await defaultDocumentConverterRegistry.convert(docx, { filename: 'textboxes.docx' });
    expect(result.truncated ?? false).toBe(false);
    expect(result.markdown).not.toContain('Empty Word document');
    expect(result.markdown.split('Invoice Total EUR 48,200').length - 1).toBe(1);
    expect(result.markdown.split('Fallback VML callout recovered').length - 1).toBe(1);
    expect(result.markdown).not.toContain('Suppressed choice text');
    expect(result.markdown.split('Cross-branch callout once').length - 1).toBe(1);
    expect(result.markdown.split('Second choice wins once').length - 1).toBe(1);
    expect(result.markdown.split('Outer box note').length - 1).toBe(1);
    expect(result.markdown.split('Nested inner box note').length - 1).toBe(1);
    expect(result.markdown.split('Table cell textbox once').length - 1).toBe(1);
  });

  test('(c) extracts nested tables cleanly while excluding deleted text inside inner cells', async () => {
    const docx = buildSyntheticDocx({
      bodyXml: [
        '<w:tbl><w:tr><w:tc>',
        `<w:p>${run('Outer header cell')}</w:p>`,
        '<w:tbl><w:tr>',
        `<w:tc><w:p>${run('Inner address 100 Market St')}<w:del w:id="30"><w:r><w:delText>Old Suite 9</w:delText></w:r></w:del></w:p></w:tc>`,
        `<w:tc><w:p><w:moveTo w:id="31">${run('Inner moved value')}</w:moveTo><w:moveFrom w:id="32">${run('Inner old value')}</w:moveFrom></w:p></w:tc>`,
        '</w:tr></w:tbl>',
        '</w:tc></w:tr></w:tbl>',
      ].join(''),
    });

    const result = await defaultDocumentConverterRegistry.convert(docx, { filename: 'nested-table.docx' });
    expect(result.truncated ?? false).toBe(false);
    expect(result.markdown).toContain('Outer header cell');
    expect(result.markdown).toContain('Inner address 100 Market St');
    expect(result.markdown).toContain('Inner moved value');
    expect(result.markdown).not.toContain('Old Suite 9');
    expect(result.markdown).not.toContain('Inner old value');
  });

  test('(d) extracts w:fldSimple visible results without emitting field instructions or deleted text', async () => {
    const docx = buildSyntheticDocx({
      bodyXml: [
        '<w:p>',
        run('Agreement '),
        `<w:fldSimple w:instr=" MERGEFIELD ContractCode "><w:r><w:t>CTR-2026-0091</w:t></w:r><w:del w:id="40"><w:r><w:delText>CTR-OLD</w:delText></w:r></w:del></w:fldSimple>`,
        run(' — '),
        `<w:fldSimple w:instr=" HYPERLINK "><w:hyperlink r:id="rIdSafe">${run('Portal')}</w:hyperlink><w:hyperlink r:id="rIdBad">${run('Unsafe')}</w:hyperlink></w:fldSimple>`,
        '</w:p>',
      ].join(''),
      relsXml:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rIdSafe" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://acme.example/portal" TargetMode="External"/>' +
        '<Relationship Id="rIdBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>' +
        '</Relationships>',
    });

    const result = await defaultDocumentConverterRegistry.convert(docx, { filename: 'simple-field.docx' });
    expect(result.truncated ?? false).toBe(false);
    expect(result.markdown).toContain('Agreement CTR-2026-0091');
    expect(result.markdown).toContain('[Portal](https://acme.example/portal)');
    expect(result.markdown).toContain('Unsafe');
    expect(result.markdown).not.toContain('MERGEFIELD');
    expect(result.markdown).not.toContain('CTR-OLD');
    expect(result.markdown).not.toContain('javascript:');
  });

  test('(e) extracts RTL runs (w:rtl, w:dir, w:bdo) while excluding deleted RTL text', async () => {
    const docx = buildSyntheticDocx({
      bodyXml: [
        `<w:p><w:pPr><w:bidi/></w:pPr>${rtlRun('עברית ישירה')}</w:p>`,
        `<w:p><w:dir w:val="rtl">${rtlRun('שלום עולם')}<w:del w:id="50"><w:r><w:rPr><w:rtl/></w:rPr><w:delText>מילה מחוקה</w:delText></w:r></w:del></w:dir></w:p>`,
        `<w:p><w:bdo w:val="rtl">${rtlRun('مرحبا بالعالم')}</w:bdo></w:p>`,
      ].join(''),
    });

    const result = await defaultDocumentConverterRegistry.convert(docx, { filename: 'rtl-runs.docx' });
    expect(result.truncated ?? false).toBe(false);
    expect(result.markdown).toContain('עברית ישירה');
    expect(result.markdown).toContain('שלום עולם');
    expect(result.markdown).toContain('مرحبا بالعالم');
    expect(result.markdown).not.toContain('מילה מחוקה');
  });

  test('(f) enforces recursion depth cap of 16 across nested moveTo, nested tables, AlternateContent, and nested text boxes', async () => {
    // 20 nested <w:moveTo> wrappers (total XML depth ~24 <= maxXmlDepth 64, exceeds traversal cap 16).
    const deepMoveTo =
      '<w:moveTo w:id="1">'.repeat(20) +
      run('Beyond inline depth 16') +
      '</w:moveTo>'.repeat(20);

    // 7 nested tables inside an outer cell (each nested tbl/tr/tc adds 3 levels -> 21 > 16, XML depth ~26 <= 64).
    const deepTables =
      '<w:tbl><w:tr><w:tc>'.repeat(8) +
      `<w:p>${run('Beyond table depth 16')}</w:p>` +
      '</w:tc></w:tr></w:tbl>'.repeat(8);

    // 18 nested <mc:AlternateContent><mc:Choice> around a text box (exceeds scan depth 16, XML depth ~47 <= 64).
    const deepAlt =
      `<mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">`.repeat(18) +
      `<w:r>${vmlBox(`<w:p>${run('Beyond alt depth 16')}</w:p>`)}</w:r>` +
      '</mc:Choice></mc:AlternateContent>'.repeat(18);

    // 18 nested block-level <w:moveTo> wrappers wrapping a text box (exceeds block depth 16, XML depth ~28 <= 64).
    const deepBlockBox =
      '<w:moveTo w:id="2">'.repeat(18) +
      `<w:p><w:r>${vmlBox(`<w:p>${run('Beyond block box depth 16')}</w:p>`)}</w:r></w:p>` +
      '</w:moveTo>'.repeat(18);

    const docx = buildSyntheticDocx({
      bodyXml: [
        `<w:p>${deepMoveTo}</w:p>`,
        deepTables,
        `<w:p>${deepAlt}</w:p>`,
        deepBlockBox,
        `<w:p>${run('Top-level sibling survives depth bound')}</w:p>`,
      ].join(''),
    });

    const result = await defaultDocumentConverterRegistry.convert(docx, { filename: 'deep-nesting.docx' });
    expect(result.markdown).toContain('Top-level sibling survives depth bound');
    expect(result.markdown).not.toContain('Beyond inline depth 16');
    expect(result.markdown).not.toContain('Beyond table depth 16');
    expect(result.markdown).not.toContain('Beyond alt depth 16');
    expect(result.markdown).not.toContain('Beyond block box depth 16');
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe('nesting_depth_limit');

    // Deeply nested suppressed w:del inside mc:Choice (>16 customXml wrappers) must NOT fall back to a shallow mc:Fallback copy.
    const deepSuppressedChoiceWithShallowFallback = buildSyntheticDocx({
      bodyXml:
        `<w:p><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">` +
        '<w:customXml>'.repeat(18) +
        '<w:del w:id="99"><w:r><w:delText>Deeply hidden deletion</w:delText></w:r></w:del>' +
        '</w:customXml>'.repeat(18) +
        `</mc:Choice><mc:Fallback>${run('Pre-deletion fallback copy must stay blocked')}</mc:Fallback></mc:AlternateContent></w:p>` +
        `<w:p>${run('Sibling after deep choice survives')}</w:p>`,
    });
    const deepFallbackRes = await defaultDocumentConverterRegistry.convert(
      deepSuppressedChoiceWithShallowFallback,
      { filename: 'deep-suppressed-choice.docx' },
    );
    expect(deepFallbackRes.markdown).toContain('Sibling after deep choice survives');
    expect(deepFallbackRes.markdown).not.toContain('Pre-deletion fallback copy must stay blocked');
    expect(deepFallbackRes.markdown).not.toContain('Deeply hidden deletion');
    expect(deepFallbackRes.truncated).toBe(true);
    expect(deepFallbackRes.truncatedReason).toBe('nesting_depth_limit');

    // XML nesting deeper than maxXmlDepth (64) remains terminally rejected by parseXmlSafe.
    const tooDeepXml = buildSyntheticDocx({
      bodyXml: '<w:moveTo w:id="1">'.repeat(70) + `<w:p>${run('Too deep XML')}</w:p>` + '</w:moveTo>'.repeat(70),
    });
    await expect(
      defaultDocumentConverterRegistry.convert(tooDeepXml, { filename: 'xml-depth-bomb.docx' }),
    ).rejects.toMatchObject({ code: 'document_limit_exceeded', docReason: 'xml_depth_limit' });
  });

  test('(g) wires currentConversionBudget()?.check() into post-parse recursive traversal and preserves XXE/ZIP/output-byte guards', async () => {
    const docx = buildSyntheticDocx({
      bodyXml: [
        `<w:p><w:moveTo w:id="1">${run('Moved')}</w:moveTo><w:fldSimple w:instr="DATE">${run('2026-12-21')}</w:fldSimple><w:r><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">${drawingBox(`<w:p>${run('Boxed body')}</w:p>`)}</mc:Choice><mc:Fallback>${vmlBox(`<w:p>${run('Boxed body')}</w:p>`)}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
        `<w:tbl><w:tr><w:tc><w:tbl><w:tr><w:tc><w:p>${run('Nested cell')}</w:p></w:tc></w:tr></w:tbl></w:tc></w:tr></w:tbl>`,
      ].join(''),
    });

    const converter = new DocxConverter();

    // 1. Verify post-parse traversal calls budget.check() repeatedly (not just ZIP/XML parsing or top-level block loop).
    let checksSinceLastParseCharge = 0;
    await runWithConversionBudget(DEFAULT_CONVERSION_LIMITS, (budget) => {
      const origCheck = budget.check.bind(budget);
      const origDecomp = budget.chargeDecompressed.bind(budget);
      const origNodes = budget.chargeXmlNodes.bind(budget);
      const origText = budget.chargeXmlTextBytes.bind(budget);
      budget.chargeDecompressed = (...args) => {
        origDecomp(...args);
        checksSinceLastParseCharge = 0;
      };
      budget.chargeXmlNodes = (...args) => {
        origNodes(...args);
        checksSinceLastParseCharge = 0;
      };
      budget.chargeXmlTextBytes = (...args) => {
        origText(...args);
        checksSinceLastParseCharge = 0;
      };
      budget.check = () => {
        checksSinceLastParseCharge++;
        origCheck();
      };
      return converter.convert(
        docx,
        { detectedContainer: 'zip', ooxmlFormat: 'docx', filename: 'budget-count.docx', extension: '.docx' },
        DEFAULT_CONVERSION_LIMITS,
      );
    });
    // Only 2 top-level body children exist; recursive inline/textbox/table checks must fire well beyond 20 times post-parse.
    expect(checksSinceLastParseCharge).toBeGreaterThan(20);

    // 2. Tripping ConversionBudget mid-traversal (strictly post-parse) aborts immediately without masking.
    const sentinel = new DocumentConversionError(
      'document_limit_exceeded',
      'Synthetic mid-traversal budget sentinel',
      'Reduce document size.',
      'synthetic_mid_traversal_budget',
    );
    await expect(
      runWithConversionBudget(DEFAULT_CONVERSION_LIMITS, (budget) => {
        const origCheck = budget.check.bind(budget);
        const origNodes = budget.chargeXmlNodes.bind(budget);
        const origText = budget.chargeXmlTextBytes.bind(budget);
        let postParseChecks = 0;
        budget.chargeXmlNodes = (...args) => {
          origNodes(...args);
          postParseChecks = 0;
        };
        budget.chargeXmlTextBytes = (...args) => {
          origText(...args);
          postParseChecks = 0;
        };
        budget.check = () => {
          postParseChecks++;
          if (postParseChecks > 8) {
            budget.trip(sentinel);
          }
          origCheck();
        };
        return converter.convert(
          docx,
          { detectedContainer: 'zip', ooxmlFormat: 'docx', filename: 'budget-trip.docx', extension: '.docx' },
          DEFAULT_CONVERSION_LIMITS,
        );
      }),
    ).rejects.toMatchObject({
      code: 'document_limit_exceeded',
      docReason: 'synthetic_mid_traversal_budget',
    });

    // 3. Output byte budget bounds text-box fan-out cleanly.
    const manyBoxes = Array.from({ length: 40 }, (_, i) =>
      `<w:p><w:r>${drawingBox(`<w:p>${run(`Box-${i}-${'X'.repeat(200)}`)}</w:p>`)}</w:r></w:p>`,
    ).join('');
    const boxBombDocx = buildSyntheticDocx({ bodyXml: manyBoxes });
    const bounded = await defaultDocumentConverterRegistry.convert(
      boxBombDocx,
      { filename: 'box-bomb.docx' },
      { maxOutputBytes: 1024 },
    );
    expect(bounded.truncated).toBe(true);
    expect(bounded.truncatedReason).toBe('output_byte_limit');
    expect(Buffer.byteLength(bounded.markdown, 'utf8')).toBeLessThanOrEqual(1024);

    // 4. XXE DOCTYPE and ZIP path traversal remain terminally refused.
    const xxeDocx = buildSyntheticZip([
      { name: '[Content_Types].xml', data: '<?xml version="1.0"?><Types/>' },
      { name: 'word/document.xml', data: '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe "boom">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>' },
    ]);
    await expect(
      defaultDocumentConverterRegistry.convert(xxeDocx, { filename: 'xxe.docx' }),
    ).rejects.toMatchObject({ code: 'document_unreadable' });

    const traversalDocx = buildSyntheticZip([
      { name: '../escape.xml', data: '<x/>' },
      { name: 'word/document.xml', data: '<?xml version="1.0"?><w:document><w:body/></w:document>' },
    ]);
    await expect(
      defaultDocumentConverterRegistry.convert(traversalDocx, { filename: 'escape.docx' }),
    ).rejects.toMatchObject({ code: 'document_unsupported', docReason: 'zip_path_traversal' });
  });

  test('(h) fails closed across multi-Choice suppression/depth cutoff, avoids branchCache poisoning, extracts footnote text boxes, and covers hyperlink/block/table AlternateContent', async () => {
    // 1. Multi-Choice fail-closed: suppressed or depth-limited Choice 1 must NOT fall through to Choice 2 or Fallback.
    const multiChoiceDocx = buildSyntheticDocx({
      bodyXml: [
        `<w:p><mc:AlternateContent ${MC_NS}><mc:Choice Requires="w16"><w:del w:id="60"><w:r><w:delText>Deleted in choice 1</w:delText></w:r></w:del></mc:Choice><mc:Choice Requires="wps">${run('Stale choice 2 ghost')}</mc:Choice><mc:Fallback>${run('Stale fallback ghost')}</mc:Fallback></mc:AlternateContent></w:p>`,
        `<w:p><mc:AlternateContent ${MC_NS}><mc:Choice Requires="w16">${'<w:customXml>'.repeat(18)}<w:del w:id="61"><w:r><w:delText>Deep deleted in choice 1</w:delText></w:r></w:del>${'</w:customXml>'.repeat(18)}</mc:Choice><mc:Choice Requires="wps">${run('Stale choice 2 after deep choice 1')}</mc:Choice></mc:AlternateContent></w:p>`,
        `<w:p>${run('Surviving sibling paragraph')}</w:p>`,
      ].join(''),
    });
    const multiRes = await defaultDocumentConverterRegistry.convert(multiChoiceDocx, { filename: 'multi-choice.docx' });
    expect(multiRes.markdown).toContain('Surviving sibling paragraph');
    expect(multiRes.markdown).not.toContain('Deleted in choice 1');
    expect(multiRes.markdown).not.toContain('Stale choice 2 ghost');
    expect(multiRes.markdown).not.toContain('Stale fallback ghost');
    expect(multiRes.markdown).not.toContain('Deep deleted in choice 1');
    expect(multiRes.markdown).not.toContain('Stale choice 2 after deep choice 1');
    expect(multiRes.truncated).toBe(true);
    expect(multiRes.truncatedReason).toBe('nesting_depth_limit');

    // 2. Block mc:AlternateContent wrapping a table with 12 nested w:moveTo + inner AlternateContent inside w:tc
    // must NOT poison branchCache at speculative depth 17 when renderTable reaches it at cell depth 13 <= 16.
    const nestedAltTableDocx = buildSyntheticDocx({
      bodyXml:
        `<mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:tbl><w:tr><w:tc>` +
        '<w:moveTo w:id="70">'.repeat(12) +
        `<mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:p>${run('Inner cell choice preserved')}</w:p></mc:Choice><mc:Fallback><w:p>${run('Inner cell fallback unused')}</w:p></mc:Fallback></mc:AlternateContent>` +
        '</w:moveTo>'.repeat(12) +
        `<w:p>${run('Trailing outer cell text')}</w:p></w:tc></w:tr></w:tbl></mc:Choice><mc:Fallback><w:p>${run('Outer fallback unused')}</w:p></mc:Fallback></mc:AlternateContent>`,
    });
    const tableAltRes = await defaultDocumentConverterRegistry.convert(nestedAltTableDocx, { filename: 'nested-alt-table.docx' });
    expect(tableAltRes.truncated ?? false).toBe(false);
    expect(tableAltRes.markdown).toContain('Inner cell choice preserved');
    expect(tableAltRes.markdown).toContain('Trailing outer cell text');
    expect(tableAltRes.markdown).not.toContain('Inner cell fallback unused');
    expect(tableAltRes.markdown).not.toContain('Outer fallback unused');

    // 3. Footnote with mc:AlternateContent (Choice = DrawingML textbox, Fallback = inline run) preserves footnote text once.
    const footnoteBoxDocx = buildSyntheticDocx({
      bodyXml: `<w:p>${run('Main body')}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`,
      footnotesXml:
        `<?xml version="1.0" encoding="UTF-8"?><w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ${MC_NS}>` +
        `<w:footnote w:id="1"><w:p><w:r><mc:AlternateContent><mc:Choice Requires="wps">${drawingBox(`<w:p>${run('Footnote boxed note once')}<w:del w:id="71"><w:r><w:delText>Footnote deleted ghost</w:delText></w:r></w:del></w:p>`)}</mc:Choice><mc:Fallback>${run('Footnote fallback unused')}</mc:Fallback></mc:AlternateContent></w:r></w:p></w:footnote>` +
        '</w:footnotes>',
    });
    const fnRes = await defaultDocumentConverterRegistry.convert(footnoteBoxDocx, { filename: 'footnote-box.docx' });
    expect(fnRes.truncated ?? false).toBe(false);
    expect(fnRes.markdown).toContain('## Footnotes');
    expect(fnRes.markdown.split('Footnote boxed note once').length - 1).toBe(1);
    expect(fnRes.markdown).not.toContain('Footnote deleted ghost');
    expect(fnRes.markdown).not.toContain('Footnote fallback unused');

    // 4. Hyperlink wrapper/deletion/AlternateContent/depth handling + w:tbl/w:tr/w:tc AlternateContent boundaries.
    const hyperlinkAndTableAltDocx = buildSyntheticDocx({
      bodyXml: [
        '<w:p><w:hyperlink r:id="rId1">',
        `<w:moveTo w:id="80">${run('Moved ')}</w:moveTo>`,
        `<w:sdt><w:sdtContent>${run('Control ')}</w:sdtContent></w:sdt>`,
        `<w:dir w:val="rtl">${rtlRun('שלום ')}</w:dir>`,
        `<mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">${run('LinkChoice')}</mc:Choice><mc:Fallback>${run('LinkFallback')}</mc:Fallback></mc:AlternateContent>`,
        '<w:del w:id="81"><w:r><w:delText>DeletedLinkGhost</w:delText></w:r></w:del>',
        '<w:moveFrom w:id="82"><w:r><w:t>MovedFromLinkGhost</w:t></w:r></w:moveFrom>',
        '</w:hyperlink></w:p>',
        `<w:tbl><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:tr><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:tc><w:p>${run('RowAndCellAltChoice')}</w:p></w:tc></mc:Choice><mc:Fallback><w:tc><w:p>${run('CellAltFallback')}</w:p></w:tc></mc:Fallback></mc:AlternateContent></w:tr></mc:Choice><mc:Fallback><w:tr><w:tc><w:p>${run('RowAltFallback')}</w:p></w:tc></w:tr></mc:Fallback></mc:AlternateContent></w:tbl>`,
      ].join(''),
      relsXml:
        '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://acme.example/docs" TargetMode="External"/>' +
        '</Relationships>',
    });
    const hlRes = await defaultDocumentConverterRegistry.convert(hyperlinkAndTableAltDocx, { filename: 'hyperlink-table-alt.docx' });
    expect(hlRes.truncated ?? false).toBe(false);
    expect(hlRes.markdown).toContain('[Moved Control שלום LinkChoice](https://acme.example/docs)');
    expect(hlRes.markdown).not.toContain('LinkFallback');
    expect(hlRes.markdown).not.toContain('DeletedLinkGhost');
    expect(hlRes.markdown).not.toContain('MovedFromLinkGhost');
    expect(hlRes.markdown).toContain('RowAndCellAltChoice');
    expect(hlRes.markdown).not.toContain('CellAltFallback');
    expect(hlRes.markdown).not.toContain('RowAltFallback');
  });

  test('(i) indeterminate outranks suppressed in mergeBranchProbe so w:del + deep subtree never poisons branchCache or masks nesting_depth_limit', async () => {
    // 1. Outer block AlternateContent wrapping a table cell whose inner Choice mixes w:del + 10x w:moveTo at legal cell depth 14
    // must NOT poison branchCache/probeCache during speculative outer probing.
    const mixedCellDocx = buildSyntheticDocx({
      bodyXml:
        `<mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:tbl><w:tr><w:tc>` +
        '<w:moveTo w:id="90">'.repeat(3) +
        `<mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:del w:id="91"><w:p><w:r><w:delText>Deleted in cell choice</w:delText></w:r></w:p></w:del>` +
        '<w:moveTo w:id="92">'.repeat(10) +
        `<w:p>${run('Active cell depth 14')}</w:p>` +
        '</w:moveTo>'.repeat(10) +
        `</mc:Choice><mc:Fallback><w:p>${run('Cell fallback ghost')}</w:p></mc:Fallback></mc:AlternateContent>` +
        '</w:moveTo>'.repeat(3) +
        `<w:p>${run('Trailing cell paragraph')}</w:p></w:tc></w:tr></w:tbl></mc:Choice></mc:AlternateContent>`,
    });
    const cellRes = await defaultDocumentConverterRegistry.convert(mixedCellDocx, { filename: 'mix-cell.docx' });
    expect(cellRes.markdown).toContain('Active cell depth 14');
    expect(cellRes.markdown).toContain('Trailing cell paragraph');
    expect(cellRes.markdown).not.toContain('Deleted in cell choice');
    expect(cellRes.markdown).not.toContain('Cell fallback ghost');
    expect(cellRes.truncated ?? false).toBe(false);

    // 2. Standalone Choice mixing w:del with >16-deep active wrappers must fail closed (no Fallback resurrection)
    // AND report nesting_depth_limit instead of silently dropping with truncated: false.
    const standaloneMixedDocx = buildSyntheticDocx({
      bodyXml:
        `<w:p><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps"><w:del w:id="93"><w:r><w:delText>Deleted inline</w:delText></w:r></w:del>` +
        '<w:moveTo w:id="94">'.repeat(18) +
        run('Too deep active text') +
        '</w:moveTo>'.repeat(18) +
        `</mc:Choice><mc:Fallback>${run('Fallback must not resurrect')}</mc:Fallback></mc:AlternateContent></w:p>`,
    });
    const standaloneRes = await defaultDocumentConverterRegistry.convert(standaloneMixedDocx, { filename: 'mix-standalone.docx' });
    expect(standaloneRes.markdown).not.toContain('Deleted inline');
    expect(standaloneRes.markdown).not.toContain('Too deep active text');
    expect(standaloneRes.markdown).not.toContain('Fallback must not resurrect');
    expect(standaloneRes.truncated).toBe(true);
    expect(standaloneRes.truncatedReason).toBe('nesting_depth_limit');
  });
});

describe('DOCX safeguards end-to-end across capture CLI and untrusted webhook ingestion (PGLite)', () => {
  let engine: PGLiteEngine;
  let tmpRoot: string;

  beforeAll(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gbrain-docx-e2e-13073-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 30_000);

  afterAll(async () => {
    await engine.disconnect();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }, 30_000);

  test('gbrain capture --file and untrusted webhook ingest_capture preserve active wrapper text and exclude deleted text', async () => {
    const docxBytes = buildSyntheticDocx({
      title: 'Acme Contract Review',
      bodyXml: [
        `<w:moveTo w:id="1"><w:p>${run('Moved clause active')}</w:p></w:moveTo>`,
        `<w:p><w:fldSimple w:instr="MERGEFIELD Ref">${run('REF-991')}</w:fldSimple><w:dir w:val="rtl">${rtlRun('שלום')}</w:dir><w:del w:id="2"><w:r><w:delText>Deleted clause secret</w:delText></w:r></w:del><w:r><mc:AlternateContent ${MC_NS}><mc:Choice Requires="wps">${drawingBox(`<w:p>${run('Sidebar single emit')}</w:p>`)}</mc:Choice><mc:Fallback>${vmlBox(`<w:p>${run('Sidebar single emit')}</w:p>`)}</mc:Fallback></mc:AlternateContent></w:r></w:p>`,
      ].join(''),
    });

    // 1. Local capture CLI path
    const docxPath = path.join(tmpRoot, 'contract-review.docx');
    fs.writeFileSync(docxPath, docxBytes);
    await runCapture(engine, ['--file', docxPath, '--slug', 'captured-contract-13073', '--json']);
    const capturedPage = await engine.getPage('captured-contract-13073', { sourceId: 'default' });
    expect(capturedPage).not.toBeNull();
    expect(capturedPage!.compiled_truth).toContain('Moved clause active');
    expect(capturedPage!.compiled_truth).toContain('REF-991');
    expect(capturedPage!.compiled_truth).toContain('שלום');
    expect(capturedPage!.compiled_truth.split('Sidebar single emit').length - 1).toBe(1);
    expect(capturedPage!.compiled_truth).not.toContain('Deleted clause secret');

    // 2. Private snapshot ingest_capture path + fail-closed confinement on untrusted_payload: true
    const snapshotDir = path.join(tmpRoot, 'snapshots');
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    const sha256 = createHash('sha256').update(docxBytes).digest('hex');
    const snap = await writeImmutableSnapshot(snapshotDir, docxBytes, sha256);
    const handler = makeIngestCaptureHandler(engine, { snapshotDir });

    const snapPointer = `snapshot:sha256:${snap.sha256}`;
    const trustedJob = {
      id: 'job-docx-13073',
      type: 'ingest_capture',
      status: 'running',
      attempts: 1,
      max_attempts: 3,
      data: {
        slug: 'inbox/contract-13073',
        event: {
          source_id: 'inbox-folder',
          source_kind: 'inbox-folder',
          source_uri: 'inbox://contract-review.docx',
          received_at: '2026-12-21T18:00:00.000Z',
          content: snapPointer,
          content_hash: computeContentHash(snapPointer),
          content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          untrusted_payload: false,
          metadata: {
            original_filename: 'contract-review.docx',
            snapshot_sha256: snap.sha256,
            is_text: false,
          },
        },
      },
    } as unknown as MinionJobContext;

    const ingested = await handler(trustedJob);
    expect(ingested.status).toBe('imported');
    const ingestedPage = await engine.getPage('inbox/contract-13073', { sourceId: 'default' });
    expect(ingestedPage).not.toBeNull();
    expect(ingestedPage!.compiled_truth).toContain('Moved clause active');
    expect(ingestedPage!.compiled_truth).toContain('REF-991');
    expect(ingestedPage!.compiled_truth).toContain('שלום');
    expect(ingestedPage!.compiled_truth.split('Sidebar single emit').length - 1).toBe(1);
    expect(ingestedPage!.compiled_truth).not.toContain('Deleted clause secret');

    // Untrusted webhook payloads remain fail-closed against snapshot pointers.
    const untrustedJob = {
      id: 'job-docx-13073-untrusted',
      type: 'ingest_capture',
      status: 'running',
      attempts: 1,
      max_attempts: 3,
      data: {
        slug: 'webhook/contract-13073-denied',
        event: {
          source_id: 'webhook-acme',
          source_kind: 'webhook',
          source_uri: 'webhook://acme-example/doc-1',
          received_at: '2026-12-21T18:00:00.000Z',
          content: snapPointer,
          content_hash: computeContentHash(snapPointer),
          content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          untrusted_payload: true,
          metadata: {
            original_filename: 'contract-review.docx',
            snapshot_sha256: snap.sha256,
            is_text: false,
          },
        },
      },
    } as unknown as MinionJobContext;
    await expect(handler(untrustedJob)).rejects.toThrow();
    expect(await engine.getPage('webhook/contract-13073-denied', { sourceId: 'default' })).toBeNull();
  });
});
