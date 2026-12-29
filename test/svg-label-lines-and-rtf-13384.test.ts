/**
 * Two ways a document became a page nobody could search, with nothing said (#13384):
 *  - an SVG label drawn on two lines lost the break, so "Billing" above "Service" became "BillingService";
 *  - an RTF file was stored as its source, font tables and `\'f3` escapes included.
 * Neither touches the database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeTextInput } from '../src/cli/commands/append.ts';
import { detectBinarySignature } from '../src/core/capture-content.ts';
import { extractSafeSvgText } from '../src/core/converters/guards/svg-guard.ts';
import { defaultDocumentConverterRegistry } from '../src/core/converters/index.ts';
import { runCli } from './helpers/cli-spawn.ts';

const labels = (body: string): string[] =>
  extractSafeSvgText(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`)).markdown
    .split('\n').filter((line) => line.startsWith('- ')).map((line) => line.slice(2));
const html = (label: string): string[] =>
  labels(`<foreignObject width="200" height="80"><div xmlns="http://www.w3.org/1999/xhtml">${label}</div></foreignObject>`);

describe('SVG labels drawn on more than one line', () => {
  test('HTML line breaks, rules, headings and rows end a line', () => {
    expect(html('<span><p>Billing<br/>Service</p></span>')).toEqual(['Billing', 'Service']);
    expect(html('Order<br></br>Queue')).toEqual(['Order', 'Queue']);
    expect(html('<h3>Ledger</h3>Nightly<hr/>Weekly')).toEqual(['Ledger', 'Nightly', 'Weekly']);
    expect(html('<table><tr><td>Owner</td><td>Alice</td></tr><tr><td>Tier</td><td>Two</td></tr></table>')).toEqual(['Owner Alice', 'Tier Two']);
  });

  test('a tspan placed back at the start of the next line', () => {
    expect(labels('<text x="20" y="30"><tspan x="20" y="30">Billing</tspan><tspan x="20" y="50">Service</tspan></text>')).toEqual(['Billing Service']);
    expect(labels('<text x="20" y="30">Billing<tspan x="20" dy="20">Service</tspan></text>')).toEqual(['Billing Service']);
    expect(labels('<text y="-10"><tspan x="0" dy="1em"><tspan>Billing</tspan><tspan> batch</tspan></tspan><tspan x="0" dy="1.1em"><tspan>Service</tspan></tspan></text>'))
      .toEqual(['Billing batch Service']);
  });

  test('a centered second line, which starts further right', () => {
    expect(labels('<text><tspan x="0" y="0">Billing batch</tspan><tspan x="12.3" y="14.4">Service</tspan></text>')).toEqual(['Billing batch Service']);
    expect(labels('<g font-size="8"><text><tspan x="0" y="0">Billing batch</tspan><tspan x="9" y="9.6">Service</tspan></text></g>')).toEqual(['Billing batch Service']);
    expect(labels('<text style="font-size:8px"><tspan x="0" y="0">Billing batch</tspan><tspan x="9" y="9.6">Service</tspan></text>')).toEqual(['Billing batch Service']);
  });

  test('a tooltip inside a label is not part of its last word', () => {
    expect(labels('<text x="0" y="10">Billing<title>Owned by Alice</title></text>')).toEqual(['Billing Owned by Alice']);
  });

  test('parts of one line stay together', () => {
    expect(labels('<text x="0" y="10">Post<tspan font-weight="bold">gres</tspan></text>')).toEqual(['Postgres']);
    expect(labels('<text x="0" y="10">H<tspan dy="3">2</tspan><tspan dy="-3">O</tspan></text>')).toEqual(['H2O']);
    expect(labels('<text x="0" y="10">H<tspan x="9" y="14">2</tspan><tspan x="14" y="10">O</tspan></text>')).toEqual(['H2O']);
    expect(labels('<text font-size="48" x="0" y="50">m<tspan x="40" y="34" font-size="24">2</tspan></text>')).toEqual(['m2']);
    for (const size of ['font-size="48"', 'style="font-size: 48px"']) {
      expect(labels(`<g ${size}><g><text x="0" y="50">m<tspan x="40" y="34" font-size="24">2</tspan></text></g></g>`)).toEqual(['m2']);
    }
    expect(labels('<text x="0" y="10"><tspan x="0" y="10">Post</tspan><tspan x="24" y="10">gres</tspan></text>')).toEqual(['Postgres']);
    expect(labels('<text x="0" y="10"><tspan x="0" y="10">請求</tspan><tspan x="0" y="30">処理</tspan></text>')).toEqual(['請求処理']);
    expect(labels('<text x="0" y="10"><tspan x="0" y="10">財務チ</tspan><tspan x="0" y="30">ームへ</tspan></text>')).toEqual(['財務チームへ']);
    expect(html('<b>Post</b>gres')).toEqual(['Postgres']);
  });
});

const RTF = String.raw`{\rtf1\ansi\ansicpg1252
{\fonttbl\f0\fswiss Helvetica;}
\f0\fs24 Reuni\'f3n con Alice Example el jueves}`;

describe('an RTF file', () => {
  let home: string;
  beforeAll(() => { home = mkdtempSync(join(tmpdir(), 'rtf-13384-')); });
  afterAll(() => { rmSync(home, { recursive: true, force: true }); });

  test('is known by its first bytes, and text about RTF is not one', () => {
    expect(detectBinarySignature(Buffer.from(RTF))).toBe('RTF');
    for (const text of ['RTF files start with {\\rtf1', '`{\\rtf1` is the header', '{\n  "format": "rtf"\n}', '{\\r', '\\rtf1 notes']) {
      expect(detectBinarySignature(Buffer.from(text))).toBeNull();
    }
  });

  test('capture refuses it from a file and from stdin, and says how to bring the text in', async () => {
    const file = join(home, 'notes.rtf');
    writeFileSync(file, RTF);
    for (const run of [
      await runCli(['capture', '--file', file], { home }),
      await runCli(['capture', '--stdin'], { home, stdin: RTF }),
    ]) {
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain('refusing to capture RTF content');
      expect(run.stderr).toContain('.docx');
      expect(run.stderr).not.toContain('pdftotext');
    }
  });

  test('append and the document converters refuse it', async () => {
    expect(() => decodeTextInput(Buffer.from(RTF), 'notes.rtf')).toThrow(/RTF document/);
    await expect(defaultDocumentConverterRegistry.convert(Buffer.from(RTF), { filename: 'notes.txt' })).rejects.toThrow(/RTF/);
  });
});
