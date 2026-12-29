/** #13360: a feed or article page is read in the character set it declares. Before, every accented letter became U+FFFD. */
import { describe, expect, test } from 'bun:test';
import type { HttpFetchFn } from '../src/core/published-works/types.ts';
import { fetchPublicUrlSnapshot } from '../src/core/published-works/youtube-api.ts';
import { preflightPublishedWorksAdd } from '../src/core/published-works/source-add.ts';

const latin1 = (text: string) => Buffer.from(text, 'latin1');
const serve = (body: Buffer, type: string): HttpFetchFn => async ({ url }) => ({ ok: true, status: 200, statusText: 'OK', url, headers: new Headers({ 'content-type': type }), body });
const html = (head: string, text: Buffer) => Buffer.concat([latin1(`<html><head>${head}<title>Notes</title></head><body><article><p>`), text, latin1('</p></article></body></html>')]);
const article = async (head: string, text: Buffer, type: string) => (await fetchPublicUrlSnapshot('https://blog-example.com/a', { http: serve(html(head, text), type) })).body_text?.trim();
const TEXT = 'El año pasado, Pérez volvió a León.';

describe('the text of an article page', () => {
  test('in ISO-8859-1, named by the header, a meta tag or an http-equiv tag', async () => {
    for (const [head, type] of [['', 'text/html; charset=ISO-8859-1'], ['<meta charset="iso-8859-1">', 'text/html'], ['<meta charset="utf-8">', 'text/html; charset="iso-8859-1"'],
      ['<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">', 'text/html']] as const) expect(await article(head, latin1(TEXT), type)).toBe(TEXT);
  });
  test('in Windows-1252, windows-1251 and GBK', async () => {
    const quoted = Buffer.concat([latin1('40 '), Buffer.from([0x80]), latin1(', '), Buffer.from([0x93]), latin1('última'), Buffer.from([0x94])]);
    expect(await article('', quoted, 'text/html; charset=windows-1252')).toBe('40 €, “última”');
    expect(await article('', Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]), 'text/html; charset=windows-1251')).toBe('Привет');
    expect(await article('', Buffer.from([0xc4, 0xe3, 0xba, 0xc3]), 'text/html; charset=gbk')).toBe('你好');
  });
  test('with no label, or one nobody knows, reads as Windows-1252', async () => {
    for (const type of ['text/html', 'text/html; charset=x-unknown', '']) expect(await article('', latin1('Pérez'), type)).toBe('Pérez');
  });
  test('in UTF-8 is unchanged, under a wrong label too; one damaged byte costs only itself', async () => {
    for (const type of ['text/html; charset=utf-8', 'text/html', 'text/html; charset=iso-8859-1']) {
      expect(await article('', Buffer.from(TEXT), type)).toBe(TEXT);
      expect(await article('', Buffer.concat([Buffer.from('Reunión en León '), Buffer.from([0xff]), Buffer.from(' y café')]), type)).toBe('Reunión en León \ufffd y café');
    }
    for (const type of ['text/html; charset=utf-8', 'text/html']) expect(await article('', Buffer.from('Status: \ufffd'), type)).toBe('Status: \ufffd');
  });
});
