/**
 * #13206: what a published work's page keeps. A transcript that names its speakers is stored with the names, so a guest's
 * words never read as the owner's, and a `<` a post shows as text no longer deletes what follows it. Drives the real
 * catalog sync with a synthetic feed on PGLite, plus Postgres with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addSource } from '../src/core/sources-ops.ts';
import { parseCaptionsToText, parseFeedXml, sanitizeExternalText } from '../src/core/published-works/feed-parse.ts';
import { loadActivePublishedWorksSource } from '../src/core/published-works/lock.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import { normalizeOwnerTranscriptText } from '../src/core/published-works/transcript-fence.ts';
import type { FeedConfig, HttpFetchFn } from '../src/core/published-works/types.ts';
import { worksAttachTranscript, worksFeedsAdd } from '../src/core/published-works/works-ops.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

setDefaultTimeout(120_000);

const SITE = 'https://widget-co-example.com';
const xml = (s: string) => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const cue = (n: number, text: string) => `00:00:0${n}.000 --> 00:00:0${n + 1}.000\n${text}\n\n`;
const NAMED = 'WEBVTT\n\n' + cue(0, '<v Alice Example>Are you still at Widget Co?') + cue(1, '<v.loud Charlie Example>No, I left in March.\nThey were kind about it.') + cue(2, '<v Alice Example>And now?</v> <v Charlie Example>Resting.</v>');
const NAMED_TEXT = ['Alice Example: Are you still at Widget Co?', 'Charlie Example: No, I left in March. They were kind about it.', 'Alice Example: And now?', 'Charlie Example: Resting.'];

const rss = (n: number, item: string) => `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:podcast="https://podcastindex.org/namespace/1.0">
<channel><title>Widget Talk</title><item><guid>g${n}</guid><link>${SITE}/w/${n}</link><title>Item ${n}</title><pubDate>Mon, 02 Mar 2026 10:00:00 GMT</pubDate>${item}</item></channel></rss>`;
const blog: FeedConfig = { feed_id: 'feed_test', kind: 'blog', fetch_url: `${SITE}/feed`, display_url: `${SITE}/feed`, ownership: 'solo', role: 'author', subtype: 'article', added_at: '2026-01-01T00:00:00.000Z' };
const parseItem = (feedXml: string) => parseFeedXml(feedXml, 'application/xml', blog).items[0]!;

describe('#13206: transcripts keep who is speaking', () => {
  test('WebVTT voices become one paragraph per turn', () => {
    expect(parseCaptionsToText(NAMED, 'text/vtt').split('\n\n')).toEqual(NAMED_TEXT);
  });

  test('in a file that names speakers, a cue without a name is credited to nobody', () => {
    const vtt = 'WEBVTT\n\n' + cue(0, '<v Charlie Example>I sold my shares.') + cue(1, 'And you kept yours?');
    expect(parseCaptionsToText(vtt, 'text/vtt').split('\n\n')).toEqual(['Charlie Example: I sold my shares.', 'Unknown speaker: And you kept yours?']);
  });

  test('the podcast JSON format is read as turns, word by word or by sentence', () => {
    const words = (speaker: string | undefined, said: string) => said.split(' ').map((body, i) => ({ ...(speaker ? { speaker } : {}), startTime: i, endTime: i + 1, body }));
    const json = (segments: unknown) => parseCaptionsToText(JSON.stringify({ version: '1.0.0', segments }), 'application/json');
    expect(json([...words('Alice Example', 'Are you still there?'), ...words('Charlie Example', 'No, I left.'), ...words(undefined, 'Oh.')]).split('\n\n'))
      .toEqual(['Alice Example: Are you still there?', 'Charlie Example: No, I left.', 'Unknown speaker: Oh.']);
    expect(json(words(undefined, 'Nobody is named here.'))).toBe('Nobody is named here.');
    expect(parseCaptionsToText('{"other":"shape"}', 'application/json')).toBe('');
  });

  test('automatic captions, which show each line again, are read once; a line said twice elsewhere stays', () => {
    const auto = 'WEBVTT\nKind: captions\nLanguage: en\n\n' + cue(0, ' \nso<00:00:00.300><c> today</c>') + cue(1, 'so today\n ') + cue(2, 'so today\nwe<00:00:02.300><c> build</c>') + cue(3, 'we build\n ') + cue(4, 'we build\nwe<00:00:04.300><c> build</c>');
    expect(parseCaptionsToText(auto, 'text/vtt')).toBe('so today we build we build');
    expect(parseCaptionsToText('WEBVTT\n\n' + cue(0, 'No.') + cue(1, 'No.'), 'text/vtt')).toBe('No. No.');
  });

  test('in a file with word times, repeated speech stays and a voice still changes the speaker', () => {
    const lines = ['First line', 'No.', 'No.', 'I<00:00:03.500> went.', 'I', 'I stayed.'];
    expect(parseCaptionsToText('WEBVTT\n\n' + lines.map((l, i) => cue(i, l)).join(''), 'text/vtt')).toBe('First line No. No. I went. I I stayed.');
    const voices = cue(0, '<v Host>Did<00:00:00.500> you keep the shares?\n</v><v Guest>\nNo.</v>') + cue(1, '<v Host>What happened?\n</v><v Guest>\nI sold them.</v>');
    expect(parseCaptionsToText('WEBVTT\n\n' + voices, 'text/vtt').split('\n\n')).toEqual(['Host: Did you keep the shares?', 'Guest: No.', 'Host: What happened?', 'Guest: I sold them.']);
    const same = cue(0, '<v Host>\nYes<00:00:00.500> indeed.\n</v>') + cue(1, '<v Guest>\nYes indeed.\n</v>');
    expect(parseCaptionsToText('WEBVTT\n\n' + same, 'text/vtt').split('\n\n')).toEqual(['Host: Yes indeed.', 'Guest: Yes indeed.']);
    const music = cue(0, ' \n[Music]') + cue(1, '[Music]\n ') + cue(2, '[Music]\nhello<00:00:02.300><c> there</c>') + cue(3, 'hello there\n ');
    expect(parseCaptionsToText('WEBVTT\n\n' + music, 'text/vtt')).toBe('[Music] hello there');
  });

  test('a word said again after a timed one stays, in a file that rolls and in one that does not', () => {
    const apart = '00:00:00.000 --> 00:00:01.000\nNo<00:00:00.500>.\n\n00:00:02.000 --> 00:00:03.000\nNo.\n\n';
    for (const read of [(s: string) => parseCaptionsToText(s, 'text/vtt'), (s: string) => normalizeOwnerTranscriptText(s).replace(/\s+/g, ' ')]) {
      expect(read('WEBVTT\n\n' + apart)).toBe('No. No.');
      expect(read('WEBVTT\n\n' + cue(0, 'No<00:00:00.500>.') + cue(1, 'No.\nI mean it.'))).toBe('No. No. I mean it.');
      expect(read('WEBVTT\n\n' + apart + cue(4, ' \nI<00:00:04.500> left.') + cue(5, 'I left.\n '))).toBe('No. No. I left.');
      expect(read('WEBVTT\n\n' + cue(0, ' \nno') + cue(1, 'no\n ') + cue(2, 'no\nno') + cue(3, 'no\n ') + cue(4, 'no\nI<00:00:04.500> left'))).toBe('no no I left');
      const rolled = '00:00:45.000 --> 00:00:46.000\n \nI<00:00:45.500> left.\n\n00:00:46.000 --> 00:00:47.000\nI left.\n \n\n';
      expect(read('WEBVTT\n\n' + cue(0, 'No.') + '00:00:40.000 --> 00:00:41.000\nNo.\nI mean it.\n\n' + rolled)).toBe('No. No. I mean it. I left.');
      expect(read('WEBVTT\n\n' + cue(0, 'No.') + cue(1, 'No.\nI mean it.') + rolled + '00:00:59.000 --> 00:01:00.000\nI left.\nFor good.\n')).toBe('No. No. I mean it. I left. I left. For good.');
    }
  });

  test('cue numbers, identifiers, notes and styles are dropped, spoken numbers and words are not', () => {
    const srt = '1\n00:00:00,000 --> 00:00:01,000\nHow many?\n\n2\n00:00:01,000 --> 00:00:02,000\n42\n\n3\n00:00:02,000 --> 00:00:03,000\nNOTE that down.\n';
    expect(parseCaptionsToText(srt, 'application/x-subrip')).toBe('How many? 42 NOTE that down.');
    const vtt = 'WEBVTT - Widget Talk\n\nSTYLE\n::cue { color: red }\n\nNOTE\nnot spoken\n\nintro\n' + cue(0, 'a &lt; b &amp; c') + '01:00:00.000 --> 01:00:01.000 align:start\nLate.\n';
    expect(parseCaptionsToText(vtt, 'text/vtt')).toBe('a < b & c Late.');
  });

  test('an attached caption file keeps its speakers, an attached text file its lines', () => {
    expect(normalizeOwnerTranscriptText(NAMED).replace(/(\S)\n(?=\S)/g, '$1 ').split('\n\n')).toEqual(NAMED_TEXT);
    const text = 'Alice Example: load was < 10 before noon\n42\nCharlie Example: and > 20 after';
    expect(normalizeOwnerTranscriptText(text)).toBe(text);
  });

  test('a feed that offers several transcripts gives the one that can name speakers', () => {
    const tag = (file: string, type: string) => `<podcast:transcript url="${SITE}/${file}" type="${type}"/>`;
    expect(parseItem(rss(1, tag('a.srt', 'application/x-subrip'))).transcript_url).toBe(`${SITE}/a.srt`);
    expect(parseItem(rss(1, tag('a.srt', 'application/srt') + tag('a.vtt', 'text/vtt')))).toMatchObject({ transcript_url: `${SITE}/a.vtt`, transcript_fallback_url: `${SITE}/a.srt` });
  });
});

describe('#13206: a "<" shown as text keeps the words after it', () => {
  const HTML = '<p>Latency is &lt; 10 ms.</p><p>Then it doubled.</p><p>client -&gt; queue, <code>Map&lt;string, User&gt;</code>, <code>List&lt;User&gt;</code> and a &lt;details&gt; block.</p>';
  const body = (html: string, cdata: boolean) => parseItem(rss(1, `<content:encoded>${cdata ? `<![CDATA[${html}]]>` : xml(html)}</content:encoded>`)).body_text!;

  test('escaped and CDATA feeds give the same whole text', () => {
    for (const cdata of [false, true]) {
      const text = body(HTML, cdata);
      expect(text).toBe('Latency is < 10 ms.\nThen it doubled.\nclient -> queue, Map<string, User>, List&lt;User> and a &lt;details> block.');
      expect(sanitizeExternalText(text)).toBe(text);
    }
  });

  test('a raw "<" before a space or a number is text too', () => {
    expect(body('<p>if a < b and x <3 or n <= 4</p><p>next -> last</p>', true)).toBe('if a < b and x <3 or n <= 4\nnext -> last');
    expect(sanitizeExternalText('load <p99 budget, then a -> b')).toBe('load &lt;p99 budget, then a -> b');
  });

  test('real markup and what it runs still go, and no live tag is left', () => {
    const text = body('<p class="a">One</p><script>steal()</script><Script>steal()</Script><Svg/onload=steal()><img src=x onerror="steal()" alt="a > b"><x-card>Two</x-card><system>Three</system></document><!-- hidden --><unknown onclick=\'steal()\'>Four</unknown>', false);
    for (const word of ['One', 'Two', 'Three', 'Four']) expect(text).toContain(word);
    expect(text).not.toMatch(/steal|hidden|onerror|onclick|<[A-Za-z/!]/);
    expect(body('<p>&lt;script&gt;run()&lt;/script&gt; and &lt;!-- gbrain:x --&gt;</p>', true)).not.toMatch(/<[A-Za-z/!]/);
  });

  test('a "<" in an attribute, an unclosed script or comment, and letters that change length in lower case lose no word', () => {
    expect(body('<p title="a < b">One</p><img alt="x < y" src="z.png">Two', false)).toBe('One\nTwo');
    expect(body('İİİ<style>p{}</style>one <!-- a --> two<script>', true)).toBe('İİİone  two');
    expect(body('<p>Try foo = "<b>abc</b>" here</p>', true)).toBe('Try foo = "abc" here');
    expect(body('see <!-- and <head> after', false)).toMatch(/see .* and\s+after/);
  });

  test('a feed full of openings that never close is read in linear time', () => {
    const started = performance.now();
    for (const open of ['<!--', '<script>', '<header>', '<a "', '<', '<a x="', '<a x=\'" y ', '<a b ', '<a =']) sanitizeExternalText(open.repeat(100_000));
    expect(() => parseItem(`<rss><channel>${'<![CDATA['.repeat(100_000)}`)).toThrow();
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  test('Atom XHTML content is read', () => {
    const atom = (content: string) => parseItem(`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Widget Talk</title><entry><id>${SITE}/w/1</id><title type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml">On <i>rest</i></div></title><link href="${SITE}/w/1"/><published>2026-03-02T10:00:00Z</published>${content}</entry></feed>`);
    const item = atom('<content type="xhtml"><div xmlns="http://www.w3.org/1999/xhtml"><p>We moved the <b>whole</b> index: a &lt; b.</p><p>It took a week.</p></div></content>');
    expect([item.title, item.body_text]).toEqual(['On rest', 'We moved the whole index: a < b.\nIt took a week.']);
    expect(atom(`<content type="html">${xml('<p>Escaped &amp; fine</p>')}</content>`).body_text).toBe('Escaped & fine');
    expect(atom('<content type="html"><![CDATA[<p>Wrapped</p>]]></content>').body_text).toBe('Wrapped');
  });

  test('the key a work is known by does not change', () => {
    const key = (guid: string) => parseItem(`<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><item><guid>${guid}</guid><title>x</title></item></channel></rss>`).work_key;
    expect(key('<![CDATA[tag:a&b<c>]]>')).not.toBe(key('tag:a&amp;b&lt;c&gt;'));
    expect(KNOWN_KEYS).toEqual([key('<![CDATA[tag:a&b<c>]]>'), key('tag:a&amp;b')]);
    const odd = ['\uFDD0', '\uFDD0\uFDD0', '\uFDD0\uFDD1', '\uFDD0\uFDD1\uFDD0', '\uFDD1'].map(c => key(`opaque${c}value`));
    expect(new Set([...odd, key('<![CDATA[opaque&value]]>')]).size).toBe(6);
    expect(odd[3]).toBe(KNOWN_ODD_KEY);
    const link = parseItem('<rss><channel><title>T</title><item><link>https://widget-co-example.com/p?a=1&#x26;amp;b=2</link><title>x</title></item></channel></rss>');
    expect(KNOWN_REF_KEYS).toEqual([key('opaque&#x000026;value'), link.work_key]);
    expect(link.display_url).toBe('https://widget-co-example.com/p?a=1&b=2');
  });
});
/** As master computes them for these two guids: a changed key would publish the work a second time. */
const KNOWN_KEYS = ['feed:feed_test:a3c0f570ec1702bd', 'feed:feed_test:06ac804d950ec436'];
const KNOWN_ODD_KEY = 'feed:feed_test:098c65f881eea59e';
const KNOWN_REF_KEYS = ['feed:feed_test:b35a2d9a56e5cb09', 'url:1a8483152b94b649'];

for (const backend of testBackends()) describe(`[${backend}] #13206: the synced page`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let n = 0;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({ engine: 'pglite' } as never); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  });
  afterAll(async () => { await close?.(); });

  async function publish(kind: 'podcastFeed' | 'blogFeed', item: string, transcript?: { body: string; type: string }) {
    const id = `works-${++n}`, feed = rss(n, item);
    let served = transcript;
    const http: HttpFetchFn = async ({ url }) => {
      const isFeed = url.endsWith('/feed');
      if (!isFeed && !(served && url.endsWith('/transcript'))) throw new Error(`unexpected URL ${url}`);
      return { status: 200, statusText: 'OK', ok: true, headers: new Headers({ 'content-type': isFeed ? 'application/xml' : served!.type }), url, body: Buffer.from(isFeed ? feed : served!.body, 'utf8') };
    };
    await addSource(engine, { id, publishedWorks: { record: 'database' } });
    await worksFeedsAdd(engine, id, { [kind]: `${SITE}/feed`, ownership: 'solo', role: kind === 'blogFeed' ? 'author' : 'host' }, { http });
    const sync = async (opts: Record<string, unknown> = {}) => runPublishedWorksSync(engine, id, parsePublishedWorksSourceConfig((await loadActivePublishedWorksSource(engine, id)).config, ''), { noExtract: true, noEmbed: true, ...opts } as never, { http });
    const slug = (await sync()).pagesAffected[0]!;
    return { id, slug, sync, serve: (t: { body: string; type: string }) => { served = t; }, page: async () => (await engine.getPage(slug, { sourceId: id }))! };
  }
  const episode = (body: string, type: string) => publish('podcastFeed', `<podcast:transcript url="${SITE}/transcript" type="${type}"/>`, { body, type });

  test('an interview page says who spoke, and a later sync keeps it', async () => {
    const work = await episode(NAMED, 'text/vtt');
    for (let i = 0; i < 2; i++) {
      const { compiled_truth: text, frontmatter } = await work.page();
      expect(text).toContain(NAMED_TEXT.join('\n\n'));
      expect(frontmatter).toMatchObject({ transcript_status: 'available', owner_role: 'host' });
      await work.sync();
    }
  });

  test('an episode saved without names gets them from sync --full, not from an ordinary sync', async () => {
    const work = await episode(NAMED.replace(/<\/?v[^>]*>/g, ''), 'text/vtt');
    const before = (await work.page()).compiled_truth;
    expect(before).not.toContain('Charlie Example:');
    work.serve({ body: NAMED, type: 'text/vtt' });
    await work.sync();
    expect((await work.page()).compiled_truth).toBe(before);
    await work.sync({ full: true });
    expect((await work.page()).compiled_truth).toContain(NAMED_TEXT.join('\n\n'));
  });

  test('SubRip under its standard type is stored', async () => {
    expect((await (await episode('1\n00:00:00,000 --> 00:00:01,000\nWelcome back.\n', 'application/x-subrip')).page()).compiled_truth).toContain('Welcome back.');
  });

  test('when the preferred transcript cannot be read, the other one is', async () => {
    const feedItem = (n: string) => `<podcast:transcript url="${SITE}/transcript" type="text/plain"/><podcast:transcript url="${SITE}/${n}" type="application/json"/>`;
    const work = await publish('podcastFeed', feedItem('missing.json'), { body: 'Guest: I sold my shares.', type: 'text/plain' });
    expect((await work.page()).compiled_truth).toContain('Guest: I sold my shares.');
    const twoVtt = `<podcast:transcript url="${SITE}/missing.vtt" type="text/vtt"/><podcast:transcript url="${SITE}/transcript" type="text/vtt"/>`;
    expect((await (await publish('podcastFeed', twoVtt, { body: NAMED, type: 'text/vtt' })).page()).compiled_truth).toContain(NAMED_TEXT.join('\n\n'));
    const subrip = `<podcast:transcript url="${SITE}/missing.srt" type="application/x-subrip"/><podcast:transcript url="${SITE}/transcript" type="text/plain"/>`;
    expect((await (await publish('podcastFeed', subrip, { body: 'Guest: I sold my shares.', type: 'text/plain' })).page()).compiled_truth).toContain('Guest: I sold my shares.');
  });

  test('a caption file the owner attaches keeps its speakers', async () => {
    const work = await publish('podcastFeed', '<description>A talk.</description>');
    await worksAttachTranscript(engine, work.id, work.slug, NAMED);
    expect((await work.page()).compiled_truth).toContain('Charlie Example: No, I left in March.\nThey were kind about it.');
  });

  test('a post keeps every word around a "<"', async () => {
    const work = await publish('blogFeed', `<content:encoded>${xml('<p>Latency is &lt; 10 ms.</p><p>Then it doubled.</p><p>client -&gt; queue</p>')}</content:encoded>`);
    expect((await work.page()).compiled_truth).toContain('Latency is < 10 ms.\nThen it doubled.\nclient -> queue');
  });
});
