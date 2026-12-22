/**
 * #13162: a converted document keeps the values and text a person sees in it.
 *
 * XLSX: a date cell stores a serial number; only its number format in `xl/styles.xml` says it is a date.
 * PPTX: SmartArt text sits in `ppt/diagrams/dataN.xml`, not in the slide.
 * DOCX: the id of a heading style is localized; its name in `word/styles.xml` is not.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runCapture } from '../../src/commands/capture.ts';
import { runImport } from '../../src/commands/import.ts';
import { defaultDocumentConverterRegistry } from '../../src/core/converters/index.ts';
import { runWithConversionBudget } from '../../src/core/converters/budget.ts';
import { SafeZipReader } from '../../src/core/converters/guards/zip-guard.ts';
import { type ConversionBudgetLimits, DocumentConversionError, resolveConversionLimits } from '../../src/core/converters/types.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { resetPgliteState, resetPgliteStateNarrow } from '../helpers/reset-pglite.ts';
import {
  buildSyntheticDocx,
  buildSyntheticPptx,
  buildSyntheticXlsx,
  buildSyntheticZip,
  type ZipEntrySpec,
} from '../helpers/synthetic-documents.ts';
import { testBackends } from '../helpers/test-backends.ts';

const HEAD = '<?xml version="1.0" encoding="UTF-8"?>';
const S_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const P_NS = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const A_NS = 'http://schemas.openxmlformats.org/drawingml/2006/main';
const DGM_NS = 'http://schemas.openxmlformats.org/drawingml/2006/diagram';
const R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';

const convert = (bytes: Buffer, filename: string, limits?: Partial<ConversionBudgetLimits>) =>
  defaultDocumentConverterRegistry.convert(bytes, { filename }, limits);
const bodyLines = (markdown: string): string[] => markdown.split('\n').filter((l) => l.trim().length > 0);

/** A cell format: a built-in id, or a custom format code. */
type CellFormat = number | string;

const xmlAttr = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function stylesXml(formats: readonly CellFormat[], extra = ''): string {
  const ids = formats.map((f, i) => (typeof f === 'number' ? f : 164 + i));
  const numFmts = formats
    .map((f, i) => (typeof f === 'string' ? `<numFmt numFmtId="${ids[i]}" formatCode="${xmlAttr(f)}"/>` : ''))
    .join('');
  // cellStyleXfs comes first in a real file and must not be mistaken for the cell formats.
  return `${HEAD}<styleSheet xmlns="${S_NS}"><numFmts>${numFmts}</numFmts><fonts><font/></fonts>`
    + `<cellStyleXfs><xf numFmtId="14"/><xf numFmtId="9"/></cellStyleXfs>`
    + `<cellXfs>${ids.map((id) => `<xf numFmtId="${id}" applyNumberFormat="1"/>`).join('')}</cellXfs>`
    + `<cellStyles><cellStyle name="Normal" xfId="0"/></cellStyles>${extra}</styleSheet>`;
}

function workbookOf(
  cells: ReadonlyArray<readonly [CellFormat, number | string]>,
  opts: { workbookPrXml?: string; stylesPath?: string } = {},
): Buffer {
  const cellXml = cells.map(([, v], i) => `<c s="${i + 1}"><v>${v}</v></c>`).join('');
  return buildSyntheticXlsx({
    ...opts,
    stylesXml: stylesXml([0, ...cells.map(([f]) => f)]),
    sheets: [{ name: 'Data', rowsXml: `<row r="1"><c t="inlineStr"><is><t>acme-example</t></is></c>${cellXml}</row>` }],
  });
}

async function cellsOf(...args: Parameters<typeof workbookOf>): Promise<string[]> {
  const { markdown, truncated } = await convert(workbookOf(...args), 'data.xlsx');
  expect(truncated).toBe(false);
  const row = markdown.split('\n').find((line) => line.includes('acme-example'))!;
  return row.split('|').map((cell) => cell.trim()).slice(2, -1);
}

const DATE_1904 = { workbookPrXml: '<workbookPr date1904="1"/>' };

describe('XLSX dates, times, durations and percentages', () => {
  test('dates in the 1900 system, from built-in and custom formats', async () => {
    expect(await cellsOf([
      [14, 46098], ['yyyy\\-mm\\-dd', 46098], ['[$-409]d\\-mmm\\-yy;@', 45992], ['dd/mm/yyyy;;', 46098],
      ['[$-F800]dddd\\,\\ mmmm\\ dd\\,\\ yyyy', 46098], ['yyyy"年"m"月"d"日"', 46098], [31, 46098], [17, 46082],
    ])).toEqual([
      '2026-03-17', '2026-03-17', '2025-12-01', '2026-03-17', '2026-03-17', '2026-03-17', '2026-03-17', '2026-03-01',
    ]);
  });

  test('the 1900 system counts a 29 February that never was, and day 0 is no date', async () => {
    expect(await cellsOf([[14, 1], [14, 59], [14, 60], [14, 61], [14, 0], [14, 2958465]]))
      .toEqual(['1900-01-01', '1900-02-28', '1900-02-29', '1900-03-01', '0', '9999-12-31']);
  });

  test('dates in the 1904 system', async () => {
    expect(await cellsOf([[14, 44636], [22, 44636.60416666666], [14, 0], [14, 60], [20, 0.375]], DATE_1904))
      .toEqual(['2026-03-17', '2026-03-17 14:30', '1904-01-01', '1904-03-01', '09:00']);
    expect(await cellsOf([[14, 44636]], { workbookPrXml: '<workbookPr date1904="true"/>' })).toEqual(['2026-03-17']);
    expect(await cellsOf([[14, 46098]], { workbookPrXml: '<workbookPr date1904="0"/>' })).toEqual(['2026-03-17']);
  });

  test('date with time, time of day, and seconds only when there are any', async () => {
    expect(await cellsOf([
      [22, 46098.60416666666], ['yyyy\\-mm\\-dd\\ hh:mm:ss', 46098.60420138889], [22, 46098], [14, 46098.60416666666],
      [20, 0.375], [18, 0.75], ['h:mm AM/PM', 0.5],
    ])).toEqual([
      '2026-03-17 14:30', '2026-03-17 14:30:03', '2026-03-17 00:00', '2026-03-17 14:30',
      '09:00', '18:00', '12:00',
    ]);
  });

  test('a moment just before midnight stays on its own day', async () => {
    const late = 46112.99999884259;
    expect(await cellsOf([
      [21, 0.9999999999], [14, late], ['yyyy\\-mm\\-dd\\ hh:mm:ss', late], ['yyyy\\-mm\\-dd\\ hh:mm:ss.000', late], [21, 0.99999999],
      [22, 46112.99999999999], [14, 46112.99999999999], [22, 46098.99998842593], [20, 0.33333],
    ])).toEqual([
      '00:00', '2026-03-31 23:59:59', '2026-03-31 23:59:59', '2026-03-31 23:59:59.9', '23:59:59',
      '2026-04-01 00:00', '2026-04-01', '2026-03-17 23:59:59', '08:00',
    ]);
    expect(await cellsOf([[14, 44650.99999884259]], DATE_1904)).toEqual(['2026-03-31 23:59:59']);
  });

  test('durations run past 24 hours, and minutes with seconds are never read as hours', async () => {
    expect(await cellsOf([
      [46, 1.09375], ['[hh]:mm', 5.5], ['[m]:ss', 0.0625], [45, 0.010416666666666666],
      [47, 0.0007164351851851852], ['[h]:mm;@', -0.0625], ['[h]:mm;[Red]-[h]:mm', -0.0625],
    ])).toEqual(['26:15', '132:00', '01:30:00', '00:15:00', '00:01:01.9', '-01:30', '-01:30']);
  });

  test('percentages keep the stored precision', async () => {
    expect(await cellsOf([
      [9, 0.25], ['0.0%', 0.175], [10, 0.29], ['0%', 0.07], ['0.0%;[Red]\\-0.0%', -0.125], ['0%;"n/a"', -0.5], [9, 1.5], [9, 0],
    ])).toEqual(['25%', '17.5%', '29%', '7%', '-12.5%', '-50%', '150%', '0%']);
  });

  test('a number stays as stored under a format whose reading is not certain', async () => {
    const cases: Array<readonly [string, number]> = [
      // A condition decides which numbers a section is for.
      ['[<=.5]0%;General', 999], ['[>=4E4]yyyy\\-mm\\-dd;General', 1], ['[>=40000]yyyy\\-mm\\-dd;"N/A"', 1], ['[<=1]0%;"N/A"', 999],
      ['[<1]0%;[>=40000]yyyy\\-mm\\-dd;General', 12], ['[>100]0.00;0%;General', 50], ['[=0]"-";0%;General', 0.5],
      ['[>0][<1]0%;General', -5], ['0%;[=100]"Max"', 100], ['yyyy\\-mm\\-dd;[=99999]"TBD"', 99999],
      // A comma after the digits divides by a thousand; exponents and fractions are not percentages.
      ['0.0,%', 50], ['0,,%', 50000], ['0.00E+00%', 0.5], ['# ?/?%', 0.5], ['0%%', 0.5],
      // A text section before the last one moves what the later sections are for.
      ['General;@;0%', -5],
    ];
    expect(await cellsOf(cases)).toEqual(cases.map(([, value]) => String(value)));
  });

  test('control: plain numbers stay as stored', async () => {
    const plain: CellFormat[] = [
      0, 1, 4, 11, 12, 49, 'General', '#,##0.00" days"', '[Red]0.00', '0.00E+00', '0\\%', '0" % of plan"',
      '_-* #,##0.00\\ "€"_-;\\-* #,##0.00\\ "€"_-', '0.0 h', 'Standard', '[$USD]\\ 0.00', '@',
    ];
    expect(await cellsOf(plain.map((f) => [f, 46098.5] as const))).toEqual(plain.map(() => '46098.5'));
  });

  test('control: a value Excel cannot show as a date stays as stored', async () => {
    expect(await cellsOf([[14, -5], [14, 2958466], [14, 1e300], [14, 'n/a'], [9, '1e307']]))
      .toEqual(['-5', '2958466', '1e+300', 'n/a', '1e307']);
  });

  test('a style number that no cell format can have changes nothing', async () => {
    for (const style of ['4294967297', '-4294967295', '0x1', '1.0', '1e0', '-1', ' ', '99']) {
      const { markdown } = await convert(buildSyntheticXlsx({
        stylesXml: stylesXml([0, 9]),
        sheets: [{ name: 'Data', rowsXml: `<row><c s="${style}"><v>999</v></c><c s="1"><v>0.5</v></c></row>` }],
      }), 'data.xlsx');
      expect([style, bodyLines(markdown)[1]]).toEqual([style, '| 999 | 50% |']);
    }
  });

  test('text, booleans, errors, ISO dates and formulas in date-formatted cells are not numbers', async () => {
    const bytes = buildSyntheticXlsx({
      stylesXml: stylesXml([14]),
      sharedStrings: ['46098'],
      sheets: [{
        name: 'Data',
        rowsXml: '<row r="1"><c t="s"><v>0</v></c><c t="str"><v>46098</v></c><c t="b"><v>1</v></c><c t="e"><v>#REF!</v></c>'
          + '<c t="d"><v>2026-03-17</v></c><c><f>TODAY()</f></c><c><f>A1+1</f><v>46098</v></c><c t="n" s="99"><v>7</v></c></row>',
      }],
    });
    const { markdown } = await convert(bytes, 'data.xlsx');
    expect(markdown).toContain('| 46098 | 46098 | TRUE | #REF! | 2026-03-17 | =TODAY() | 2026-03-17 | 7 |');
  });

  test('control: `applyNumberFormat="0"` does not turn a format off, as in other spreadsheet readers', async () => {
    const bytes = buildSyntheticXlsx({
      stylesXml: stylesXml([0, 14]).replace(/applyNumberFormat="1"/g, 'xfId="0" applyNumberFormat="0"'),
      sheets: [{ name: 'Data', rowsXml: '<row r="1"><c s="1"><v>46098</v></c><c s="0"><v>46098</v></c></row>' }],
    });
    expect((await convert(bytes, 'data.xlsx')).markdown).toContain('| 2026-03-17 | 46098 |');
  });

  test('the styles part is found through its relationship', async () => {
    expect(await cellsOf([[14, 46098]], { stylesPath: 'xl/custom/formats.xml' })).toEqual(['2026-03-17']);
  });

  test('styles that would use up the XML budget are skipped and reported, and every row survives', async () => {
    const bytes = buildSyntheticXlsx({
      stylesXml: stylesXml([0, ...Array.from({ length: 700 }, () => 14)]),
      sheets: [{ name: 'Data', rowsXml: '<row r="1"><c s="1"><v>46098</v></c></row><row r="2"><c><v>12</v></c></row>' }],
    });
    const result = await convert(bytes, 'data.xlsx', { maxXmlNodes: 1_000 });
    expect(result.truncated).toBe(true);
    expect(result.truncatedReason).toBe('xml_budget (number formats)');
    expect(result.markdown).toContain('| 46098 |');
    expect(result.markdown).toContain('| 12 |');
  });

  test('named styles after the cell formats cost no XML budget, with or without a namespace prefix', async () => {
    const plain = stylesXml([0, 14], `<dxfs>${'<dxf/>'.repeat(5_000)}</dxfs>`);
    const prefixed = plain.replace('xmlns=', 'xmlns:x=').replace(/<(\/?)(?=[a-zA-Z])/g, '<$1x:');
    for (const styles of [plain, prefixed]) {
      const bytes = buildSyntheticXlsx({
        stylesXml: styles,
        sheets: [{ name: 'Data', rowsXml: '<row r="1"><c s="1"><v>46098</v></c></row>' }],
      });
      const result = await convert(bytes, 'data.xlsx', { maxXmlNodes: 1_000 });
      expect(result.truncated).toBe(false);
      expect(result.markdown).toContain('| 2026-03-17 |');
    }
  });

  test('a comment naming the element after the cell formats does not hide their cost', async () => {
    for (const inert of ['<!-- <cellStyles> follows -->', '<!-- <x:cellStyles/> -->']) {
      const bytes = buildSyntheticXlsx({
        stylesXml: stylesXml([0, ...Array.from({ length: 1_200 }, () => 14)]).replace('<numFmts>', `${inert}<numFmts>`),
        sheets: [{ name: 'Data', rowsXml: '<row r="1"><c s="1"><v>46098</v></c></row><row r="2"><c><v>12</v></c></row>' }],
      });
      const result = await convert(bytes, 'data.xlsx', { maxXmlNodes: 1_000 });
      expect(result.truncatedReason).toBe('xml_budget (number formats)');
      expect(result.markdown).toContain('| 46098 |');
      expect(result.markdown).toContain('| 12 |');
    }
  });

  test('control: a comment before the cell formats does not switch them off', async () => {
    const bytes = buildSyntheticXlsx({
      stylesXml: stylesXml([0, 14]).replace('<numFmts>', '<!-- <cellStyles> follows --><numFmts>'),
      sheets: [{ name: 'Data', rowsXml: '<row r="1"><c s="1"><v>46098</v></c></row>' }],
    });
    const result = await convert(bytes, 'data.xlsx');
    expect(result.truncated).toBe(false);
    expect(result.markdown).toContain('| 2026-03-17 |');
  });
});

const slideXml = (title: string, frames: string): string =>
  `${HEAD}<p:sld xmlns:p="${P_NS}" xmlns:a="${A_NS}" xmlns:r="${R_NS}"><p:cSld><p:spTree>`
  + `<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${title}</a:t></a:r></a:p></p:txBody></p:sp>`
  + `${frames}</p:spTree></p:cSld></p:sld>`;
const smartArtFrame = (relId: string, y = 900): string =>
  `<p:graphicFrame><p:xfrm><a:off x="0" y="${y}"/></p:xfrm><a:graphic><a:graphicData uri="${DGM_NS}">`
  + `<dgm:relIds xmlns:dgm="${DGM_NS}" r:dm="${relId}" r:lo="rIdLo" r:qs="rIdQs" r:cs="rIdCs"/></a:graphicData></a:graphic></p:graphicFrame>`;
const textShape = (text: string, y: number): string =>
  `<p:sp><p:spPr><a:xfrm><a:off x="0" y="${y}"/></a:xfrm></p:spPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`;
const point = (id: string, text: string, type?: string): string =>
  `<dgm:pt modelId="${id}"${type ? ` type="${type}"` : ''}><dgm:prSet/><dgm:t><a:bodyPr/><a:p>${text ? `<a:r><a:t>${text}</a:t></a:r>` : '<a:endParaRPr/>'}</a:p></dgm:t></dgm:pt>`;
const link = (from: string, to: string, order: number, extra = ''): string =>
  `<dgm:cxn modelId="c-${from}-${to}" srcId="${from}" destId="${to}" srcOrd="${order}" destOrd="0"${extra}/>`;
const dataModel = (points: string, links = ''): string =>
  `${HEAD}<dgm:dataModel xmlns:dgm="${DGM_NS}" xmlns:a="${A_NS}"><dgm:ptLst>${points}</dgm:ptLst><dgm:cxnLst>${links}</dgm:cxnLst><dgm:bg/></dgm:dataModel>`;

describe('PPTX SmartArt', () => {
  test('diagram text is a nested list in the order the diagram shows it', async () => {
    const dataXml = dataModel(
      point('doc', 'Layout only', 'doc') + point('b', 'Ship') + point('a', 'Plan') + point('a2', 'Fix blockers')
      + point('a1', 'Collect feedback') + point('lead', 'Alice Example', 'asst') + point('t1', '', 'parTrans')
      + point('s1', 'then', 'sibTrans') + point('p1', 'Presentation only', 'pres'),
      link('doc', 'b', 1) + link('doc', 'a', 0, ' parTransId="t1" sibTransId="s1"') + link('a', 'a2', 1) + link('a', 'a1', 0)
      + link('b', 'lead', 0) + link('a', 'p1', 0, ' type="presOf"'),
    );
    const { markdown, truncated } = await convert(buildSyntheticPptx({
      slides: [{
        id: 1,
        slideXml: slideXml('Launch steps', textShape('After the diagram', 2_000) + smartArtFrame('rIdD1', 900) + textShape('Before it', 100)),
        notesXml: `${HEAD}<p:notes xmlns:p="${P_NS}" xmlns:a="${A_NS}"><p:cSld><p:spTree>${textShape('Speak slowly', 0)}</p:spTree></p:cSld></p:notes>`,
        diagrams: [{ relId: 'rIdD1', dataXml }],
      }],
    }), 'launch.pptx');
    expect(truncated).toBe(false);
    expect(bodyLines(markdown)).toEqual([
      '## Slide 1: Launch steps', 'Before it', '- Plan', '- then', '  - Collect feedback', '  - Fix blockers', '- Ship',
      '  - Alice Example', 'After the diagram', '### Speaker Notes', 'Speak slowly',
    ]);
  });

  test('a grouped diagram, points no connection reaches, and a connection cycle lose no text', async () => {
    const deck = buildSyntheticPptx({
      slides: [
        {
          id: 1,
          slideXml: slideXml('Unlinked', `<p:grpSp>${smartArtFrame('rIdD1')}</p:grpSp>`),
          diagrams: [{ relId: 'rIdD1', dataXml: dataModel(point('1', 'First') + point('2', 'Second')) }],
        },
        {
          id: 2,
          slideXml: slideXml('Cycle', smartArtFrame('rIdD2')),
          diagrams: [{ relId: 'rIdD2', dataXml: dataModel(point('1', 'Build') + point('2', 'Measure'), link('1', '2', 0) + link('2', '1', 0)) }],
        },
      ],
    });
    const { markdown, truncated } = await convert(deck, 'deck.pptx');
    expect(truncated).toBe(false);
    expect(bodyLines(markdown)).toEqual([
      '## Slide 1: Unlinked', '- First', '- Second', '## Slide 2: Cycle', '- Build', '  - Measure',
    ]);
  });

  test('a namespace prefix named like the relationship attribute does not hide the diagram', async () => {
    const frame = smartArtFrame('rIdD1').replace('dgm:relIds xmlns:dgm=', 'dm:relIds xmlns:dm=');
    const { markdown, truncated } = await convert(buildSyntheticPptx({
      slides: [{ id: 1, slideXml: slideXml('Steps', frame), diagrams: [{ relId: 'rIdD1', dataXml: dataModel(point('1', 'Plan')) }] }],
    }), 'deck.pptx');
    expect(truncated).toBe(false);
    expect(bodyLines(markdown)).toEqual(['## Slide 1: Steps', '- Plan']);
  });

  test('a very deep diagram is walked without recursion', async () => {
    const n = 20_000;
    const points = Array.from({ length: n }, (_, i) => point(String(i), `Item ${i}.`)).join('');
    const links = Array.from({ length: n - 1 }, (_, i) => link(String(i), String(i + 1), 0)).join('');
    const { markdown, truncated } = await convert(buildSyntheticPptx({
      slides: [{ id: 1, slideXml: slideXml('Deep', smartArtFrame('rIdD1')), diagrams: [{ relId: 'rIdD1', dataXml: dataModel(points, links) }] }],
    }), 'deep.pptx');
    expect(truncated).toBe(false);
    expect(bodyLines(markdown)).toHaveLength(n + 1);
  });

  test('a dash typed in the diagram is text, and a list marker is not doubled', async () => {
    const bulleted = point('3', 'Bulleted').replace('<a:p>', '<a:p><a:pPr lvl="1"><a:buChar char="-"/></a:pPr>');
    const { markdown } = await convert(buildSyntheticPptx({
      slides: [{ id: 1, slideXml: slideXml('Change', smartArtFrame('rIdD1')), diagrams: [{ relId: 'rIdD1', dataXml: dataModel(point('1', '- 25%') + point('2', '25%') + bulleted) }] }],
    }), 'change.pptx');
    expect(bodyLines(markdown).slice(1)).toEqual(['- - 25%', '- 25%', '- Bulleted']);
  });

  test('a large diagram shown many times costs its text once', async () => {
    const text = Array.from({ length: 60_000 }, (_, i) => ((i * 2_654_435_761) % 4_294_967_296).toString(36)).join(' ');
    const deck = (frames: number): Promise<{ markdown: string; truncatedReason?: string }> => convert(buildSyntheticPptx({
      slides: [{ id: 1, slideXml: slideXml('Plan', smartArtFrame('rIdD1').repeat(frames)), diagrams: [{ relId: 'rIdD1', dataXml: dataModel(point('1', text)) }] }],
    }), 'fanout.pptx');
    expect(bodyLines((await deck(3)).markdown)).toEqual(['## Slide 1: Plan', `- ${text}`, `- ${text}`, `- ${text}`]);
    const byteLength = Buffer.byteLength;
    let counted = 0;
    Buffer.byteLength = ((value: string, encoding?: BufferEncoding) => {
      counted += value.length;
      return byteLength(value, encoding);
    }) as typeof Buffer.byteLength;
    try {
      const { markdown, truncatedReason } = await deck(1_000);
      expect([markdown, truncatedReason]).toEqual(['## Slide 1: Plan', 'output_byte_limit (SmartArt)']);
    } finally {
      Buffer.byteLength = byteLength;
    }
    expect(counted).toBeLessThan(100_000_000);
  });

  test('damaged diagrams use up the XML budget like readable ones', async () => {
    const items = Array.from({ length: 30 }, (_, i) => point(String(i), 'Item')).join('');
    const damaged = dataModel(items).replace('</dgm:dataModel>', '</nope>');
    const slides = Array.from({ length: 11 }, (_, i) => ({
      id: i + 1,
      slideXml: slideXml(`Slide text ${i + 1}`, smartArtFrame('rIdD' + i)),
      diagrams: [{ relId: 'rIdD' + i, dataXml: i < 10 ? damaged : dataModel(items.replaceAll('Item', 'Past the budget')) }],
    }));
    const { markdown, truncatedReason } = await convert(buildSyntheticPptx({ slides }), 'damaged.pptx', { maxXmlNodes: 900 });
    expect(truncatedReason).toContain('(SmartArt)');
    expect(markdown).toContain('Slide text 11');
    expect(markdown).not.toContain('Past the budget');
  });

  test('a diagram whose data part is missing or outside the archive is reported', async () => {
    for (const diagrams of [[{ relId: 'rIdD1' }], [], [{ relId: 'rIdD1', dataXml: `<dgm:dataModel xmlns:dgm="${DGM_NS}"/>` }]]) {
      const { markdown, truncated, truncatedReason } = await convert(buildSyntheticPptx({
        slides: [
          { id: 1, slideXml: slideXml('Broken', smartArtFrame('rIdD1')), diagrams },
          { id: 2, slideXml: slideXml('Still here', '') },
        ],
      }), 'broken.pptx');
      expect(truncated).toBe(true);
      expect(truncatedReason).toBe('missing_part (SmartArt)');
      expect(markdown).toContain('## Slide 2: Still here');
    }
  });

  test('a deck stops at the output limit instead of reading, and being refused for, the slides after it', async () => {
    const filler = Array.from({ length: 12 }, (_, i) => textShape(`${i} `.padEnd(100, 'x'), i + 1)).join('');
    const huge = Array.from({ length: 200 }, (_, i) => textShape(`late ${i}`, i + 1)).join('');
    for (const frame of ['', smartArtFrame('rIdD1')]) {
      const { markdown, truncated, truncatedReason } = await convert(buildSyntheticPptx({
        slides: [
          { id: 1, slideXml: slideXml('First', filler + frame), diagrams: [{ relId: 'rIdD1', dataXml: dataModel(point('1', 'Kept')) }] },
          { id: 2, slideXml: slideXml('Later', huge) },
        ],
      }), 'long.pptx', { maxOutputBytes: 1_024, maxXmlNodes: 500 });
      expect(truncated).toBe(true);
      expect(truncatedReason).toBe('output_byte_limit');
      expect(markdown).toContain('## Slide 1: First');
    }
  });

  test('a diagram over the remaining XML budget is reported, and later slides survive', async () => {
    const big = dataModel(Array.from({ length: 200 }, (_, i) => point(String(i), `Item ${i}`)).join(''));
    const small = dataModel(point('1', 'Small diagram'));
    const { markdown, truncated, truncatedReason } = await convert(buildSyntheticPptx({
      slides: [
        { id: 1, slideXml: slideXml('Big', smartArtFrame('rIdD1')), diagrams: [{ relId: 'rIdD1', dataXml: big }] },
        { id: 2, slideXml: slideXml('Later', smartArtFrame('rIdD2')), diagrams: [{ relId: 'rIdD2', dataXml: small }] },
      ],
    }), 'big.pptx', { maxXmlNodes: 300 });
    expect(truncated).toBe(true);
    expect(truncatedReason).toBe('xml_budget (SmartArt)');
    expect(markdown).toContain('## Slide 2: Later\n\n- Small diagram');
  });
});

const style = (id: string, inner: string, type = 'paragraph'): string =>
  `<w:style w:type="${type}" w:styleId="${id}">${inner}</w:style>`;
const styled = (id: string, text: string, pPr = ''): string =>
  `<w:p><w:pPr><w:pStyle w:val="${id}"/>${pPr}</w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
const docxWithStyles = (styles: string, bodyXml: string): Buffer =>
  buildSyntheticDocx({
    bodyXml,
    extraEntries: [{ name: 'word/styles.xml', data: `${HEAD}<w:styles xmlns:w="${W_NS}"><w:docDefaults/><w:latentStyles/>${styles}</w:styles>` }],
  });

describe('DOCX localized heading styles', () => {
  test('a heading style is known by its name, its outline level, or the style it is based on', async () => {
    const { markdown, truncated } = await convert(docxWithStyles(
      style('Standard', '<w:name w:val="Normal"/>')
      + style('Titel', '<w:name w:val="Title"/><w:basedOn w:val="Standard"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr>')
      + style('Untertitel', '<w:name w:val="Subtitle"/>')
      + style('berschrift1', '<w:name w:val="heading 1"/><w:basedOn w:val="Standard"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr>')
      + style('Nummeriert', '<w:name w:val="Numbered"/><w:basedOn w:val="berschrift2"/>')
      + style('berschrift2', '<w:name w:val="heading 2"/>')
      + style('Titre3', '<w:name w:val="heading 3"/>')
      + style('Kapitel', '<w:name w:val="Chapter"/><w:pPr><w:outlineLvl w:val="3"/></w:pPr>'),
      styled('Titel', 'Annual report') + styled('Untertitel', 'Draft') + styled('berschrift1', 'Project plan')
      + styled('Nummeriert', 'Milestones') + styled('Titre3', 'Budget') + styled('Kapitel', 'Appendix') + styled('Standard', 'Ship the beta.'),
    ), 'plan.docx');
    expect(truncated).toBe(false);
    expect(bodyLines(markdown)).toEqual([
      '# Annual report', '## Draft', '# Project plan', '## Milestones', '### Budget', '#### Appendix', 'Ship the beta.',
    ]);
  });

  test('control: body text stays body text', async () => {
    const { markdown } = await convert(docxWithStyles(
      style('berschrift1', '<w:name w:val="heading 1"/>')
      + style('Inhalt', '<w:name w:val="TOC Heading"/><w:basedOn w:val="berschrift1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr>')
      + style('Titel', '<w:name w:val="Title"/>') + style('Autor', '<w:name w:val="Author"/><w:basedOn w:val="Titel"/>')
      + style('Zeichen', '<w:name w:val="heading 1"/>', 'character')
      + style('LoopA', '<w:name w:val="A"/><w:basedOn w:val="LoopB"/>') + style('LoopB', '<w:name w:val="B"/><w:basedOn w:val="LoopA"/>'),
      styled('Inhalt', 'Contents') + styled('Autor', 'Alice Example') + styled('Zeichen', 'Character style')
      + styled('LoopA', 'Loop') + styled('Unknown', 'Unknown style') + styled('berschrift1', 'Demoted', '<w:outlineLvl w:val="9"/>')
      + styled('berschrift1', 'Real heading'),
    ), 'plan.docx');
    expect(bodyLines(markdown)).toEqual([
      'Contents', 'Alice Example', 'Character style', 'Loop', 'Unknown style', 'Demoted', '# Real heading',
    ]);
  });

  test('a long basedOn chain resolves', async () => {
    const n = 5_000;
    const chain = Array.from({ length: n }, (_, i) => style(`s${i}`, `<w:name w:val="Custom ${i}"/><w:basedOn w:val="s${i + 1}"/>`)).join('');
    const { markdown } = await convert(
      docxWithStyles(chain + style(`s${n}`, '<w:name w:val="heading 2"/>'), styled('s0', 'Deep heading')), 'plan.docx');
    expect(markdown).toBe('## Deep heading');
  });

  test('styles that would use up the XML budget are skipped and reported', async () => {
    const styles = Array.from({ length: 400 }, (_, i) => style(`x${i}`, `<w:name w:val="X ${i}"/>`)).join('');
    const { markdown, truncated, truncatedReason } = await convert(
      docxWithStyles(styles, styled('Heading1', 'Known id') + styled('x1', 'Body text')), 'plan.docx', { maxXmlNodes: 1_000 });
    expect(truncated).toBe(true);
    expect(truncatedReason).toBe('xml_budget (heading styles)');
    expect(bodyLines(markdown)).toEqual(['# Known id', 'Body text']);
  });
});

describe('a part that only adds meaning never costs the content', () => {
  const paragraphs = (n: number): string =>
    Array.from({ length: n }, (_, i) => `<w:p><w:r><w:t>Line ${i}</w:t></w:r></w:p>`).join('');
  const footnotes = `${HEAD}<w:footnotes xmlns:w="${W_NS}"><w:footnote w:id="1">${paragraphs(7)}</w:footnote></w:footnotes>`;
  const numberRow = '<row r="1"><c s="1"><v>46098</v></c><c s="1"><v>0.25</v></c></row>';

  interface Host {
    readonly file: string;
    readonly name: string;
    /** The file with the optional part, or without it: that is the text the content alone gives. */
    readonly build: (part: string | Buffer | undefined, spec?: Partial<ZipEntrySpec>) => Buffer;
    readonly good: string;
    readonly shows: string;
    readonly open: string;
    readonly close: string;
    readonly item: string;
  }
  const hosts: Host[] = [
    {
      file: 'data.xlsx',
      name: 'number formats',
      build: (part, spec) => buildSyntheticXlsx({
        sheets: [{ name: 'Data', rowsXml: numberRow + '<row><c><v>7</v></c></row>'.repeat(20) }, { name: 'Total', rowsXml: '<row r="1"><c><v>1234567</v></c></row>' }],
        extraEntries: part === undefined ? [] : [{ name: 'xl/styles.xml', data: part, ...spec }],
      }),
      good: stylesXml([0, 14]),
      shows: '2026-03-17',
      open: `<styleSheet xmlns="${S_NS}"><cellXfs>`,
      close: '</cellXfs></styleSheet>',
      item: '<xf numFmtId="14"/>',
    },
    {
      file: 'plan.docx',
      name: 'heading styles',
      build: (part, spec) => buildSyntheticDocx({
        bodyXml: `${styled('berschrift1', 'Plan')}${paragraphs(3)}`,
        footnotesXml: footnotes,
        extraEntries: part === undefined ? [] : [{ name: 'word/styles.xml', data: part, ...spec }],
      }),
      good: `${HEAD}<w:styles xmlns:w="${W_NS}">${style('berschrift1', '<w:name w:val="heading 1"/>')}</w:styles>`,
      shows: '# Plan',
      open: `<w:styles xmlns:w="${W_NS}">`,
      close: '</w:styles>',
      item: style('berschrift1', '<w:name w:val="heading 1"/>'),
    },
    {
      file: 'deck.pptx',
      name: 'SmartArt',
      build: (part, spec) => buildSyntheticPptx({
        slides: [
          { id: 1, slideXml: slideXml('First', part === undefined ? '' : smartArtFrame('rIdD1')), diagrams: [{ relId: 'rIdD1' }] },
          { id: 2, slideXml: slideXml('Later', textShape('Still here', 100)) },
        ],
        extraEntries: part === undefined ? [] : [{ name: 'ppt/diagrams/rIdD1.xml', data: part, ...spec }],
      }),
      good: dataModel(point('1', 'Collect feedback')),
      shows: '- Collect feedback',
      open: `<dgm:dataModel xmlns:dgm="${DGM_NS}" xmlns:a="${A_NS}"><dgm:ptLst>`,
      close: '</dgm:ptLst></dgm:dataModel>',
      item: point('1', 'Collect feedback'),
    },
  ];

  for (const host of hosts) {
    test(`${host.name}: broken, oversized and odd parts leave the content as it is without them`, async () => {
      const { open, close, item, good } = host;
      const whole = open + item + close;
      const parts: Record<string, [string | Buffer, Partial<ZipEntrySpec>?]> = {
        empty: [''],
        'not XML': ['PK\u0003\u0004 not xml'],
        'cut short': [open + item],
        'wrong closing tag': [open + item + '</nope>'],
        'two roots': [whole + whole],
        DOCTYPE: [`<!DOCTYPE x [<!ENTITY a "b">]>${whole}`],
        'unknown entity': [open + '<a b="&nope;"/>' + item + close],
        'processing instruction': [`<?mso-application x?>${whole}`],
        'UTF-16': [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(whole, 'utf16le')])],
        'other encoding': [`<?xml version="1.0" encoding="windows-1252"?>${whole}`],
        'invalid UTF-8': [Buffer.concat([Buffer.from(open), Buffer.from([0xc3, 0x28]), Buffer.from(close)])],
        'NUL byte': [`${open}\0${item}${close}`],
        'repeated attribute': [open + '<a b="1" b="2"/>' + item + close],
        'too many attributes': [open + `<a ${Array.from({ length: 200 }, (_, i) => `b${i}="1"`).join(' ')}/>` + item + close],
        'too deep': [open + '<a>'.repeat(100) + '</a>'.repeat(100) + item + close],
        'too many elements': [open + item + '<a/>'.repeat(300_000) + close, { method: 0 }],
        'too many cheap elements behind a comment': [`<!-- <cellStyles/> -->${open}${item}${'<a/>'.repeat(300_000)}${close}`, { method: 0 }],
        'too many elements after a nested name': [`${open}${item}<ext><cellStyles/></ext>${'<a/>'.repeat(300_000)}${close}`, { method: 0 }],
        'wrong checksum': [good, { crcOverride: 1 }],
      };
      const alone = await convert(host.build(undefined), host.file);
      expect(alone.truncated).toBe(false);
      for (const [label, [part, spec]] of Object.entries(parts)) {
        const result = await convert(host.build(part, spec), host.file);
        expect([label, result.markdown, result.truncated]).toEqual([label, alone.markdown, true]);
        expect([label, result.truncatedReason]).toEqual([label, expect.stringContaining(`(${host.name})`)]);
      }
      const read = await convert(host.build(good), host.file);
      expect(read.truncated).toBe(false);
      expect(read.markdown).toContain(host.shows);
    });

    test(`${host.name}: content that needs the whole XML budget is still read to its end`, async () => {
      const alone = await convert(host.build(undefined), host.file);
      const reads = (maxXmlNodes: number): Promise<boolean> =>
        convert(host.build(undefined), host.file, { maxXmlNodes }).then((r) => r.markdown === alone.markdown, () => false);
      let needed = 1;
      while (!(await reads(needed))) needed++;
      // The frame that points at a diagram is six elements of the slide itself.
      const maxXmlNodes = needed + (host.file.endsWith('.pptx') ? 6 : 0);
      const { markdown } = await convert(host.build(host.good), host.file, { maxXmlNodes });
      const last = { 'data.xlsx': '| 1234567 |', 'plan.docx': 'Line 6', 'deck.pptx': 'Still here' }[host.file]!;
      expect(alone.markdown).toContain(last);
      expect(markdown).toContain(last);
    });

    test(`${host.name}: text it would push past the output limit is left out, not the content`, async () => {
      const alone = await convert(host.build(undefined), host.file);
      const filler = 'x'.repeat(1_100);
      const grow = (part: string | undefined): Buffer => host.file.endsWith('.xlsx')
        ? buildSyntheticXlsx({
            sheets: [{ name: 'Data', rowsXml: Array.from({ length: 60 }, () => numberRow).join('') + `<row><c t="inlineStr"><is><t>${filler}</t></is></c></row>` }],
            stylesXml: part,
          })
        : host.file.endsWith('.docx')
          ? buildSyntheticDocx({
              bodyXml: Array.from({ length: 40 }, () => styled('berschrift1', 'Plan')).join('') + `<w:p><w:r><w:t>${filler}</w:t></w:r></w:p>`,
              extraEntries: part === undefined ? [] : [{ name: 'word/styles.xml', data: part }],
            })
          : buildSyntheticPptx({
              slides: [
                { id: 1, slideXml: slideXml('First', part === undefined ? '' : smartArtFrame('rIdD1')), diagrams: [{ relId: 'rIdD1', dataXml: part }] },
                { id: 2, slideXml: slideXml('Later', textShape(filler, 100)) },
              ],
            });
      expect(alone.markdown.length).toBeGreaterThan(0);
      const plain = await convert(grow(undefined), host.file);
      const limit = Buffer.byteLength(plain.markdown) + 4;
      const result = await convert(grow(host.good), host.file, { maxOutputBytes: limit });
      expect(result.markdown).toBe(plain.markdown);
      expect(result.truncatedReason).toBe(`output_byte_limit (${host.name})`);
    });
  }

  test('text a part makes shorter does not read on into a later part that is over a limit or damaged', async () => {
    const times = '<row><c s="1"><v>0.6041666666666666</v></c></row>'.repeat(60);
    const spaced = styled('berschrift1', `Revenue${' '.repeat(20)}2026`).repeat(40);
    const rest: Record<string, string> = { 'over a limit': '<a/>'.repeat(2_000), damaged: '<a>' };
    for (const [label, bad] of Object.entries(rest)) {
      const files: Array<[string, (styles?: string) => Buffer, string, string]> = [
        ['data.xlsx', (part) => buildSyntheticXlsx({
          sheets: [{ name: 'Data', rowsXml: times }, { name: 'Later', rowsXml: `<row>${bad}</row>` }],
          stylesXml: part,
        }), stylesXml([0, 20]), '| 14:30 |'],
        ['plan.docx', (part) => buildSyntheticDocx({
          bodyXml: spaced,
          footnotesXml: `<w:footnotes xmlns:w="${W_NS}"><w:footnote w:id="1">${paragraphs(1)}${bad}</w:footnote></w:footnotes>`,
          extraEntries: part === undefined ? [] : [{ name: 'word/styles.xml', data: part }],
        }), `${HEAD}<w:styles xmlns:w="${W_NS}">${style('berschrift1', '<w:name w:val="heading 1"/>')}</w:styles>`, '# Revenue 2026'],
      ];
      for (const [file, build, styles, shows] of files) {
        const limits = { maxOutputBytes: 1_250, maxXmlNodes: 1_000 };
        const plain = await convert(build(), file, limits);
        expect([label, file, plain.truncatedReason]).toEqual([label, file, 'output_byte_limit']);
        const result = await convert(build(styles), file, limits);
        expect([label, file, result.truncatedReason]).toEqual([label, file, 'output_byte_limit']);
        expect(bodyLines(result.markdown).length).toBe(bodyLines(plain.markdown).length);
        expect(result.markdown).toContain(shows);
      }
    }
  });

  test('a file whose content is over a limit with and without the part is still refused', async () => {
    const bytes = buildSyntheticXlsx({ sheets: [{ name: 'Data', rowsXml: `<row>${'<a/>'.repeat(2_000)}</row>` }], stylesXml: stylesXml([0, 14]) });
    await expect(convert(bytes, 'data.xlsx', { maxXmlNodes: 1_000 })).rejects.toMatchObject({ code: 'document_limit_exceeded' });
  });

  test('an optional part is charged to the archive totals before it is inflated, and never trips them', async () => {
    const limits = resolveConversionLimits({ maxTotalDecompressedBytes: 5_000 });
    const liar = 'x'.repeat(50_000);
    await runWithConversionBudget(limits, (budget) => {
      const zip = SafeZipReader.open(buildSyntheticZip([
        { name: 'content.xml', data: 'x'.repeat(1_000) },
        { name: 'part.xml', data: 'x'.repeat(1_500) },
        { name: 'liar.xml', data: liar, uncompSizeOverride: 1_200 },
      ]), limits);
      zip.readEntry('content.xml');
      expect(() => zip.readOptionalEntry('liar.xml')).toThrow('exceeded the 1201-byte safety cap');
      expect(() => zip.readOptionalEntry('LIAR.xml')).toThrow('exceeded the 1201-byte safety cap');
      expect(budget.totalDecompressedBytes).toBe(3_400);
      expect(zip.readOptionalEntry('part.xml')!.byteLength).toBe(1_500);
      expect(zip.readOptionalEntry('part.xml')).toBeNull();
      expect(zip.readOptionalEntry('missing.xml')).toBeNull();
      expect(budget.totalDecompressedBytes).toBe(4_900);
      expect(budget.failure).toBeNull();
    });
  });

  test('an optional part never trips a budget, whichever limits are the tighter ones', async () => {
    const loose = resolveConversionLimits();
    const convertUnder = (host: Host, outer: Partial<ConversionBudgetLimits>, own: Partial<ConversionBudgetLimits>) =>
      runWithConversionBudget(resolveConversionLimits(outer), async () => {
        const converter = defaultDocumentConverterRegistry.listConverters().find((c) => host.file.endsWith(`.${c.id}`))!;
        return converter.convert(host.build(host.good), { filename: host.file }, resolveConversionLimits(own));
      });
    for (const host of hosts) {
      const alone = await convert(host.build(undefined), host.file);
      const contentLines = bodyLines(alone.markdown).length;
      for (const key of ['maxTotalDecompressedBytes', 'maxXmlNodes', 'maxXmlTextBytes'] as const) {
        const used = await runWithConversionBudget(loose, async (budget) => {
          await defaultDocumentConverterRegistry.listConverters().find((c) => host.file.endsWith(`.${c.id}`))!
            .convert(host.build(host.file.endsWith('.pptx') ? '' : undefined), { filename: host.file }, loose);
          return { maxTotalDecompressedBytes: budget.totalDecompressedBytes, maxXmlNodes: budget.xmlNodes, maxXmlTextBytes: budget.xmlTextBytes }[key];
        });
        // An archive that declares more than the converter's own total is refused when it is opened.
        const own = key === 'maxTotalDecompressedBytes' ? [] : [[{}, { [key]: used }] as const];
        for (const limits of [[{ [key]: used }, {}] as const, ...own]) {
          const { markdown } = await convertUnder(host, ...limits);
          expect([host.name, key, bodyLines(markdown).length]).toEqual([host.name, key, contentLines]);
        }
      }
    }
  });

  test('a part at the exact edge of the compression ratio is skipped, not refused', async () => {
    const bytes = buildSyntheticXlsx({
      sheets: [{ name: 'Data', rowsXml: '<row><c><v>46098</v></c></row>' }],
      stylesXml: `<styleSheet><cellXfs><xf numFmtId="14"/></cellXfs><!--${'x'.repeat(96)}--></styleSheet>`,
    });
    const entries = SafeZipReader.open(bytes).entries.filter((entry) => entry.name !== '[Content_Types].xml');
    const total = (key: 'uncompressedSize' | 'compressedSize') => entries.reduce((sum, entry) => sum + entry[key], 0);
    const ratio = total('uncompressedSize') / total('compressedSize');
    for (let step = -8; step <= 8; step += 0.5) {
      const { markdown } = await convert(bytes, 'data.xlsx', { maxCompressionRatio: ratio * (1 + step * Number.EPSILON), ratioGraceBytes: 1_000 });
      expect(markdown).toMatch(/\| (?:46098|2026-03-17) \|/);
    }
  });

  test('a stop from the caller of the converter ends the conversion', async () => {
    const stop = new DocumentConversionError('document_limit_exceeded', 'stop', 'stop', 'caller_stop');
    for (const host of hosts) {
      for (const stopAt of [1, 5, 20]) {
        let checks = 0;
        await expect(runWithConversionBudget(resolveConversionLimits(), async (budget) => {
          const check = budget.check.bind(budget);
          budget.check = () => {
            if (++checks === stopAt) budget.trip(stop);
            check();
          };
          const converter = defaultDocumentConverterRegistry.listConverters().find((c) => host.file.endsWith(`.${c.id}`))!;
          return converter.convert(host.build(host.good), { filename: host.file }, resolveConversionLimits());
        })).rejects.toBe(stop);
      }
    }
  });

  test('a DOCTYPE in the content itself is still refused', async () => {
    const dtd = '<!DOCTYPE x>';
    const files: Array<[string, Buffer]> = [
      ['workbook.xlsx', buildSyntheticXlsx({ workbookPrXml: dtd, sheets: [{ name: 'Data', rowsXml: numberRow }] })],
      ['sheet.xlsx', buildSyntheticXlsx({ sheets: [{ name: 'Data', rowsXml: dtd + numberRow }] })],
      ['body.docx', buildSyntheticDocx({ bodyXml: dtd + paragraphs(1) })],
      ['slide.pptx', buildSyntheticPptx({ slides: [{ id: 1, slideXml: slideXml('First', dtd) }] })],
    ];
    for (const [file, bytes] of files) {
      await expect(convert(bytes, file)).rejects.toMatchObject({ code: 'document_unreadable' });
    }
  });
});

for (const kind of testBackends()) describe(`capture and import store what the document shows (${kind})`, () => {
  let engine: BrainEngine;
  let close: (() => Promise<void>) | undefined;
  let dir: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'gbrain-fidelity-13162-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
    fs.writeFileSync(path.join(dir, 'renewals.xlsx'), workbookOf([[14, 46098], [22, 46098.60416666666], [46, 1.09375], [9, 0.25]]));
    fs.writeFileSync(path.join(dir, 'renewals-mac.xlsx'), workbookOf([[14, 44636]], DATE_1904));
    fs.writeFileSync(path.join(dir, 'launch.pptx'), buildSyntheticPptx({
      slides: [{ id: 1, slideXml: slideXml('Launch steps', smartArtFrame('rIdD1')), diagrams: [{ relId: 'rIdD1', dataXml: dataModel(point('1', 'Collect feedback')) }] }],
    }));
    fs.writeFileSync(path.join(dir, 'plan.docx'), docxWithStyles(style('berschrift1', '<w:name w:val="heading 1"/>'), styled('berschrift1', 'Project plan')));
  }, 240_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    if (close) await close(); else await engine.disconnect();
    fs.rmSync(dir, { recursive: true, force: true });
  }, 60_000);
  beforeEach(async () => {
    await disposePersistenceConsumer(engine);
    if (engine instanceof PGLiteEngine) await resetPgliteState(engine);
    else await resetPgliteStateNarrow(engine, ['sources', 'config']);
  });

  const expected: Array<[file: string, slug: string, text: string]> = [
    ['renewals.xlsx', 'renewals-xlsx', '| acme-example | 2026-03-17 | 2026-03-17 14:30 | 26:15 | 25% |'],
    ['renewals-mac.xlsx', 'renewals-mac-xlsx', '| acme-example | 2026-03-17 |'],
    ['launch.pptx', 'launch-pptx', '- Collect feedback'],
    ['plan.docx', 'plan-docx', '# Project plan'],
  ];

  test.each(expected)('gbrain capture --file %s', async (file, slug, text) => {
    await runCapture(engine, ['--file', path.join(dir, file), '--slug', `inbox/${slug}`, '--json']);
    const page = await engine.getPage(`inbox/${slug}`, { sourceId: 'default' });
    expect(page?.compiled_truth.split('\n')).toContain(text);
    expect((page?.frontmatter as Record<string, unknown>).truncated).toBeUndefined();
  });

  test('gbrain import --convert-documents, and the date is searchable', async () => {
    const run = await runImport(engine, [dir, '--convert-documents', '--no-embed']);
    expect(run.imported).toBe(expected.length);
    expect(run.errors).toBe(0);
    for (const [, slug, text] of expected) {
      const page = await engine.getPage(slug, { sourceId: 'default' });
      expect(page?.compiled_truth.split('\n')).toContain(text);
    }
    const hits = await engine.searchKeyword('2026-03-17', { limit: 10 });
    expect(hits.map((h) => h.slug).sort()).toEqual(['renewals-mac-xlsx', 'renewals-xlsx']);
  });
});
