import { describe, expect, test } from 'bun:test';

import { extractBody } from '../src/core/google/google-clients.ts';
import { htmlToText, messageBody } from '../src/core/google/google-render.ts';

const b64url = (s: string): string => Buffer.from(s, 'utf-8').toString('base64url');

test('an HTML document labelled text/plain is flagged as markup', () => {
  const doc = '<!DOCTYPE html><html><head><style>p{color:red}</style></head><body><p>Hello team</p></body></html>';
  const out = extractBody({ mimeType: 'text/plain', body: { data: b64url(doc) } })[0]!;
  const body = out.isHtml ? htmlToText(out.text) : out.text;
  expect(out.isHtml).toBe(true);
  expect(body).toBe('Hello team');
});

test('a genuine plain part is kept as plain text', () => {
  const out = extractBody({
    mimeType: 'multipart/alternative',
    parts: [
      { mimeType: 'text/plain', body: { data: b64url('plain body wins') } },
      { mimeType: 'text/html', body: { data: b64url('<p>html body loses</p>') } },
    ],
  });
  expect(out).toEqual([{ text: 'plain body wins', isHtml: false }]);
});

describe('a body split around attachments keeps every piece (#13077)', () => {
  const plain = (text: string) => ({ mimeType: 'text/plain', body: { data: b64url(text) } });
  const html = (text: string) => ({ mimeType: 'text/html', body: { data: b64url(`<html><body><p>${text}</p></body></html>`) } });
  const tree = (kind: string, ...parts: object[]) => ({ mimeType: `multipart/${kind}`, parts });
  const image = { mimeType: 'image/png', filename: 'chart.png', headers: [{ name: 'Content-Disposition', value: 'inline; filename="chart.png"' }], body: { attachmentId: 'att-1', size: 2048 } };
  const read = (part: object) => messageBody(extractBody(part as never));
  const header = 'On Mon, Dec 21, 2026 at 10:00 AM Alice Example <alice@example.invalid> wrote:';
  const htmlHeader = header.replace('<', '&lt;').replace('>', '&gt;');
  const rich = (text: string) => ({ mimeType: 'text/html', body: { data: b64url(text) } });

  test.each<[string, object, string]>([
    ['plain text around an image', tree('mixed', plain('Before.'), image, plain('After.')), 'Before.\nAfter.'],
    ['HTML around an image', tree('mixed', html('Before.'), image, html('Middle.'), image, html('After.')), 'Before.\nMiddle.\nAfter.'],
    ['alternatives around an image, each read once', tree('mixed', tree('alternative', plain('Before.'), html('Before.')), image, tree('alternative', plain('After.'), html('After.'))), 'Before.\nAfter.'],
    ['HTML nested in an alternative is not stored twice', tree('alternative', html('Whole.'), tree('related', html('Whole.'), image)), 'Whole.'],
    ['a plain version wins over a split HTML version', tree('alternative', plain('Before.\nAfter.'), tree('mixed', html('Before.'), image, html('After.'))), 'Before.\nAfter.'],
    ['an HTML piece beside a plain one', tree('mixed', html('The offer is EUR 12,400.'), image, plain('List footer.')), 'The offer is EUR 12,400.\nList footer.'],
    ['an alternative, then HTML only', tree('mixed', tree('alternative', plain('Before.'), html('Before.')), image, html('After.')), 'Before.\nAfter.'],
    ['HTML documents labelled text/plain', tree('mixed', plain('<html><p>Before.</p></html>'), image, plain('<!doctype html><p>After.</p>')), 'Before.\nAfter.'],
    ['a blank plain version gives way to the HTML one', tree('alternative', plain(' \r\n'), html('Whole.')), 'Whole.'],
    ['an answer between quoted pieces', tree('mixed', rich(`<div>${htmlHeader}</div><blockquote type="cite">Is it signed?</blockquote><div>Yes.</div>`), image, rich('<blockquote type="cite">Price?</blockquote><div>EUR 12,400.</div>')), 'Yes.\nEUR 12,400.'],
    ['an answer after a quoted picture', tree('mixed', rich(`<div>${htmlHeader}</div><blockquote class="gmail_quote"><img src="cid:1"></blockquote>`), image, plain('Signed today.')), 'Signed today.'],
    ['a dated caption and an answer after a quoted picture', tree('mixed', rich(`<div>See below.</div><div>${htmlHeader}</div><blockquote type="cite"><img src="cid:1"></blockquote>`), image, plain('Results for Dec 21 at 10:00:\n> Price?\nUSD 12,400.')), 'See below.\n\nResults for Dec 21 at 10:00:\nUSD 12,400.'],
    ['a figure with a greater-than sign after a quote', tree('mixed', rich(`<div>${htmlHeader}</div><blockquote class="gmail_quote"><div>What share?</div></blockquote>`), image, plain('>50% of revenue.\nPlease confirm.')), '>50% of revenue.\nPlease confirm.'],
    ['a quote that spans an inline image', tree('mixed', rich(`<div>Sounds good.</div><blockquote type="cite"><div>${htmlHeader}</div><div>My logo:</div>`), image, rich('<div>Can you confirm the price?</div></blockquote>')), 'Sounds good.'],
    ['a plain piece beside an HTML one, character for character', tree('mixed', html('Before.'), image, plain('if a < b:\n    use("&lt;b&gt;")')), 'Before.\nif a < b:\n    use("&lt;b&gt;")'],
    ['two HTML documents with a header element', tree('mixed', rich('<html><head><title>A</title></head><body><header>Offer</header><p>The price is $500.</p></body></html>'), image, rich('<html><head><title>B</title></head><body><p>Valid today.</p></body></html>')), 'OfferThe price is $500.\nValid today.'],
    ['a plain quote below an HTML citation', tree('mixed', rich(`<blockquote type="cite">Terms.</blockquote><div>${htmlHeader}</div>`), image, plain('> Can you sign?\nSigned today.')), 'Terms.\n\nSigned today.'],
    ['a plain quote above an HTML one', tree('mixed', plain(`${header}\n> Question 1?\nAnswer 1.`), image, rich('<blockquote class="gmail_quote">Question 2?</blockquote><p>Answer 2.</p>')), 'Answer 1.\nAnswer 2.'],
  ])('%s', (_name, part, expected) => {
    expect(read(part)).toBe(expected);
  });

  test('attached messages, text files and delivery reports stay out of the body', () => {
    expect(read(tree('mixed', plain('Own words.'),
      { mimeType: 'message/rfc822', filename: '', parts: [plain('Attached old mail.')] },
      { mimeType: 'message/delivery-status', parts: [plain('Status: 5.1.1')] },
      { ...plain('File text.'), filename: 'notes.txt' },
      { ...plain('Unnamed file text.'), headers: [{ name: 'Content-Disposition', value: 'attachment' }] }))).toBe('Own words.');
  });

  test('a malformed part type does not lose the message', () => {
    expect(read(tree('mixed', plain('Own words.'), { mimeType: { toString: null }, parts: [] }))).toBe('Own words.');
  });
});
