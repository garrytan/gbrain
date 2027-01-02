/**
 * #15085: the page of a mail holds what its reader sees. Text hidden by plain means goes; whatever some reader is shown
 * stays: layouts that set font-size:0 on their wrappers, phone and dark-mode rules, white text on a colored button.
 */
import { describe, expect, test } from 'bun:test';
import { htmlToText, messageBody, renderCalendarEventPage } from '../src/core/google/google-render.ts';
import { plainTextFromHtml } from '../src/core/published-works/outside-html.ts';

const read = (html: string): string => messageBody([{ text: html, isHtml: true }]);
const mail = (body: string, css = ''): string => `<html><head><style>${css}</style></head><body><p>See you on Friday.</p>${body}<p>Bye</p></body></html>`;

describe('text the reader never sees is left out', () => {
  const cases: Record<string, [string, string?]> = {
    'display:none': ['<div style="display:none">HIDDEN</div>'],
    'display:none in capitals, important, unquoted': ['<DIV STYLE=DISPLAY:NONE!important>HIDDEN</DIV>'],
    'display:none on the parent': ['<div style="display:none"><p style="display:block">HIDDEN</p></div>'],
    'display:none from a class': ['<div class="x pre">HIDDEN</div>', '.pre{display:none}'],
    'display:none from an id': ['<div id="pre">HIDDEN</div>', '/* a */ td, div#pre { color: red; display: none }'],
    'a class that beats a tag rule': ['<div class="pre">HIDDEN</div>', '.pre{display:none} div{display:block}'],
    'font-size:0': ['<span style="font-size:0">HIDDEN</span>'],
    'font-size:0px': ['<span style="font-size: 0px; line-height: 0">HIDDEN</span>'],
    'the font shorthand': ['<span style="font:0/0 a">HIDDEN</span>'],
    'opacity:0': ['<p style="opacity:0">HIDDEN</p>'],
    'max-height:0 and overflow:hidden': ['<div style="max-height:0;overflow:hidden">HIDDEN</div>'],
    'a list in a flat box': ['<div style="height:0;overflow:hidden"><ul><li>HIDDEN</li></ul><p>HIDDEN</p></div>'],
    'white on white': ['<div style="background-color:#ffffff;color:#ffffff">HIDDEN</div>'],
    'black on black, with tags in it': ['<div style="background:#000;color:rgb(0, 0, 0)"><p><b>HIDDEN</b></p>HIDDEN</div>'],
    'white on white in a cell': ['<table><tr><td class="w" bgcolor="#FFF"><span>HIDDEN</span></td></tr></table>', '.w{color:white}'],
    'a ">" in a quoted value': ['<div title="a > b" style="display:none">HIDDEN</div>'],
    'a comma and a brace in a string': ['<div class="pre">HIDDEN</div>', '.q::after{content:"}, {"} .pre{display:none}'],
    'an unclosed element in a hidden one': ['<div style="display:none"><b><p>HIDDEN</div>'],
    'an end tag that closes nothing': ['<div style="display:none"></span></b></p>HIDDEN</div>'],
    'a comment that shows it to Outlook': ['<div style="display:none">HIDDEN</div>', '<!-- .a{color:red} -->'],
  };
  for (const [name, [html, css]] of Object.entries(cases)) {
    test(name, () => {
      expect(read(mail(html, css)).replace(/\n+/g, '\n')).toBe('See you on Friday.\nBye');
      expect(htmlToText(mail(html, css))).not.toContain('HIDDEN');
    });
  }

  test('in a Calendar description and a published-work feed too', () => {
    const html = 'Bring the slides.<div style="display:none">HIDDEN</div>';
    const page = renderCalendarEventPage({
      id: 'e1', summary: 'Weekly', description: html, startIso: '2026-07-10T17:00:00Z', endIso: '2026-07-10T18:00:00Z', allDay: false,
      organizer: 'alice@example.com', attendees: [], location: null, hangoutLink: null, htmlLink: 'https://calendar.example/x',
      status: 'confirmed', account: 'alice@example.com',
    });
    expect(JSON.stringify(page)).toContain('Bring the slides.');
    expect(JSON.stringify(page)).not.toContain('HIDDEN');
    expect(plainTextFromHtml(html)).not.toContain('HIDDEN');
  });

  test('a mail with nothing visible leaves an empty body', () => {
    expect(read('<div style="display:none">HIDDEN</div>')).toBe('');
  });
});

describe('text some reader is shown stays', () => {
  const cases: Record<string, [string, string?]> = {
    'a size set again inside font-size:0': ['<td style="font-size:0"><div style="font-size:13px">SHOWN</div></td>'],
    'the same in a table': ['<table><tr><td style="font-size:0"><div style="font-size:13px">SHOWN</div></td></tr></table>'],
    'white on a dark background': ['<div style="background-color:#111111;color:#ffffff">SHOWN</div>'],
    'white with no background declared': ['<div style="color:#ffffff">SHOWN</div>'],
    'white on white with a picture behind it': ['<div style="background:#fff url(https://e.example/a.png);color:#fff">SHOWN</div>'],
    'hidden on phones only': ['<div class="desk">SHOWN</div>', '@media (max-width: 600px) { .desk { display: none !important } }'],
    'hidden on desktops, shown on phones': ['<div class="phone">SHOWN</div>', '.phone{display:none} @media (max-width: 600px) { .phone { display: block !important } }'],
    'hidden by a rule only some readers apply': ['<div class="a">SHOWN</div>', '[data-ogsc] .a{display:none} u + .body .a{display:none}'],
    'shown by a later rule': ['<div class="a b">SHOWN</div>', '.a{display:none} .b{display:block}'],
    'shown by the element itself': ['<div class="a" style="display:block">SHOWN</div>', '.a{display:none}'],
    'a height of 0 that cuts nothing off': ['<div style="max-height:0">SHOWN</div>'],
    'a height of 0 with room in its padding': ['<div style="height:0;overflow:hidden;padding:20px">SHOWN</div>'],
    'an opacity above 0': ['<div style="opacity:0.05">SHOWN</div>'],
    'a small size': ['<div style="font-size:0.5px">SHOWN</div>'],
    'a link in the color of its background': ['<div style="background:#fff;color:#fff"><a href="https://e.example">SHOWN</a></div>'],
    'the rule of an Outlook comment': ['<div class="a">SHOWN</div>', '</style><!--[if mso]><style>.a{display:none}</style><![endif]--><style>'],
    'after a hidden cell without an end tag': ['<table><tr><td style="display:none">x<td>SHOWN</table>'],
    'after a hidden paragraph without an end tag': ['<p style="display:none">x<p>SHOWN'],
    'after a hidden void element': ['<img style="display:none" src="https://e.example/p.gif">SHOWN'],
    'white on the white of an outer element, where a picture can be in between': ['<table bgcolor="#FFF"><tr><td><font color="white">SHOWN</font></td></tr></table>'],
    'white on a named color': ['<body style="background:#ffffff"><div style="background:none navy;color:#ffffff">SHOWN</div></body>'],
    'white over a picture': ['<div style="background:#fff;color:#fff"><img src="https://e.example/a.jpg"><div style="position:absolute;top:60px">SHOWN</div></div>'],
    'white moved up over a picture': ['<div style="background:#fff;color:#fff"><img src="https://e.example/a.jpg"><p style="margin:-80px 0 0">SHOWN</p></div>'],
    'white that runs out of a flat box': ['<div style="background:#fff;color:#fff;max-height:0">SHOWN</div>'],
    'text that fades in': ['<h1 class="fade">SHOWN</h1>', '.fade{opacity:0;animation:show 1s ease-in forwards} @keyframes show{to{opacity:1}}'],
    'text that grows': ['<p style="font-size:0;-webkit-animation-name:grow">SHOWN</p>'],
    'a colored button with a ">" in its title': ['<div style="background:#fff;color:#fff"><b title="Shop now >" style="background:#0a66c2">SHOWN</b></div>'],
    'a size after a ">" in a title': [`<div style="font-size:0"><a title='Home > Sale' href="https://e.example" style="font-size:14px">SHOWN</a></div>`],
    'a button in a cell of size 0': ['<table><tr><td style="font-size:0"><button>SHOWN</button></td></tr></table>'],
    'a button in a white cell': ['<table><tr><td style="background:#fff;color:#fff"><button>SHOWN</button></td></tr></table>'],
    'a marked word on white': ['<p style="background:#fff;color:#fff"><mark>SHOWN</mark></p>'],
    'after a hidden tag that closes itself': ['<p>Intro</p><span id="more" style="display:none"/><div style="clear:both;height:0;overflow:hidden" /><p>SHOWN</p>'],
    'after a tag that closes itself in a hidden one': ['<div style="display:none"><div/></div><p>SHOWN</p>'],
    'after a hidden choice without an end tag': ['<select><option style="display:none">Choose<option>SHOWN</select>'],
    'moved out of a flat box': ['<div style="height:0;overflow:hidden">x<div style="position:absolute;top:40px">SHOWN</div></div>'],
    'a list in :not()': ['<div class="card">SHOWN</div>', ':not(.a, .card, .b){display:none}'],
    'a brace in a string in @media': ['<div class="desk">SHOWN</div>', '@media (max-width:600px){.q::after{content:"}"}.desk{display:none}}'],
    'more rules than any newsletter has': ['<div style="display:none">SHOWN</div>', '.a{color:red}'.repeat(6000)],
    'a style that names no value': ['<div style="display:;font-size">SHOWN</div>'],
  };
  for (const [name, [html, css]] of Object.entries(cases)) {
    test(name, () => { expect(read(mail(html, css))).toContain('SHOWN'); });
  }
});

test('an ordinary newsletter keeps every visible line and loses its preview line', () => {
  const css = `
    :root { color-scheme: light dark; }
    body, table, td { font-family: Arial, sans-serif; }
    .preheader { display: none !important; visibility: hidden; mso-hide: all; font-size: 1px; opacity: 0; }
    .only-phone { display: none; max-height: 0; overflow: hidden; }
    @media only screen and (max-width: 480px) { .only-phone { display: block !important; max-height: none !important } .only-desk { display: none !important } }
    @media (prefers-color-scheme: dark) { .card { background: #000000 !important; color: #ffffff !important } .light-logo { display: none } }
    [data-ogsc] .card { color: #ffffff !important }`;
  const text = read(`<!doctype html><html><head><style>${css}</style>
    <!--[if mso]><style>.card { display: none }</style><![endif]--></head>
    <body style="margin:0;background-color:#f4f4f4">
    <span class="preheader">PREVIEW three new guides &zwnj;&nbsp;&zwnj;&nbsp;</span>
    <div style="display:none;max-height:0;overflow:hidden">PREVIEW again</div>
    <!--[if mso]><table><tr><td><![endif]-->
    <table role="presentation" width="100%"><tr><td align="center" style="font-size:0;padding:10px 0">
      <div style="font-size:0px;text-align:left;display:inline-block;width:100%"><table width="100%"><tbody><tr>
        <td class="card" bgcolor="#ffffff" style="font-size:0px;padding:10px 25px;color:#333333"><div style="font-size:20px;line-height:1">Your July digest</div></td>
      </tr></tbody></table></div></td></tr></table>
    <table role="presentation" class="card" style="background:#ffffff"><tr>
      <td class="only-desk">Read it on a big screen</td><td class="only-phone">Read it on a phone</td></tr></table>
    <table><tr><td bgcolor="#2255cc" style="border-radius:4px"><a href="https://e.example/go" style="color:#ffffff;background-color:#2255cc;display:inline-block">Open the guide</a></td></tr></table>
    <table style="background-color:#ffffff"><tr><td style="background-color:#111111;color:#ffffff">Footer: Acme Example, 1 Main Street</td></tr></table>
    <img src="https://e.example/open.gif" width="1" height="1" style="display:none"></body></html>`);
  for (const line of ['Your July digest', 'Read it on a big screen', 'Read it on a phone', 'Open the guide', 'Footer: Acme Example, 1 Main Street']) expect(text).toContain(line);
  expect(text).not.toContain('PREVIEW');
});

test('a hostile mail is read in linear time', () => {
  const n = 60_000;
  const mails = [
    '<div style="display:none">'.repeat(n),
    '<a>'.repeat(n) + '</i>'.repeat(n),
    '<span>' + '<div><i>'.repeat(n) + '</span>'.repeat(n),
    '<b><p>'.repeat(n) + '</b>'.repeat(n),
    '<table><tr><td>'.repeat(n) + '</p></li>'.repeat(n),
    '<ul><li>'.repeat(n) + '</li>'.repeat(n),
    '<'.repeat(n * 8),
    '<div '.repeat(n * 2),
    `<div style="${'a:b;'.repeat(n * 2)}">x</div>`,
    `<style>${'.a{display:none}'.repeat(n)}</style>${'<p class="a">x'.repeat(n)}`,
    `<style>${'.a{display:none}'.repeat(1900)}</style>${Array.from({ length: 200 }, (_, i) => `<p class="a" id="${i}">x`).join('')}`,
    `<style>${'{'.repeat(n)}${'}'.repeat(n)}</style>x`,
    `<style>${'/*'.repeat(n)}</style>x`,
    '<style>'.repeat(n),
    `<style>${'a{'.repeat(n)}${'}'.repeat(n)}</style>x`,
    `<style>${'"'.repeat(n * 4)}</style>x`,
    `<style>.a::after{content:"${'\\"'.repeat(n * 4)}</style>x`,
    `<style>${':not('.repeat(n)}{color:red}</style>x`,
    `<style>${Array(2000).fill('.a').join(',')}{${'color:#111;'.repeat(800)}}</style>${Array.from({ length: 40 }, (_, i) => `<p class="a" id="${i}">x`).join('')}`,
    `<style>${'.a{color:red}'.repeat(4900)}</style>${Array.from({ length: n }, (_, i) => `<p class="a" id="${i}">x`).join('')}`,
    `<style>${'.a{color:red}'.repeat(4900)}</style>${'<p class="a">x'.repeat(n)}`,
    '<a =">" '.repeat(n),
    `${'<a b='.repeat(n)}">"`,
    `<a ${"b='".repeat(n * 2 + 1)}`,
  ];
  for (const html of mails) {
    const from = performance.now();
    htmlToText(html);
    expect([html.slice(0, 30), performance.now() - from < 3000]).toEqual([html.slice(0, 30), true]);
  }
});
