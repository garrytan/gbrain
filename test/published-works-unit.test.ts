/**
 * Published-works connector unit suite (GST-5495):
 * Covers URL/feed resolution, secret-locator rejection & canary isolation, XML entity + body sanitization,
 * owner-transcript fence precedence, archive parsing (urls/jsonl/yt-dlp/csv/Takeout), lifecycle arg parsing,
 * native-Rust pre-work refusal, and engine-free CLI --help with closed stdin.
 * 100% synthetic R34/R133-clean fixtures; zero live network calls.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GuardedHttpResponse } from '../src/core/ssrf-validate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  assertSafePublicUrl,
  computeWorkKey,
  extractYouTubeVideoId,
  normalizePublicDisplayUrl,
  resolveBlogFeed,
  resolvePodcastFeed,
  resolveYouTubeChannel,
  resolveYouTubePlaylist,
} from '../src/core/published-works/url-resolve.ts';
import {
  decodeSafeXmlEntities,
  parseCaptionsToText,
  parseFeedXml,
  sanitizeExternalText,
} from '../src/core/published-works/feed-parse.ts';
import {
  buildOwnerTranscriptBlock,
  carryOwnerTranscriptFence,
  extractOwnerTranscriptFence,
} from '../src/core/published-works/transcript-fence.ts';
import { parseArchiveText } from '../src/core/published-works/import-archive.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { redactSourceConfig } from '../src/core/source-config-redact.ts';
import { runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import type { FeedConfig, HttpFetchFn } from '../src/core/published-works/types.ts';
import { runCli } from './helpers/cli-spawn.ts';

function mockResp(body: string, opts: { status?: number; contentType?: string; url?: string } = {}): GuardedHttpResponse {
  const status = opts.status ?? 200;
  return {
    status,
    statusText: status === 200 ? 'OK' : 'ERR',
    ok: status >= 200 && status < 300,
    headers: new Headers(opts.contentType ? { 'content-type': opts.contentType } : {}),
    url: opts.url ?? 'https://example.com',
    body: Buffer.from(body, 'utf8'),
  };
}

describe('published-works URL resolution & secret-locator rejection', () => {
  test('resolves YouTube channels (@handle, /channel/UC..., raw UC...) and playlists to canonical public feeds', async () => {
    const channelId = 'UC1234567890abcdef123456';
    const http: HttpFetchFn = async (req) => {
      if (req.url === 'https://www.youtube.com/@acme-channel') {
        return mockResp(`<html><head><meta itemprop="channelId" content="${channelId}"></head></html>`, { contentType: 'text/html' });
      }
      throw new Error(`unexpected fetch: ${req.url}`);
    };

    const byHandle = await resolveYouTubeChannel('@acme-channel', http);
    expect(byHandle.channel_id).toBe(channelId);
    expect(byHandle.fetch_url).toBe(`https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`);
    expect(byHandle.display_url).toBe(`https://www.youtube.com/channel/${channelId}`);

    const byRaw = await resolveYouTubeChannel(channelId);
    expect(byRaw.feed_id).toBe(byHandle.feed_id);

    const pl = resolveYouTubePlaylist('https://www.youtube.com/playlist?list=PLabcdef1234567890');
    expect(pl.playlist_id).toBe('PLabcdef1234567890');
    expect(pl.fetch_url).toBe('https://www.youtube.com/feeds/videos.xml?playlist_id=PLabcdef1234567890');
  });

  test('resolves Apple Podcasts via keyless iTunes lookup and rejects closed podcast directories', async () => {
    const http: HttpFetchFn = async (req) => {
      if (req.url === 'https://itunes.apple.com/lookup?id=123456789') {
        return mockResp(JSON.stringify({ results: [{ feedUrl: 'https://feeds.acme-example.com/show.xml' }] }), { contentType: 'application/json' });
      }
      throw new Error(`unexpected fetch: ${req.url}`);
    };

    const apple = await resolvePodcastFeed('https://podcasts.apple.com/us/podcast/acme-show/id123456789', http);
    expect(apple.fetch_url).toBe('https://feeds.acme-example.com/show.xml');
    expect(apple.display_url).toBe('https://podcasts.apple.com/us/podcast/acme-show/id123456789');

    await expect(resolvePodcastFeed('https://open.spotify.com/show/exampleShow123', http)).rejects.toMatchObject({
      code: 'works_podcast_directory_unsupported',
    });
  });

  test('discovers blog RSS via <link rel="alternate"> and fails loudly with works_feed_not_found when absent', async () => {
    const http: HttpFetchFn = async (req) => {
      if (req.url === 'https://acme-example.com/blog') {
        return mockResp(
          '<html><head><link rel="alternate" type="application/rss+xml" href="/blog/rss.xml"></head><body>Hi</body></html>',
          { contentType: 'text/html', url: req.url },
        );
      }
      if (req.url === 'https://acme-example.com/no-feed') {
        return mockResp('<html><head><title>Plain</title></head><body>No feed here</body></html>', { contentType: 'text/html', url: req.url });
      }
      throw new Error(`unexpected fetch: ${req.url}`);
    };

    const found = await resolveBlogFeed('https://acme-example.com/blog', http);
    expect(found.fetch_url).toBe('https://acme-example.com/blog/rss.xml');

    await expect(resolveBlogFeed('https://acme-example.com/no-feed', http)).rejects.toMatchObject({
      code: 'works_feed_not_found',
    });
  });

  test('Gate 4: rejects secret-bearing URLs (userinfo, auth query, private path tokens) with 0 canary leakage', () => {
    const canaryUserinfo = ['CANARY', 'USERINFO', '991'].join('_');
    const userinfoTestUrl = ['https://', 'alice', ':', canaryUserinfo, '@acme-example.com/feed.xml'].join('');
    const canaries = [
      { url: userinfoTestUrl, canary: canaryUserinfo },
      { url: 'https://acme-example.com/feed.xml?token=CANARY_QUERY_TOK_772', canary: 'CANARY_QUERY_TOK_772' },
      { url: 'https://www.patreon.com/rss/acme-show?auth=CANARY_PATREON_331', canary: 'CANARY_PATREON_331' },
      { url: 'https://api.substack.com/feed/podcast/42/private/CANARY_SUBSTACK_AABBCCDD11223344.rss', canary: 'CANARY_SUBSTACK_AABBCCDD11223344' },
      { url: 'https://feeds.transistor.fm/private/CANARY_TRANSISTOR_8899', canary: 'CANARY_TRANSISTOR_8899' },
      { url: 'https://acme-example.com/rss/aB3dE6fG9hI2jK5lM8nO1pQ4rS7tU0vW', canary: 'aB3dE6fG9hI2jK5lM8nO1pQ4rS7tU0vW' },
    ];
    for (const { url, canary } of canaries) {
      let caught: unknown = null;
      try {
        assertSafePublicUrl(url, 'feed_canary_test');
      } catch (err) {
        caught = err;
      }
      expect(caught).toMatchObject({ code: 'works_private_feed_rejected' });
      expect(JSON.stringify(caught)).not.toContain(canary);
      expect(String((caught as Error).message)).not.toContain(canary);
    }

    // Export redaction strips fetch_url at top level and inside pw_feeds.
    const redacted = redactSourceConfig({
      kind: 'published-works',
      fetch_url: 'https://acme-example.com/CANARY_TOP_FETCH',
      pw_feeds: [{ feed_id: 'f1', fetch_url: 'https://acme-example.com/CANARY_FEED_FETCH', display_url: 'https://acme-example.com/public' }],
    });
    expect(JSON.stringify(redacted)).not.toContain('CANARY_TOP_FETCH');
    expect(JSON.stringify(redacted)).not.toContain('CANARY_FEED_FETCH');
    expect(JSON.stringify(redacted)).toContain('https://acme-example.com/public');
  });

  test('canonical work_key converges across watch, youtu.be, shorts, and query tracking params', () => {
    const a = normalizePublicDisplayUrl('https://youtu.be/example1234?utm_source=x&t=12');
    const b = normalizePublicDisplayUrl('https://www.youtube.com/watch?v=example1234&feature=share');
    const c = normalizePublicDisplayUrl('https://www.youtube.com/shorts/example1234');
    expect(extractYouTubeVideoId(a)).toBe('example1234');
    expect(extractYouTubeVideoId(b)).toBe('example1234');
    expect(extractYouTubeVideoId(c)).toBe('example1234');
    expect(computeWorkKey({ youtubeVideoId: 'example1234', displayUrl: a })).toBe('yt:example1234');
    expect(computeWorkKey({ youtubeVideoId: 'example1234', displayUrl: b })).toBe('yt:example1234');
    expect(computeWorkKey({ youtubeVideoId: 'example1234', displayUrl: c })).toBe('yt:example1234');
  });
});

describe('published-works XML parsing, sanitization & captions (Gate 8 unit)', () => {
  const sampleFeed: FeedConfig = {
    feed_id: 'feed_test',
    kind: 'blog',
    fetch_url: 'https://acme-example.com/rss.xml',
    display_url: 'https://acme-example.com/rss.xml',
    ownership: 'solo',
    role: 'author',
    subtype: 'article',
    added_at: '2026-01-01T00:00:00.000Z',
  };

  test('decodes predefined XML + decimal/hex char refs, strips HTML, neutralizes [[...]] and [Name](path)', () => {
    const raw = '&lt;p&gt;Talk with &#65;&#x42; about [[default:people/bob-author-example]] and [Bob Author](people/bob-author-example) &amp; more&lt;/p&gt;';
    expect(decodeSafeXmlEntities('&#65;&#x42;&amp;')).toBe('AB&');
    const clean = sanitizeExternalText(raw);
    expect(clean).toContain('Talk with AB');
    expect(clean).toContain('& more');
    expect(clean).not.toContain('<p>');
    expect(clean).not.toContain('[[default:people/bob-author-example]]');
    expect(clean).not.toContain('[Bob Author](people/bob-author-example)');
  });

  test('fails loudly with works_feed_not_xml on HTTP 200 HTML payload', () => {
    expect(() => parseFeedXml('<!DOCTYPE html><html><body>Just a moment...</body></html>', 'text/html', sampleFeed)).toThrow(
      expect.objectContaining({ code: 'works_feed_not_xml' }),
    );
  });

  test('parses VTT/SRT and timedtext XML captions cleanly', () => {
    const vtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello &amp; welcome to resilient cities.\n\n00:00:03.500 --> 00:00:06.000\nSecond line.';
    expect(parseCaptionsToText(vtt, 'text/vtt')).toBe('Hello & welcome to resilient cities. Second line.');

    const xml = '<?xml version="1.0"?><transcript><text start="0" dur="2">First &amp;amp; clean</text><text start="2" dur="2">Second</text></transcript>';
    expect(parseCaptionsToText(xml, 'text/xml')).toContain('Second');
  });

  test('owner-attached transcript fence takes strict precedence over provider captions', () => {
    const { block } = buildOwnerTranscriptBlock('WEBVTT\n\n00:00:00.000 --> 00:00:02.000\nOwner verified transcript line.');
    expect(extractOwnerTranscriptFence(block)).toBe(block);
    const existing = {
      id: 1,
      slug: 'media/video/2026-03-14-demo-12345678',
      source_id: 'my-works',
      type: 'media',
      title: 'Old Title',
      compiled_truth: `# Old Title\n\n## Transcript (Owner Attached)\n\n${block}`,
      timeline: '',
      frontmatter: { type: 'media', transcript_status: 'owner_attached' },
      created_at: new Date(),
      updated_at: new Date(),
    };
    const freshRender = `---\ntype: media\ntitle: "Retitled Video"\ntranscript_status: available\n---\n\n# Retitled Video\n\n## Description\n\nUpdated desc.\n\n## Transcript\n\nProvider noisy auto-caption.\n`;
    const carried = carryOwnerTranscriptFence(existing, freshRender, 'media/video/2026-03-14-demo-12345678.md');
    expect(carried).toContain('Owner verified transcript line.');
    expect(carried).toContain('transcript_status: owner_attached');
    expect(carried).not.toContain('Provider noisy auto-caption.');
  });
});

describe('published-works archive parser & lifecycle args', () => {
  test('parses urls, jsonl (including yt-dlp), and csv (including YouTube Takeout Video ID)', () => {
    const urls = parseArchiveText('# comment\n\nhttps://www.youtube.com/watch?v=example1234\nhttps://acme-example.com/post\n', 'urls');
    expect(urls.map((r) => r.url)).toEqual(['https://www.youtube.com/watch?v=example1234', 'https://acme-example.com/post']);

    const jsonl = parseArchiveText(
      [
        JSON.stringify({ url: 'https://acme-example.com/a', role: 'author', subtype: 'essay', guests: ['Bob Author'], topics: ['Book Example'] }),
        JSON.stringify({ id: 'example5678', webpage_url: 'https://www.youtube.com/watch?v=example5678', title: 'YT DLP Item', upload_date: '20260314' }),
      ].join('\n'),
      'jsonl',
    );
    expect(jsonl).toHaveLength(2);
    expect(jsonl[0]!.guests).toEqual(['Bob Author']);
    expect(jsonl[1]!.published_at).toBe('2026-03-14');

    const csv = parseArchiveText(
      [
        'Video ID,title,published_at,guests,topics,role,subtype',
        'example9012,"Building, Cities",2026-03-15,"Bob Author;Dana Example","Book Example",host,video',
      ].join('\n'),
      'csv',
    );
    expect(csv).toHaveLength(1);
    expect(csv[0]!.url).toBe('https://www.youtube.com/watch?v=example9012');
    expect(csv[0]!.title).toBe('Building, Cities');
    expect(csv[0]!.guests).toEqual(['Bob Author', 'Dana Example']);
  });

  test('sources-lifecycle-args rejects ambiguous multi-feed flags and accepts valid published-works flags', () => {
    const ok = parseSourceLifecycleArgs([
      'add', 'my-works', '--kind', 'published-works',
      '--owner-slug', 'people/alice-example',
      '--youtube-channel', '@acme-channel',
      '--ownership', 'solo', '--role', 'host', '--subtype', 'video',
    ]);
    expect(ok.operation).toBe('source_add');

    expect(() => parseSourceLifecycleArgs([
      'add', 'my-works', '--kind', 'published-works',
      '--youtube-channel', '@acme-channel',
      '--podcast-feed', 'https://acme-example.com/pod.xml',
      '--ownership', 'shared',
    ])).toThrow(expect.objectContaining({ code: 'works_ambiguous_feed_flags' }));
  });
});

describe('published-works Gate 7: Rust pre-work refusal & engine-free CLI help', () => {
  test('native-only Rust engine refuses pre-work with engine_capability_missing and 0 HTTP calls', async () => {
    let httpCalls = 0;
    const mockRustEngine = { kind: 'rust', capabilities: new Set() } as unknown as BrainEngine;
    const cfg = parsePublishedWorksSourceConfig({
      kind: 'published-works',
      pw_record: 'database',
      pw_feeds: [{
        feed_id: 'f1',
        kind: 'blog',
        fetch_url: 'https://acme-example.com/rss.xml',
        display_url: 'https://acme-example.com/rss.xml',
        ownership: 'solo',
        role: 'author',
        subtype: 'article',
        added_at: '2026-01-01T00:00:00.000Z',
      }],
    });
    await expect(
      runPublishedWorksSync(mockRustEngine, 'my-works', cfg, {}, {
        http: async () => { httpCalls++; throw new Error('must not be called'); },
      }),
    ).rejects.toMatchObject({ code: 'engine_capability_missing' });
    expect(httpCalls).toBe(0);
  });

  test('works --help, works import --help, works feeds --help, and published-works --help succeed with empty GBRAIN_HOME and closed stdin', async () => {
    const emptyHome = mkdtempSync(join(tmpdir(), 'gbrain-works-help-'));
    try {
      for (const argv of [
        ['works', '--help'],
        ['works', 'import', '--help'],
        ['works', 'feeds', '--help'],
        ['published-works', '--help'],
      ]) {
        const res = await runCli(argv, { home: emptyHome });
        expect(res.exitCode, `${argv.join(' ')} stderr=${res.stderr}`).toBe(0);
        expect(res.stdout).toContain('Usage: gbrain works');
      }
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });
});
