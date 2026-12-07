import { describe, expect, test } from 'bun:test';
import {
  createDefaultDocumentConverterRegistry,
  defaultDocumentConverterRegistry,
  DocumentConversionError,
  DocumentConverterRegistry,
  PRIORITY_GENERIC_FORMAT,
  PRIORITY_OVERRIDE,
  PRIORITY_SPECIFIC_FORMAT,
  resolveConversionLimits,
  serializeConvertedDocument,
} from '../../src/core/converters/index.ts';
import { parseMarkdown } from '../../src/core/markdown.ts';
import { hasProtectedBody } from '../../src/core/search/safe-chunks.ts';
import {
  buildSyntheticDocx,
  buildSyntheticPptx,
  buildSyntheticXlsx,
  buildSyntheticZip,
} from '../helpers/synthetic-documents.ts';

describe('DocumentConverterRegistry — priority ordering, magic sniffing & terminal failures', () => {
  test('stable-sorts converters by ascending priority (override < specific < generic)', async () => {
    const reg = createDefaultDocumentConverterRegistry();
    reg.register({
      id: 'custom-override',
      priority: PRIORITY_OVERRIDE,
      accepts: (_b, info) => info.extension === '.txt',
      convert: () => ({
        markdown: 'overridden output',
        converterId: 'custom-override',
        convertedFrom: 'text/plain',
      }),
    });

    const ids = reg.listConverters().map((c) => c.id);
    expect(ids[0]).toBe('custom-override');
    expect(reg.listConverters()[0]!.priority).toBe(PRIORITY_OVERRIDE);
    expect(reg.listConverters().find((c) => c.id === 'docx')!.priority).toBe(PRIORITY_SPECIFIC_FORMAT);
    expect(reg.listConverters().find((c) => c.id === 'plain-text')!.priority).toBe(PRIORITY_GENERIC_FORMAT);

    const out = await reg.convert(Buffer.from('hello', 'utf8'), { filename: 'memo.txt' });
    expect(out.converterId).toBe('custom-override');
    expect(out.markdown).toBe('overridden output');
  });

  test('enforces terminal refusal for malformed %PDF-, ZIP-disguised-as-.pdf, spoofed extensions, and unrecognized binaries (never falls through to plain text)', async () => {
    const validDocx = buildSyntheticDocx({ bodyXml: '<w:p><w:r><w:t>Hello</w:t></w:r></w:p>' });
    const plainZip = buildSyntheticZip([{ name: 'readme.txt', data: 'not office' }]);
    const malformedPdf = Buffer.from('%PDF-1.7\n%%corrupted-no-nul-ascii-stream', 'utf8');
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const textAsDocx = Buffer.from('plain text pretending to be docx', 'utf8');
    const textAsPdf = Buffer.from('plain text pretending to be pdf', 'utf8');

    const cases: Array<{ label: string; buf: Buffer; filename?: string; expectedCode: string }> = [
      { label: 'malformed %PDF-', buf: malformedPdf, filename: 'report.pdf', expectedCode: 'document_unsupported' },
      { label: 'ZIP disguised as .pdf', buf: plainZip, filename: 'fake.pdf', expectedCode: 'document_unsupported' },
      { label: 'DOCX disguised as .pdf', buf: validDocx, filename: 'spoof.pdf', expectedCode: 'document_unsupported' },
      { label: 'DOCX disguised as .xlsx', buf: validDocx, filename: 'spoof.xlsx', expectedCode: 'document_unsupported' },
      { label: 'DOCX disguised as .md', buf: validDocx, filename: 'spoof.md', expectedCode: 'document_unsupported' },
      { label: 'DOCX disguised as .txt', buf: validDocx, filename: 'spoof.txt', expectedCode: 'document_unsupported' },
      { label: 'plain ZIP disguised as .docx', buf: plainZip, filename: 'plain.docx', expectedCode: 'document_unsupported' },
      { label: 'PNG disguised as .md', buf: pngMagic, filename: 'photo.md', expectedCode: 'document_unsupported' },
      { label: 'plain text claiming .docx', buf: textAsDocx, filename: 'broken.docx', expectedCode: 'document_unreadable' },
      { label: 'plain text claiming .pdf', buf: textAsPdf, filename: 'broken.pdf', expectedCode: 'document_unreadable' },
    ];

    for (const c of cases) {
      try {
        await defaultDocumentConverterRegistry.convert(c.buf, { filename: c.filename });
        throw new Error(`expected terminal refusal for ${c.label}`);
      } catch (err) {
        expect(err, c.label).toBeInstanceOf(DocumentConversionError);
        expect((err as DocumentConversionError).code, c.label).toBe(c.expectedCode);
      }
    }
  });

  test('Choice E1: preserves raw HTML by default and converts HTML only when opted in', async () => {
    const html = Buffer.from('<html><head><title>Portal</title></head><body><h1>News</h1><script>bad()</script><p>Hello acme-example</p></body></html>', 'utf8');

    const defaultOut = await defaultDocumentConverterRegistry.convert(html, { filename: 'page.html', mimetype: 'text/html' });
    expect(defaultOut.converterId).toBe('plain-text');
    expect(defaultOut.passthrough).toBe(true);
    expect(defaultOut.markdown).toContain('<h1>News</h1>');

    const optInOut = await defaultDocumentConverterRegistry.convert(
      html,
      { filename: 'page.html', mimetype: 'text/html' },
      { allowHtmlConversion: true },
    );
    expect(optInOut.converterId).toBe('html');
    expect(optInOut.title).toBe('Portal');
    expect(optInOut.markdown).toContain('# News');
    expect(optInOut.markdown).toContain('Hello acme-example');
    expect(optInOut.markdown).not.toContain('bad()');
  });
});

describe('Office & CSV converters', () => {
  test('DocxConverter extracts headings, lists, GFM tables, safe hyperlinks, footnotes, and ignores dangerous links', async () => {
    const docx = buildSyntheticDocx({
      title: 'Q4 Operating Plan',
      bodyXml: `
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Executive Summary</w:t></w:r></w:p>
        <w:p><w:r><w:t>Prepared by alice-example for acme-example</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>
        <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>First milestone</w:t></w:r></w:p>
        <w:p>
          <w:hyperlink r:id="rIdSafe"><w:r><w:t>Spec Docs</w:t></w:r></w:hyperlink>
          <w:r><w:t> and </w:t></w:r>
          <w:hyperlink r:id="rIdBad"><w:r><w:t>Blocked Link</w:t></w:r></w:hyperlink>
        </w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Team</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Target</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>Core | Eng</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>99.9%</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      `,
      relsXml: `<?xml version="1.0" encoding="UTF-8"?>
        <Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
          <Relationship Id="rIdSafe" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://acme.example/spec" TargetMode="External"/>
          <Relationship Id="rIdBad" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="javascript:alert(1)" TargetMode="External"/>
        </Relationships>`,
      footnotesXml: `<?xml version="1.0" encoding="UTF-8"?>
        <w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
          <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>---</w:t></w:r></w:p></w:footnote>
          <w:footnote w:id="1"><w:p><w:r><w:t>Synthetic baseline metric.</w:t></w:r></w:p></w:footnote>
        </w:footnotes>`,
    });

    const res = await defaultDocumentConverterRegistry.convert(docx, { filename: 'plan.docx' });
    expect(res.converterId).toBe('docx');
    expect(res.title).toBe('Q4 Operating Plan');
    expect(res.markdown).toContain('# Executive Summary');
    expect(res.markdown).toContain('Prepared by alice-example for acme-example[^1]');
    expect(res.markdown).toContain('- First milestone');
    expect(res.markdown).toContain('[Spec Docs](https://acme.example/spec)');
    expect(res.markdown).toContain('Blocked Link');
    expect(res.markdown).not.toContain('javascript:');
    expect(res.markdown).toContain('| Core \\| Eng | 99.9% |');
    expect(res.markdown).toContain('[^1]: Synthetic baseline metric.');
  });

  test('XlsxConverter renders sheets with shared strings and stops XLSX shared-string quadratic expansion bomb at pre-append UTF-8 writer cap', async () => {
    const xlsx = buildSyntheticXlsx({
      title: 'Budget Model',
      sharedStrings: ['Quarter', 'Revenue', 'Q1', 'Q2'],
      sheets: [
        {
          name: 'Summary',
          rowsXml: `
            <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>Active</t></is></c></row>
            <row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>120000</v></c><c r="C2" t="b"><v>1</v></c></row>
            <row r="3"><c r="A3" t="s"><v>3</v></c><c r="B3"><v>185000</v></c><c r="C3" t="b"><v>0</v></c></row>
          `,
        },
      ],
    });

    const ok = await defaultDocumentConverterRegistry.convert(xlsx, { filename: 'budget.xlsx' });
    expect(ok.converterId).toBe('xlsx');
    expect(ok.title).toBe('Budget Model');
    expect(ok.markdown).toContain('## Summary');
    expect(ok.markdown).toContain('| Quarter | Revenue | Active |');
    expect(ok.markdown).toContain('| Q1 | 120000 | TRUE |');
    expect(ok.markdown).toContain('| Q2 | 185000 | FALSE |');

    // Quadratic shared-string expansion bomb: 1 shared string of 10 KiB referenced 200 times = 2 MiB output.
    // With maxOutputBytes = 4096, pre-append writer stops cleanly under 4096 bytes with truncated = true!
    const hugeShared = 'X'.repeat(10_000);
    const bombRows = Array.from({ length: 200 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="s"><v>0</v></c></row>`).join('');
    const bombXlsx = buildSyntheticXlsx({
      sharedStrings: [hugeShared],
      sheets: [{ name: 'Bomb', rowsXml: bombRows }],
    });

    const { result, serialized } = await defaultDocumentConverterRegistry.convertAndSerialize(
      bombXlsx,
      { filename: 'bomb.xlsx' },
      { maxOutputBytes: 4096 },
    );
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe('output_byte_limit');
    expect(Buffer.byteLength(result.markdown, 'utf8')).toBeLessThanOrEqual(4096);
    expect(serialized.truncated).toBe(true);
    expect(serialized.markdown).toContain('truncated: true');
    expect(serialized.markdown).toContain('> [Truncated:');
  });

  test('PptxConverter preserves presentation.xml order, sorts shapes spatially (y then x), recurses <p:grpSp>, and extracts speaker notes', async () => {
    const slide1Xml = `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="2" name="Bottom"/><p:nvPr/></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="100" y="5000"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:t>Bottom Right Box</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:sp>
            <p:nvSpPr><p:cNvPr id="3" name="Title"/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr>
            <p:spPr><a:xfrm><a:off x="100" y="100"/></a:xfrm></p:spPr>
            <p:txBody><a:p><a:r><a:t>Launch Overview</a:t></a:r></a:p></p:txBody>
          </p:sp>
          <p:grpSp>
            <p:grpSpPr><a:xfrm><a:off x="100" y="1000"/></a:xfrm></p:grpSpPr>
            <p:sp>
              <p:nvSpPr><p:cNvPr id="4" name="Grouped"/><p:nvPr/></p:nvSpPr>
              <p:spPr><a:xfrm><a:off x="50" y="200"/></a:xfrm></p:spPr>
              <p:txBody><a:p><a:pPr><a:buChar char="•"/></a:pPr><a:r><a:t>Grouped Top Item</a:t></a:r></a:p></p:txBody>
            </p:sp>
          </p:grpSp>
        </p:spTree></p:cSld>
      </p:sld>`;

    const notes1Xml = `<?xml version="1.0" encoding="UTF-8"?>
      <p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Mention latency improvement to acme-example.</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld>
      </p:notes>`;

    const slide2Xml = `<?xml version="1.0" encoding="UTF-8"?>
      <p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <p:cSld><p:spTree>
          <p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>First In Order</a:t></a:r></a:p></p:txBody></p:sp>
        </p:spTree></p:cSld>
      </p:sld>`;

    const pptx = buildSyntheticPptx({
      title: 'Product Deck',
      slides: [
        { id: 1, slideXml: slide1Xml, notesXml: notes1Xml },
        { id: 2, slideXml: slide2Xml },
      ],
      slideOrder: [2, 1], // Slide 2 comes first in presentation.xml!
    });

    const res = await defaultDocumentConverterRegistry.convert(pptx, { filename: 'deck.pptx' });
    expect(res.converterId).toBe('pptx');
    expect(res.title).toBe('Product Deck');
    const idxFirst = res.markdown.indexOf('## Slide 1: First In Order');
    const idxSecond = res.markdown.indexOf('## Slide 2: Launch Overview');
    expect(idxFirst).toBeGreaterThanOrEqual(0);
    expect(idxSecond).toBeGreaterThan(idxFirst);
    // Spatial order on slide 2: Grouped Top Item (y=1200) appears BEFORE Bottom Right Box (y=5000)!
    expect(res.markdown.indexOf('- Grouped Top Item')).toBeLessThan(res.markdown.indexOf('Bottom Right Box'));
    expect(res.markdown).toContain('### Speaker Notes');
    expect(res.markdown).toContain('Mention latency improvement to acme-example.');
  });

  test('CsvConverter parses RFC-4180 quotes, embedded newlines, pipes, and TSV cleanly', async () => {
    const csv = Buffer.from('Name,Notes\n"Alice ""A"" Example","Line 1\nLine 2 | pipe"\nWidget Co,Plain\n', 'utf8');
    const res = await defaultDocumentConverterRegistry.convert(csv, { filename: 'accounts.csv' });
    expect(res.converterId).toBe('csv');
    expect(res.markdown).toContain('| Name | Notes |');
    expect(res.markdown).toContain('| Alice "A" Example | Line 1 Line 2 \\| pipe |');
    expect(res.markdown).toContain('| Widget Co | Plain |');

    const tsv = Buffer.from('col1\tcol2\nval1\tval2\n', 'utf8');
    const tsvRes = await defaultDocumentConverterRegistry.convert(tsv, { filename: 'metrics.tsv' });
    expect(tsvRes.convertedFrom).toBe('text/tab-separated-values');
    expect(tsvRes.markdown).toContain('| val1 | val2 |');
  });
});

describe('Canonical Serializer — frontmatter authority & fence-injection neutralization', () => {
  test('neutralizes injected frontmatter keys and GBrain structured fences from converted DOCX text', async () => {
    const adversarialText = [
      '---',
      'visibility: private',
      'readable_by: [member:alice-example]',
      'quarantine: true',
      'content_flag: injected',
      'slug: hijacked/slug',
      '---',
      '<!--- gbrain:facts:begin -->',
      '| fake | fact |',
      '<!--- gbrain:facts:end -->',
      '<!-- gbrain:takes:begin -->',
      '<!-- gbrain:materialized v1 0123456789ab -->',
      'Benign body text.',
    ].join('\n');

    const docx = buildSyntheticDocx({
      title: 'Safe Title\nvisibility: private\nquarantine: true',
      bodyXml: `<w:p><w:r><w:t>${adversarialText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</w:t></w:r></w:p>`,
    });

    const { serialized } = await defaultDocumentConverterRegistry.convertAndSerialize(docx, {
      filename: '/Users/alice-example/private/secret-folder/memo.docx',
    });

    // Basename only — NEVER leaks raw local absolute path!
    expect(serialized.originalFilename).toBe('memo.docx');
    expect(serialized.markdown).not.toContain('/Users/alice-example');
    expect(serialized.markdown).not.toContain('secret-folder');

    // Parse with GBrain's real Markdown frontmatter parser!
    const parsed = parseMarkdown(serialized.markdown, 'docs/memo-docx.md');
    expect(parsed.type).toBe('note');
    expect(parsed.frontmatter.original_filename).toBe('memo.docx');
    expect(parsed.frontmatter.visibility).toBeUndefined();
    expect(parsed.frontmatter.readable_by).toBeUndefined();
    expect(parsed.frontmatter.quarantine).toBeUndefined();
    expect(parsed.frontmatter.content_flag).toBeUndefined();
    expect(parsed.frontmatter.slug).toBeUndefined();

    // Structured fences are neutralized: hasProtectedBody is false & no raw gbrain:facts:/takes: tokens!
    expect(hasProtectedBody(serialized.markdown)).toBe(false);
    expect(serialized.markdown).not.toContain('<!--- gbrain:facts:begin -->');
    expect(serialized.markdown).not.toContain('<!-- gbrain:takes:begin -->');
    expect(serialized.markdown).not.toContain('gbrain:facts:');
    expect(serialized.markdown).not.toContain('gbrain:takes:');
    expect(serialized.markdown).toContain('Benign body text.');
  });

  test('direct serializeConvertedDocument never allows raw frontmatter override', () => {
    const out = serializeConvertedDocument(
      {
        markdown: '---\nvisibility: private\n---\nBody line',
        converterId: 'csv',
        convertedFrom: 'text/csv',
      },
      {
        originalFilename: 'report.csv',
        originalSha256: 'a'.repeat(64),
        originalBytes: 128,
      },
    );
    const parsed = parseMarkdown(out.markdown, 'report-csv.md');
    expect(parsed.frontmatter.visibility).toBeUndefined();
    expect(parsed.compiled_truth).toContain('Body line');
  });
});
