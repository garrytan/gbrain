/**
 * #13075, #13077 and #13269: what a sender wrote survives Gmail ingestion when it
 * sits below or between quoted lines, after an inline attachment, or in a long message, through both the Gmail
 * API reader and the gbrain.io reader.
 *
 * Value: protects=a sender's own words below a quote, between quoted questions, after an ordinary "On ... wrote:" sentence and past 8,000 characters reach the thread page, and any cut is marked on the page and counted in the sync result; fails_when=trimQuotedReply drops unquoted lines under a reply header, a body is cut without [truncated], or a thread page grows past what an unmanaged source can rewrite; why_new=existing tests pin only top-posted replies and the 8,000 cap; seam=fetchImpl and gbrainioRunner.run; no_claim=mail already synced is not re-read, live Google or gbrain.io
 *
 * Synthetic mail only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { parseGoogleSourceConfig, runGoogleSync } from '../src/core/google/google-source.ts';
import { fitThreadBodies, htmlToText, messageBody, MESSAGE_MIN_CHARS, THREAD_BODY_BYTES, trimQuotedReply } from '../src/core/google/google-render.ts';
import { GmailClient } from '../src/core/google/google-clients.ts';
import { GbrainioGmailReader, gbrainioRunner } from '../src/core/google/gbrainio-gmail.ts';
import type { GmailMessageMeta } from '../src/core/google/types.ts';
import { buildSingleSyncJsonEnvelope } from '../src/core/sync-embed-backfill.ts';
import { withEnv } from './helpers/with-env.ts';
import { createConnectorFixture, googleConfig, json, options, withGoogleAccount } from './helpers/connector-fixture.ts';

const OWNER = 'owner@example.invalid';
const HOUR = 3_600_000;
const NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const HEADER = 'On Mon, Dec 21, 2026 at 10:00 AM Alice Example <alice@example.invalid> wrote:';
const HTML_HEADER = HEADER.replace('<', '&lt;').replace('>', '&gt;');
const b64url = (s: string) => Buffer.from(s, 'utf-8').toString('base64url');

const BOTTOM = `${HEADER}\r\n\r\n> Is the renewal still due in March?\r\n\r\nNo, it moved to 15 April.\r\n`;
const INLINE = `Answers inline.\r\n\r\n${HEADER}\r\n\r\n> 1. Is it signed?\r\n\r\nYes, copy attached.\r\n\r\n> 2. What is the price?\r\n\r\nEUR 12,400.\r\n`;

describe('trimQuotedReply keeps the sender\'s words around a quote (#13075)', () => {
  test('an answer below the quote', () => {
    expect(trimQuotedReply(BOTTOM)).toBe('No, it moved to 15 April.');
  });

  test('answers between quoted questions, without the questions', () => {
    expect(trimQuotedReply(INLINE).replace(/\r/g, '')).toBe('Answers inline.\n\nYes, copy attached.\n\nEUR 12,400.');
  });

  test('an answer directly under the header, above the quote', () => {
    expect(trimQuotedReply(`${HEADER}\nSigned today.\n> Is it signed?`)).toBe('Signed today.');
  });

  test.each([
    ['quote only', `Thanks, see you Friday.\r\n\r\n${HEADER}\r\n\r\n> Can we meet?\r\n> Alice\r\n`],
    ['nested quotes', `Thanks, see you Friday.\n\n${HEADER}\n> Yes.\n>\n> On Sun, Dec 20, 2026 at 9:00 AM Bob Example <bob@example.invalid> wrote:\n>> Can we meet?`],
    ['a quote with no space after the mark', `Thanks, see you Friday.\n\n${HEADER}\n>Can we meet?\n>\n>Please send 3 decks.\n>>Are you around?`],
    ['an unmarked quote that holds a German one', `Thanks, see you Friday.\n\n${HEADER}\nCan we meet?\n\nAm So., 20. Dez. 2026 um 09:00 Uhr schrieb Alice Example <alice@example.invalid>:\n> Are you around?`],
    ['the signature Gmail puts below the quote', `Thanks, see you Friday.\r\n\r\n${HEADER}\r\n\r\n> Can we meet?\r\n\r\n-- \r\nBob Example\r\nAcme Example\r\n`],
    ['a signature of several paragraphs below the quote', `Thanks, see you Friday.\n\n${HEADER}\n> Can we meet?\n\n-- \nBob Example\n\n+1 555 0100\n\nConfidential.`],
    ['a header with a date only, and a signature', 'Thanks, see you Friday.\n\nOn Mon, Dec 21, 2026, Alice Example wrote:\n> Can we meet?\n> Alice\n\n-- \nBob Example'],
    ['a header with a weekday only, and a signature', 'Thanks, see you Friday.\n\nOn Monday, Alice Example wrote:\n> Can we meet?\n\n-- \nBob Example'],
    ['an unmarked quote that holds an older marked one', `Thanks, see you Friday.\n\n${HEADER}\nCan we meet? Please send the deck.\n\nOn Sun, Dec 20, 2026 at 9:00 AM Bob Example <bob@example.invalid> wrote:\n> Are you around?`],
    ['a client that does not mark its quote', `Thanks, see you Friday.\n\n${HEADER}\nCan we meet?\nAlice`],
    ['a header with no time or address over nothing but a quote', 'Thanks, see you Friday.\n\nOn Monday, Alice Example wrote:\n> Can we meet?\n> Alice'],
  ])('a reply written above the quote is unchanged: %s', (_name, body) => {
    expect(trimQuotedReply(body)).toBe('Thanks, see you Friday.');
  });

  test('with nothing written above the quote, a signature line drops nothing', () => {
    expect(trimQuotedReply(`${HEADER}\n> Is it signed?\n\n-- \nYes, signed today.`)).toContain('Yes, signed today.');
  });

  test('an answer directly under the header stays when the quoted message starts with its own header', () => {
    expect(trimQuotedReply(`${HEADER}\nYes, approved.\n\nOn Sun, Dec 20, 2026 at 9:00 AM Bob Example <bob@example.invalid> wrote:\n> Can you sign?\n\nI signed today.`)).toMatch(/^Yes, approved\.[^]*I signed today\.$/);
  });

  test('a figure that starts with a greater-than sign is an answer', () => {
    expect(trimQuotedReply(`${HEADER}\n> What share?\n\n>50% of revenue.`)).toBe('>50% of revenue.');
  });

  test('a figure or a numbered question right under a reply header is the quote', () => {
    expect(trimQuotedReply(`${HEADER}\n>1. Is it signed?\nYes, signed.`)).toBe('Yes, signed.');
    expect(trimQuotedReply(`${HEADER}\n\n>50% at risk?\nNo, less.`)).toBe('No, less.');
    expect(trimQuotedReply(`>50% of revenue.\n\n${HEADER}\n>1. What share?`)).toBe('>50% of revenue.');
    expect(trimQuotedReply(`>50% of revenue.\n\n${HEADER}\n>What share?`)).toBe('>50% of revenue.');
    expect(trimQuotedReply(`${HEADER}\n>50% of revenue.\n\n> What share?`)).toBe('>50% of revenue.');
    expect(trimQuotedReply(`${HEADER}\n> What share?\n>50% of revenue.`)).toBe('>50% of revenue.');
    expect(trimQuotedReply(`${HEADER}\n>1. What share?\n\n>50% of revenue.\n\n> 2. By when?\nMonday.`)).toBe('>50% of revenue.\n\nMonday.');
    expect(trimQuotedReply(`${HEADER}\n>1. What share?\n>50% of revenue.`)).toBe('>50% of revenue.');
    expect(trimQuotedReply(`>Can you make it?\nYes, see below.\n\n${HEADER}\n>1. Is it signed?\nYes, signed.`)).toBe('>Can you make it?\nYes, see below.\n\nYes, signed.');
    expect(trimQuotedReply(`Thanks.\n\n${HEADER}\n>10:00 on Monday?\n>Let me know by\n>2026-12-22 please.`)).toBe('Thanks.');
    expect(trimQuotedReply(`${HEADER}\n>What share?\n\n>50% of revenue.\n>By when?\nMonday.`)).toBe('>50% of revenue.\nMonday.');
    const report = 'On page 3 the auditor wrote:\n>50% of revenue is at risk.';
    expect(trimQuotedReply(report)).toBe(report);
  });

  test.each([
    'Two points.\n\nOn page 3 the auditor wrote:\n"Accounts are fine."\n\nI disagree, we should reopen it.',
    'Two points.\n\nOn 5 May 2026 the board wrote:\nWe approve.\n\nI disagree, we should reopen it.',
    'Two points.\n\nOn page 3 the auditor wrote:\n> Accounts are fine.\n\nI disagree, we should reopen it.',
    'Two points.\n\nOn 5 May 2026 the board wrote:\n> We approve.\n\nI disagree, we should reopen it.',
    'On Monday, Dec 21, 2026, I wrote:\n> I approve.\n\nI withdraw that approval.',
    'On Friday we reviewed what the board in 2026 wrote:\n> We approve.\n\nI disagree.',
  ])('a sentence that only looks like a reply header cuts nothing: %#', (text) => {
    expect(trimQuotedReply(text)).toBe(text);
  });

  test('a real reply header after such a sentence still cuts its quote', () => {
    const own = 'On page 3 the auditor wrote:\n"Accounts are fine."\n\nI disagree.';
    expect(trimQuotedReply(`${own}\n\n${HEADER}\n> Any comments?`)).toBe(own);
  });

  test('an unmarked quote that holds an older reply is left out, however that reply starts', () => {
    const quote = `Sounds good, thanks!\n\n${HEADER}\nCan you send the numbers?\n\n`;
    expect(trimQuotedReply(`${quote}>\n> ${HEADER}\n> First draft.`)).toBe('Sounds good, thanks!');
    expect(trimQuotedReply(`${quote}> On Mon, Dec 21, 2026 at 9:00 AM Bob Example wrote:\n> First draft.`)).toBe('Sounds good, thanks!');
    for (const older of ['-----Original Message-----\nFrom: Bob', '---------- Forwarded message ---------\nFrom: Bob', 'From: Bob Example <bob@example.invalid>\nSent: Sunday']) {
      expect(trimQuotedReply(`${quote}${older}\n\n> First draft.`)).toBe('Sounds good, thanks!');
    }
  });

  test('with nothing written above the header, an unmarked quote that holds an older reply is left out', () => {
    for (const older of [`On Sun, Dec 20, 2026 at 9:00 AM Bob Example wrote:\n> First draft.`, '-----Original Message-----\nFrom: Bob\n> First draft.', '>', `-----Original Message-----\n> First draft.\n\n-- \nOwner`]) {
      expect(trimQuotedReply(`${HEADER}\nCan you sign?\n\n${older}`)).toBe('');
    }
    expect(trimQuotedReply(`${HEADER}\nYes, approved.\n\n> On Sun, Dec 20, 2026 at 9:00 AM Bob Example wrote:\n>> Can you sign?`)).toBe('Yes, approved.');
    expect(trimQuotedReply(`${HEADER}\nCan you sign?\n\n-----Original Message-----\nFrom: Bob\n> First draft.\n\nSigned and attached.`)).toContain('Signed and attached.');
  });

  test('a header with a date in a mail client\'s format and no time', () => {
    expect(trimQuotedReply('Answers below.\n\nOn Mon, Dec 21, 2026, Alice Example wrote:\n> Can you sign?\n\nSigned today.')).toBe('Answers below.\n\nSigned today.');
    const own = 'On Mon, Dec 21, 2026, I wrote:\n> I approve.\n\nI withdraw that approval.';
    expect(trimQuotedReply(own)).toBe(own);
  });

  test('a quote mark with nothing in it does not let an unmarked quote through', () => {
    expect(trimQuotedReply(`Sounds good!\n\n${HEADER}\nCan you send the contract?\n>`)).toBe('Sounds good!');
    expect(trimQuotedReply(`Sounds good!\n\n${HEADER}\n>\nApproved.`)).toBe('Sounds good!\n\nApproved.');
  });

  test('a blank quoted line hides neither an answer below the quote nor an older header in an unmarked one', () => {
    const older = 'On Sun, Dec 20, 2026 at 10:00 AM Bob Example <bob@example.invalid> wrote:';
    expect(trimQuotedReply(`Answers below.\n\n${HEADER}\n>\n> ${older}\n>> Can you sign?\nYes, I signed today.`)).toBe('Answers below.\n\nYes, I signed today.');
    expect(trimQuotedReply(`Sounds good!\n\n${HEADER}\nCan you send the contract?\n\n${older}\n>`)).toBe('Sounds good!');
  });

  test('an attachment between the header and the quote', () => {
    const read = (isHtml: boolean, ...texts: string[]) => messageBody(texts.map((text) => ({ text, isHtml })));
    expect(read(false, HEADER, '>1. Is it signed?\nYes, signed today.')).toBe('Yes, signed today.');
    expect(read(false, HEADER, '>50% at risk?\nNo, less.')).toBe('No, less.');
    expect(read(true, `<div>${HTML_HEADER}</div>`, '<blockquote style="border-left:1px solid #ccc">Can you send the deck?</blockquote><div>Yes, sending today.</div>')).toBe('Yes, sending today.');
  });

  test('comments inside an Outlook Original Message block are still cut (known limit)', () => {
    expect(trimQuotedReply('Note.\n\n-----Original Message-----\nFrom: Alice\nIs it signed?\n\nYES.')).toBe('Note.');
  });
});

describe('HTML-only replies (#13075)', () => {
  const read = (text: string) => messageBody([{ text, isHtml: true }]);

  test('Gmail: answers between quote blocks', () => {
    expect(read(`<div dir="ltr">Answers inline.</div><br><div class="gmail_quote"><div class="gmail_attr">${HTML_HEADER}<br></div><blockquote class="gmail_quote"><div>1. Is it signed?</div></blockquote><div>Yes, copy attached.</div><blockquote class="gmail_quote"><div>2. What is the price?</div><blockquote><div>older</div></blockquote><div>Alice</div></blockquote><div>EUR 12,400.</div></div>`))
      .toBe('Answers inline.\n\nYes, copy attached.\n\nEUR 12,400.');
  });

  test('Apple Mail: the header sits inside the quote block', () => {
    expect(read(`<div><blockquote type="cite"><div>${HTML_HEADER}</div><br><div>Is it signed?</div></blockquote></div><div>Signed today.</div>`)).toBe('Signed today.');
  });

  test('a reply above the quote is unchanged, and an indented paragraph is the sender\'s', () => {
    expect(read(`<div>Thanks.</div><div class="gmail_attr">${HTML_HEADER}</div><blockquote class="gmail_quote">Can we meet?</blockquote>`)).toBe('Thanks.');
    expect(read(`<div class="gmail_attr">${HTML_HEADER}</div><blockquote class="gmail_quote">Price?</blockquote><blockquote style="margin:0 0 0 40px;border:none">EUR 12,400.</blockquote>`)).toBe('EUR 12,400.');
    expect(read(`<div>${HTML_HEADER}</div><blockquote style="margin:0 0 0 40px;border:none">EUR 12,400.</blockquote><blockquote class="gmail_quote">Price?</blockquote>`)).toBe('EUR 12,400.');
  });

  test.each([
    ['Gmail signature below the quote', `<div dir="ltr">Thanks!</div><br><div class="gmail_quote"><div class="gmail_attr">${HTML_HEADER}<br></div><blockquote class="gmail_quote">Can you sign?</blockquote></div><div><br></div><span class="gmail_signature_prefix">-- </span><br><div class="gmail_signature">Bob Example<div><br></div><div>+1 555 0100</div></div>`],
    ['an unlabelled quote block that holds a labelled one', `<div>Thanks!</div><div>${HTML_HEADER}</div><blockquote style="border-left:1px solid"><div>Can you sign?</div><blockquote type="cite"><div>First draft.</div></blockquote></blockquote>`],
    ['an unmarked quote that holds an indented Apple Mail one', `<div>Thanks!</div>\n<div>${HTML_HEADER}</div>\n<div>\n  <div>Can you sign?</div>\n  <blockquote type="cite">\n    <div>${HTML_HEADER}</div>\n    <div>First draft.</div>\n  </blockquote>\n</div>`],
    ['an unmarked quote that holds a Gmail one', `<div>Thanks!</div><div>${HTML_HEADER}</div><div><div>Can you sign?</div><div class="gmail_attr">${HTML_HEADER}</div><blockquote class="gmail_quote">First draft.</blockquote></div>`],
    ['an unmarked quote that holds an Apple Mail one', `<div>Thanks!</div><div>${HTML_HEADER}</div><div><div>Can you sign?</div><blockquote type="cite"><div>${HTML_HEADER}</div><div>First draft.</div></blockquote></div>`],
  ])('a reply above the quote is unchanged: %s', (_name, html) => {
    expect(read(html)).toBe('Thanks!');
  });

  test('answers below a quoted picture, beside a figure, and after a block that never closes', () => {
    expect(read(`<blockquote type="cite"><div>${HTML_HEADER}</div><br><div><img src="cid:1"></div></blockquote><div>Approved.</div>`)).toBe('Approved.');
    expect(read(`<div>${HTML_HEADER}</div><blockquote type="cite">Share?</blockquote><div>&gt;50%.</div><blockquote type="cite">When?</blockquote><div>Monday.</div>`)).toBe('>50%.\nMonday.');
    expect(read(`<div>${HTML_HEADER}</div><blockquote class="gmail_quote"><div>Q1?</div><blockquote class="gmail_quote"><div>Old</div></blockquote><div>YES.</div>`)).toContain('YES.');
  });

  test('a quote block that opens on a line with text', () => {
    expect(read(`<div>${HTML_HEADER}<blockquote type="cite"><div>Can you send the deck?</div></blockquote></div><div>Yes, sending today.</div>`)).toBe('Yes, sending today.');
    expect(read(`<div>${HTML_HEADER}</div><blockquote class="gmail_quote"><div>1. Budget?</div></blockquote><div>$50k.<blockquote class="gmail_quote"><div>2. Launch date?</div></blockquote>Friday.</div>`)).toBe('$50k.\n\nFriday.');
  });

  test('later quotes in the style of the first one, and lines that start with a greater-than sign', () => {
    const bar = '<blockquote style="border-left:1px solid #ccc">';
    expect(read(`<div>${HTML_HEADER}</div>${bar}1. Can you sign?</blockquote><div>Yes.</div>${bar}2. Can you pay?</blockquote><div>Thursday.</div>`)).toBe('Yes.\nThursday.');
    expect(read(`<div>${HTML_HEADER}</div>${bar}Can you sign?</blockquote><div>Clause 4 says:</div><blockquote style="border-left:3px solid red">Either party may sign.</blockquote>`)).toBe('Clause 4 says:\nEither party may sign.');
    expect(read(`<div>${HTML_HEADER}</div><blockquote type="cite">1. Signed?</blockquote><div>Yes.</div><div>&gt; 2. Price?</div><div>USD 120.</div>`)).toBe('Yes.\nUSD 120.');
  });

  const BAR = 'border-left:1px solid #ccc';
  test.each([
    ['other IDs', `id="q1" style="${BAR}"`, `id="q2" style="${BAR}"`],
    ['other spacing', `style="${BAR}"`, 'style="margin:0; Border-Left: 1px  solid #CCC;"'],
    ['a label on the first only', `class="gmail_quote" style="${BAR}"`, `style="${BAR}"`],
  ])('a later quote with the bar of the first one: %s', (_name, first, later) => {
    expect(read(`<div>${HTML_HEADER}</div><blockquote ${first}>1. Signed?</blockquote><div>Yes.</div><blockquote ${later}>2. Paid?</blockquote><div>Thursday.</div>`)).toBe('Yes.\nThursday.');
  });

  test.each(['<div>&nbsp;</div>', '<p>&#160;</p>', '<p>&#xA0;</p>', '<div>\u200b</div>', '<div>&zwnj;</div>', `<div style="${'x'.repeat(900)}"><br></div>`])('a spacer between the header and a quote with a bar: %#', (spacer) => {
    expect(read(`<div>${HTML_HEADER}</div>${spacer}<blockquote style="${BAR}">Can you sign?</blockquote><div>Yes, signed today.</div>`)).toContain('Yes, signed today.');
    expect(read(`<div>${HTML_HEADER}</div>${spacer}<blockquote style="${BAR}">Can you sign?</blockquote><div>Yes, signed today.</div>`)).not.toContain('Can you sign?');
  });

  test('a quote block with nothing in it does not let an unmarked quote through', () => {
    for (const empty of ['', '<br>', '&gt; &nbsp;']) {
      expect(read(`<div>Sounds good!</div><div>${HTML_HEADER}</div><div>Can you send the contract?</div><blockquote class="gmail_quote">${empty}</blockquote>`)).toBe('Sounds good!');
    }
    expect(read(`<div>Thanks.</div><div>${HTML_HEADER}</div><blockquote type="cite"><img src="cid:1"></blockquote><div>Approved.</div>`)).toBe('Thanks.\n\nApproved.');
    expect(read(`<div>${HTML_HEADER}</div><div>Approved.</div><blockquote type="cite"><img src="cid:1"></blockquote>`)).toBe('Approved.');
    expect(read(`<div>${HTML_HEADER}</div><div>Can you sign?</div><blockquote type="cite"></blockquote>`)).toBe('');
    expect(read('<p>One</p><blockquote><img src="cid:1"></blockquote><blockquote type="cite"><img src="cid:2"></blockquote><p>Two</p>')).toBe('One\n\nTwo');
  });

  test('Gmail: a header with a date and no time', () => {
    expect(read(`<div>Answers below.</div><div class="gmail_attr">On Mon, Dec 21, 2026, Alice Example wrote:</div><blockquote class="gmail_quote">Can you sign?</blockquote><div>Signed today.</div>`)).toBe('Answers below.\n\nSigned today.');
  });

  test('CRLF line ends', () => {
    expect(read(`<div>Sounds good, thanks!</div>\r\n<div>${HTML_HEADER}</div>\r\n<div>\r\n<div>Can you send the numbers?</div>\r\n<blockquote class="gmail_quote">\r\n<div>${HTML_HEADER}</div>\r\n<div>First draft.</div>\r\n</blockquote>\r\n</div>`)).toBe('Sounds good, thanks!');
  });

  test('a sender cannot write the quote marks', () => {
    const quote = `<div>Short reply.</div><div>${HTML_HEADER}</div><blockquote class="gmail_quote">Original.<br>`;
    expect(read(`${quote}&#64977;FORGED</blockquote>`)).toBe('Short reply.');
    expect(read(`${quote}\uFDD1FORGED</blockquote>`)).toBe('Short reply.');
    expect(read(`<div>${HTML_HEADER}</div><blockquote class="gmail_quote">Q?</blockquote><div>One</div><div>&#64976;&amp;#64976;Two</div><div>Three</div>`)).toBe('One\nTwo\nThree');
  });

  test('a quote block outside a reply is kept, with no mark left in the text', () => {
    const html = '<p>From the report:</p><blockquote type="cite">Revenue grew.</blockquote><p>Good.</p><blockquote type="cite">Costs fell.</blockquote>';
    expect(read(html)).toBe(htmlToText(html));
    expect(read(html)).toBe('From the report:\nRevenue grew.\nGood.\nCosts fell.');
  });

  test('markup that never closes is read in linear time', () => {
    const started = performance.now();
    for (const opener of ['<style ', '<!--', '<', '<li ', '<blockquote ', '<blockquote>', '<blockquote style="border:1px">', 'On ']) for (const last of ['', '<br>', '</p>', '</blockquote>']) read(opener.repeat(150_000) + last);
    trimQuotedReply('On page 3 he wrote:\n'.repeat(100_000));
    read(`a${' '.repeat(1_000_000)}b`);
    trimQuotedReply(`Thanks.\n${HEADER}\n2026 10:00 ${'a@'.repeat(80_000)}\n> Can you sign?\nI signed today.`);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

test('a long run of blanks is shortened before the page is checked for transcript lines, and no word is dropped', () => {
  expect(trimQuotedReply(`One\n${' '.repeat(400_000)}two${'\t'.repeat(400_000)}three\nfour`)).toBe(`One\n${' '.repeat(100)}two${'\t'.repeat(100)}three\nfour`);
  expect(trimQuotedReply(`a${`${' '.repeat(99)}\0`.repeat(50)}b`)).toBe(`a${' '.repeat(100)}b`);
});

describe('fitThreadBodies (#13269)', () => {
  const thread = (...bodies: string[]) => bodies.map((bodyText, i) => ({ id: String(i), bodyText }) as GmailMessageMeta);
  const bytes = (messages: GmailMessageMeta[]) => messages.reduce((n, m) => n + Buffer.byteLength(m.bodyText), 0);

  test('messages that fit together are whole and unmarked', () => {
    const messages = thread('a'.repeat(200_000), 'b'.repeat(299_000));
    fitThreadBodies(messages);
    expect(messages.map((m) => [m.bodyText.length, m.bodyTruncated])).toEqual([[200_000, undefined], [299_000, undefined]]);
  });

  test('only the longest messages are cut, to the thread limit, and marked', () => {
    const messages = thread('a'.repeat(900_000), 'short', '\u{1F600}'.repeat(200_000));
    fitThreadBodies(messages);
    expect(bytes(messages)).toBeLessThanOrEqual(THREAD_BODY_BYTES + 100);
    expect(bytes(messages)).toBeGreaterThan(THREAD_BODY_BYTES - 100);
    expect(messages.map((m) => m.bodyTruncated)).toEqual([true, undefined, true]);
    expect(messages.map((m) => m.bodyText.endsWith('\n[truncated]'))).toEqual([true, false, true]);
    expect(messages.every((m) => m.bodyText.isWellFormed())).toBe(true);
  });

  test('a thread of very many long messages is no larger than it was under the 8,000 character limit', () => {
    const messages = thread(...Array.from({ length: 140 }, () => 'x'.repeat(20_000)));
    fitThreadBodies(messages);
    expect(messages.every((m) => m.bodyText === 'x'.repeat(MESSAGE_MIN_CHARS) + '\n[truncated]')).toBe(true);
  });
});

describe('the gbrain.io reader trims and fits the same way', () => {
  const realRun = gbrainioRunner.run;
  afterEach(() => { gbrainioRunner.run = realRun; });

  test('answers around the quote and long bodies are kept; a cut is marked', async () => {
    const bodies = [BOTTOM.replace('No, it', '\uFDD0No, it'), INLINE, 'x'.repeat(40_000), 'y'.repeat(700_000)];
    gbrainioRunner.run = async () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({ account: OWNER, thread_id: '17aa000000000001', messages: bodies.map((body, i) => ({
      account: OWNER, id: `18aa00000000000${i}`, received_at: new Date(NOW_MS - (9 - i) * HOUR).toISOString(), from: 'bob@example.invalid', to: OWNER, subject: 'Renewal', state: 'received', body, attachments: [] })) }) });
    const { messages } = await new GbrainioGmailReader('gbrainio', OWNER).getThread('17aa000000000001', OWNER);
    expect(messages[0]!.bodyText).toBe('No, it moved to 15 April.');
    expect(messages[1]!.bodyText).toContain('EUR 12,400.');
    expect(messages[2]!.bodyText).toBe('x'.repeat(40_000));
    expect(messages[3]!.bodyText.endsWith('\n[truncated]')).toBe(true);
    expect(messages.map((m) => m.bodyTruncated === true)).toEqual([false, false, false, true]);
  });
});

describe('Gmail sync stores the whole message (#13075, #13077, #13269)', () => {
  const { engines, env, source, setup, teardown } = createConnectorFixture();
  beforeAll(setup, 120_000);
  afterAll(teardown);

  test('pages, sync result and a later reply, managed and unmanaged', async () => withEnv(env, async () => {
    const long = 'A clause of the master agreement.\n'.repeat(900) + 'FINAL TERM: net 45 days.';
    const hugeHtml = '<span style="font-size:11px"></span>'.repeat(5_000) + '<p>HTML FINAL TERM.</p>';
    const threads: Array<{ id: string; subject: string; mime: string; bodies: string[] }> = [
      { id: '17aa000000000010', subject: 'bottom', mime: 'text/plain', bodies: [BOTTOM] },
      { id: '17aa000000000011', subject: 'inline', mime: 'text/plain', bodies: [INLINE] },
      { id: '17aa000000000012', subject: 'long', mime: 'text/plain', bodies: [long] },
      { id: '17aa000000000013', subject: 'markup', mime: 'text/html', bodies: [hugeHtml] },
      { id: '17aa000000000015', subject: 'split', mime: 'multipart/mixed', bodies: ['Here is the chart.|The renewal price is EUR 12,400.'] },
      { id: '17aa000000000014', subject: 'oversized', mime: 'text/plain', bodies: ['One line of a pasted log file.\n'.repeat(60_000), 'Short second message.'] },
    ];
    const html = (text: string) => ({ mimeType: 'text/html', body: { data: b64url(`<p>${text}</p>`) } });
    const image = { mimeType: 'image/png', filename: 'chart.png', headers: [{ name: 'Content-Disposition', value: 'inline; filename="chart.png"' }], body: { attachmentId: 'att-1', size: 2048 } };
    for (const engine of engines) for (const managed of [true, false]) {
      let historyId = '10';
      let replied = false;
      const messagesOf = (t: (typeof threads)[number]) => [...t.bodies, ...(replied && t.subject === 'oversized' ? ['NEW REPLY: approved.'] : [])].map((body, i) => ({
        id: `${t.id}${i}`, threadId: t.id, labelIds: ['INBOX'], internalDate: String(NOW_MS - (40 - i) * HOUR),
        payload: { mimeType: t.mime, headers: [{ name: 'From', value: 'Bob Example <bob@example.invalid>' }, { name: 'To', value: OWNER }, { name: 'Subject', value: t.subject }],
          ...(t.subject === 'split' ? { parts: [html(body.split('|')[0]!), image, html(body.split('|')[1]!)] } : { body: { data: b64url(body) } }) } }));
      const fetcher = async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
        if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId });
        if (u.pathname.endsWith('/users/me/messages')) return json({ messages: threads.flatMap((t) => messagesOf(t).map((m) => ({ id: m.id, threadId: t.id }))) });
        if (u.pathname.endsWith('/users/me/history')) return json({ historyId, history: replied && u.searchParams.get('startHistoryId') !== historyId ? [{ id: historyId, messages: [{ id: '17aa0000000000142', threadId: '17aa000000000014' }] }] : [] });
        const t = threads.find((x) => u.pathname.endsWith(`/threads/${x.id}`));
        return t ? json({ id: t.id, messages: messagesOf(t) }) : json({ error: { message: 'unexpected route' } }, 400);
      };
      const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
      const f = await source(engine, config);
      if (!managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      const sync = () => runGoogleSync(engine, f.id, parseGoogleSourceConfig(config, f.dir), options, withGoogleAccount(fetcher, OWNER));
      const page = async (subject: string) => (await engine.executeRaw<{ body: string; incomplete: string | null }>(
        "SELECT compiled_truth AS body, frontmatter->>'thread_incomplete' AS incomplete FROM pages WHERE source_id=$1 AND slug LIKE $2 AND deleted_at IS NULL", [f.id, `emails/%-${subject}-%`]))[0]!;

      const first = await sync();
      expect(first.status).toBe('first_sync');
      expect(first.messages_truncated).toBe(1);
      expect(buildSingleSyncJsonEnvelope(f.id, first).messages_truncated).toBe(1);
      expect((await page('bottom')).body).toContain('No, it moved to 15 April.');
      expect((await page('bottom')).body).not.toContain('_empty message_');
      const inline = (await page('inline')).body;
      expect(inline).toContain('Yes, copy attached.');
      expect(inline).toContain('EUR 12,400.');
      expect(inline).not.toContain('What is the price?');
      for (const [subject, words] of [['long', 'FINAL TERM: net 45 days.'], ['markup', 'HTML FINAL TERM.'], ['split', 'The renewal price is EUR 12,400.']] as const) {
        const { body, incomplete } = await page(subject);
        expect(body).toContain(words);
        expect(body).not.toContain('[truncated]');
        expect(incomplete).toBeNull();
      }
      const cut = await page('oversized');
      expect(cut.body).toContain('\n[truncated]\n');
      expect(cut.incomplete).toBe('true');

      // A later reply on the oversized thread still lands: its page stays small enough to rewrite.
      replied = true;
      historyId = '11';
      const second = await sync();
      expect(second.status).toBe('synced');
      expect(second.messages_truncated).toBe(1);
      expect((await page('oversized')).body).toContain('NEW REPLY: approved.');
      expect((await sync()).messages_truncated).toBeUndefined();
    }
  }), 240_000);

  test('a page stored cut by an earlier version is repaired only when its thread gets a new message', async () => withEnv(env, async () => {
    const realGetThread = GmailClient.prototype.getThread;
    for (const engine of engines) for (const managed of [true, false]) {
      const ids = { replied: '17aa000000000020', quiet: '17aa000000000021' };
      let historyId = '20';
      let reads: string[] = [];
      const messagesOf = (id: string) => [BOTTOM, ...(id === ids.replied && historyId === '21' ? ['Thanks.'] : [])].map((body, i) => ({
        id: `${id}${i}`, threadId: id, labelIds: ['INBOX'], internalDate: String(NOW_MS - (40 - i) * HOUR),
        payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: 'Bob Example <bob@example.invalid>' }, { name: 'To', value: OWNER }, { name: 'Subject', value: id }], body: { data: b64url(body) } } }));
      const fetcher = async (url: string) => {
        const u = new URL(url);
        if (u.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
        if (u.pathname.endsWith('/users/me/profile')) return json({ emailAddress: OWNER, historyId });
        if (u.pathname.endsWith('/users/me/messages')) return json({ messages: Object.values(ids).flatMap((id) => messagesOf(id).map((m) => ({ id: m.id, threadId: id }))) });
        if (u.pathname.endsWith('/users/me/history')) return json({ historyId, history: u.searchParams.get('startHistoryId') !== historyId ? [{ id: historyId, messages: [{ id: `${ids.replied}1`, threadId: ids.replied }] }] : [] });
        const id = Object.values(ids).find((x) => u.pathname.endsWith(`/threads/${x}`));
        if (!id) return json({ error: { message: 'unexpected route' } }, 400);
        reads.push(id);
        return json({ id, messages: messagesOf(id) });
      };
      const config = { ...googleConfig, g_account: OWNER, g_services: 'gmail', g_history_days: 30 };
      const f = await source(engine, config);
      if (!managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      const sync = (full = false) => runGoogleSync(engine, f.id, parseGoogleSourceConfig(config, f.dir), { ...options, full }, withGoogleAccount(fetcher, OWNER));
      const body = async (id: string) => (await engine.executeRaw<{ body: string }>(
        "SELECT compiled_truth AS body FROM pages WHERE source_id=$1 AND frontmatter->>'thread_id'=$2 AND deleted_at IS NULL", [f.id, id]))[0]!.body;

      GmailClient.prototype.getThread = async function (...args) {
        const thread = await realGetThread.apply(this, args);
        return { ...thread, messages: thread.messages.map((m) => ({ ...m, bodyText: '' })) };
      };
      try { await sync(); } finally { GmailClient.prototype.getThread = realGetThread; }
      expect(await body(ids.replied)).toContain('_empty message_');

      reads = [];
      await sync();
      await sync(true);
      expect(reads).toEqual([]);

      historyId = '21';
      await sync();
      expect(reads).toEqual([ids.replied]);
      expect(await body(ids.replied)).toContain('No, it moved to 15 April.');
      expect(await body(ids.quiet)).toContain('_empty message_');
    }
  }), 240_000);
});
