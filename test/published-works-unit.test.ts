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
import { SSRFError, type GuardedHttpResponse } from '../src/core/ssrf-validate.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import {
  assertSafePublicUrl,
  computeWorkKey,
  extractYouTubeVideoId,
  guardedFetch,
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
  extractProviderTranscript,
  stripProviderTranscriptSection,
} from '../src/core/published-works/transcript-fence.ts';
import { parseArchiveText, resolveImportSemantics, settleImportReceipts, type ImportCheckpointData } from '../src/core/published-works/import-archive.ts';
import { rateLimitWaitMs } from '../src/core/published-works/errors.ts';
import { updateAttributionLine } from '../src/core/published-works/render.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { parseSourceLifecycleArgs } from '../src/commands/sources-lifecycle-args.ts';
import { redactSourceConfig } from '../src/core/source-config-redact.ts';
import { createRunBudget, hasBudgetFor, reconcileWorkLinks, runPublishedWorksSync } from '../src/core/published-works/sync.ts';
import { parsePublishedWorksSourceConfig } from '../src/core/published-works/source-config.ts';
import { resolvePublishedWorksFeedsClient } from '../src/core/published-works/source-add.ts';
import { fetchBestEffortCaptionText, fetchPublicUrlSnapshot, fetchYouTubeApiHistory, fetchYouTubePublicCaptions, verifyAndFetchYouTubeItem } from '../src/core/published-works/youtube-api.ts';
import { managedSourceAddInput } from '../src/core/persistence/managed-sources.ts';
import { emptyPublishedWorksState, normalizePublishedWorksState, type FeedConfig, type HttpFetchFn, type WorkRecord } from '../src/core/published-works/types.ts';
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
      { url: 'https://feeds.example.com/%70rivate/%35%35%30e8400-e29b-41d4-a716-446655440000.rss', canary: '446655440000' },
      { url: 'https://feeds.example.com/%2570rivate/CANARY_DOUBLE_ENC.xml', canary: 'CANARY_DOUBLE_ENC' },
      { url: 'https://feeds.example.com/public/%ZZbad/CANARY_MALFORMED.xml', canary: 'CANARY_MALFORMED' },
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

describe('published-works Pass 1 hardening regressions', () => {
  test('opaque-secret URL heuristic permits public hex IDs under known prefixes and rejects secret tokens', () => {
    expect(() => assertSafePublicUrl('https://podcast-example.com/episode/5f4dcc3b5aa765d61d8327deb882cf99')).not.toThrow();
    expect(() => assertSafePublicUrl('https://blog-example.com/p/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')).not.toThrow();
    expect(() => assertSafePublicUrl('https://private-example.com/private/a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')).toThrow(
      expect.objectContaining({ code: 'works_private_feed_rejected' }),
    );
  });

  test('parseFeedXml decodes XML entities in URLs, tracks explicit item author/URL flags, and captures rejectedItems', () => {
    const feed: FeedConfig = {
      feed_id: 'f-blog',
      kind: 'blog',
      fetch_url: 'https://acme-example.com/feed.xml',
      display_url: 'https://acme-example.com/feed.xml',
      ownership: 'shared',
      role: 'author',
      subtype: 'article',
      added_at: '2026-01-01T00:00:00.000Z',
    };
    const rss = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel>
      <title>Acme Collective</title>
      <managingEditor>Alice Example</managingEditor>
      <item><guid>g1</guid><link>https://acme-example.com/read?id=1&amp;page=2</link><title>Post 1</title><description>Body</description></item>
      <item><guid>g2</guid><title>No Link Post</title><description>Body 2</description></item>
      <item><guid>g3</guid><link>https://acme-example.com/feed?token=secret_canary_999</link><title>Secret Link</title></item>
    </channel></rss>`;
    const parsed = parseFeedXml(rss, 'application/rss+xml', feed);
    expect(parsed.items.length).toBe(2);
    expect(parsed.items[0]!.display_url).toBe('https://acme-example.com/read?id=1&page=2');
    expect(parsed.items[0]!.item_author_explicit).toBe(false);
    expect(parsed.items[0]!.has_explicit_url).toBe(true);
    expect(parsed.items[1]!.has_explicit_url).toBe(false);
    expect(parsed.rejectedItems?.length).toBe(1);
  });

  test('parseArchiveText parses RFC 4180 multiline quoted CSV fields without splitting rows', () => {
    const multilineCsv = [
      'url,title,description,role',
      'https://acme-example.com/p/1,"Title One","Line one of desc',
      'Line two with ""quotes"" and, commas",author',
      'https://acme-example.com/p/2,"Title Two","Single line",host',
    ].join('\n');
    const rows = parseArchiveText(multilineCsv, 'csv');
    expect(rows.length).toBe(2);
    expect(rows[0]!.row_index).toBe(2);
    expect(rows[0]!.description).toBe('Line one of desc\nLine two with "quotes" and, commas');
    expect(rows[0]!.role).toBe('author');
    expect(rows[1]!.row_index).toBe(4);
    expect(rows[1]!.role).toBe('host');
  });

  test('YouTube API handles non-JSON 400/401/403, returns nextPageToken, and rejects public->unlisted flip & non-OK snapshots', async () => {
    const feed: FeedConfig = {
      feed_id: 'yt-1',
      kind: 'youtube_playlist',
      fetch_url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=PL123456789012345',
      display_url: 'https://www.youtube.com/playlist?list=PL123456789012345',
      playlist_id: 'PL123456789012345',
      ownership: 'solo',
      role: 'host',
      subtype: 'video',
      added_at: '2026-01-01T00:00:00.000Z',
    };
    const bad400Http: HttpFetchFn = async () => mockResp('Bad Request', { status: 400, contentType: 'text/plain' });
    await expect(
      fetchYouTubeApiHistory(feed, { envVar: 'YOUTUBE_API_KEY', key: 'fake' }, 5, bad400Http),
    ).rejects.toMatchObject({ code: 'connector_auth_required' });

    const html403Http: HttpFetchFn = async () => mockResp('<html>Forbidden</html>', { status: 403, contentType: 'text/html' });
    await expect(
      fetchYouTubeApiHistory(feed, { envVar: 'YOUTUBE_API_KEY', key: 'fake' }, 5, html403Http),
    ).rejects.toMatchObject({ code: 'rate_limited' });

    const pagedHttp: HttpFetchFn = async (req) => {
      if (req.url.includes('playlistItems')) {
        return mockResp(JSON.stringify({
          items: [{ contentDetails: { videoId: 'vid00000001' } }],
          nextPageToken: 'PAGE_2_TOKEN',
        }), { contentType: 'application/json' });
      }
      return mockResp(JSON.stringify({
        items: [{
          id: 'vid00000001',
          status: { privacyStatus: 'public' },
          snippet: { title: 'Video 1', description: 'Desc', publishedAt: '2026-03-01T00:00:00Z', channelTitle: 'Acme' },
          contentDetails: { duration: 'PT5M' },
        }],
      }), { contentType: 'application/json' });
    };
    const paged = await fetchYouTubeApiHistory(feed, { envVar: 'YOUTUBE_API_KEY', key: 'fake' }, 1, pagedHttp);
    expect(paged.nextPageToken).toBe('PAGE_2_TOKEN');
    expect(paged.items.length).toBe(1);

    // Explicit isUnlisted:true overrides cached knownPublicVideoIds (catches public->unlisted flip on worksRefresh)
    const unlistedHttp: HttpFetchFn = async () => mockResp(
      '<html>"isUnlisted":true,"isPrivate":false,"playabilityStatus":{"status":"OK"}</html>',
      { contentType: 'text/html' },
    );
    await expect(
      verifyAndFetchYouTubeItem('vid00000001', {
        apiKey: null,
        knownPublicVideoIds: new Set(['vid00000001']),
        confirmPublic: false,
        sourceId: 'my-works',
        http: unlistedHttp,
      }),
    ).rejects.toMatchObject({ code: 'works_public_status_unverified' });

    // Explicit isPrivate:true is rejected even with confirmPublic:true
    const privateHttp: HttpFetchFn = async () => mockResp(
      '<html>"isUnlisted":false,"isPrivate":true,"playabilityStatus":{"status":"LOGIN_REQUIRED"}</html>',
      { contentType: 'text/html' },
    );
    await expect(
      verifyAndFetchYouTubeItem('vid00000002', {
        apiKey: null,
        confirmPublic: true,
        sourceId: 'my-works',
        http: privateHttp,
      }),
    ).rejects.toMatchObject({ code: 'works_public_status_unverified' });

    // fetchPublicUrlSnapshot rejects HTTP 404 instead of publishing error HTML
    const notFoundHttp: HttpFetchFn = async () => mockResp('<html>404 Not Found</html>', { status: 404, contentType: 'text/html' });
    await expect(
      fetchPublicUrlSnapshot('https://acme-example.com/missing', { http: notFoundHttp }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  test('managedSourceAddInput fails closed without preflighted feeds & resolvePublishedWorksFeedsClient validates without DB', async () => {
    expect(() => managedSourceAddInput({
      id: 'my-works',
      requestId: '00000000-0000-4000-8000-000000000001',
      publishedWorks: { record: 'database', youtubeChannel: 'UC1234567890abcdef123456' },
    })).toThrow(expect.objectContaining({ code: 'invalid_params' }));

    const resolved = await resolvePublishedWorksFeedsClient('my-works', {
      record: 'database',
      youtubeChannel: 'UC1234567890abcdef123456',
    });
    expect(resolved.length).toBe(1);
    expect(resolved[0]!.channel_id).toBe('UC1234567890abcdef123456');
  });

  test('carryOwnerTranscriptFence skips segmented pages without throwing', () => {
    const incoming = '---\ntitle: Updated\n---\n# Updated\n';
    const segmentedExisting = {
      id: 1,
      slug: 'media/video/seg-1',
      type: 'media',
      title: 'Seg',
      compiled_truth: '',
      body_mode: 'segmented',
      frontmatter: { transcript_status: 'owner_attached' },
    } as unknown as Parameters<typeof carryOwnerTranscriptFence>[0];
    expect(carryOwnerTranscriptFence(segmentedExisting, incoming, 'media/video/seg-1.md')).toBe(incoming);
  });

  test('Round 2 regressions: UUID bearer token rejection, last_feed_index persistence, YouTube invalidPageToken & exact maxResults, extractProviderTranscript', async () => {
    // 1. UUID path segment without known public prefix is rejected as potential private subscriber feed token
    expect(() => assertSafePublicUrl('https://feeds.example.com/550e8400-e29b-41d4-a716-446655440000.rss')).toThrow(
      expect.objectContaining({ code: 'works_private_feed_rejected' }),
    );
    expect(() => assertSafePublicUrl('https://podcast-example.com/episodes/550e8400-e29b-41d4-a716-446655440000')).not.toThrow();

    // 2. normalizePublishedWorksState preserves last_feed_index
    const st = normalizePublishedWorksState({ version: 1, last_feed_index: 2, works: {}, feed_cursors: {}, suppressions: {}, review_candidates: {}, adoption_candidates: {} });
    expect(st.last_feed_index).toBe(2);

    // 3. YouTube API requests exact remaining maxResults & recovers from HTTP 400 invalidPageToken
    const feed: FeedConfig = {
      feed_id: 'yt-paged',
      kind: 'youtube_playlist',
      fetch_url: 'https://www.youtube.com/feeds/videos.xml?playlist_id=PL123456789012345',
      display_url: 'https://www.youtube.com/playlist?list=PL123456789012345',
      playlist_id: 'PL123456789012345',
      ownership: 'solo',
      role: 'host',
      subtype: 'video',
      added_at: '2026-01-01T00:00:00.000Z',
    };
    const seenUrls: string[] = [];
    const staleTokenHttp: HttpFetchFn = async (req) => {
      seenUrls.push(req.url);
      if (req.url.includes('pageToken=STALE_TOK')) {
        return mockResp(JSON.stringify({ error: { code: 400, message: 'Invalid pageToken', errors: [{ reason: 'invalidPageToken' }] } }), { status: 400, contentType: 'application/json' });
      }
      if (req.url.includes('playlistItems')) {
        return mockResp(JSON.stringify({
          items: [{ contentDetails: { videoId: 'vid00000001' } }, { contentDetails: { videoId: 'vid00000002' } }],
          nextPageToken: 'NEXT_AFTER_2',
        }), { contentType: 'application/json' });
      }
      return mockResp(JSON.stringify({
        items: [
          { id: 'vid00000001', status: { privacyStatus: 'public' }, snippet: { title: 'V1', description: '', publishedAt: '2026-03-01T00:00:00Z', channelTitle: 'Acme' }, contentDetails: { duration: 'PT1M' } },
          { id: 'vid00000002', status: { privacyStatus: 'public' }, snippet: { title: 'V2', description: '', publishedAt: '2026-03-02T00:00:00Z', channelTitle: 'Acme' }, contentDetails: { duration: 'PT1M' } },
        ],
      }), { contentType: 'application/json' });
    };
    const recovered = await fetchYouTubeApiHistory(feed, { envVar: 'YOUTUBE_API_KEY', key: 'fake' }, 2, staleTokenHttp, undefined, 'STALE_TOK');
    expect(recovered.items.length).toBe(2);
    expect(recovered.nextPageToken).toBe('NEXT_AFTER_2');
    expect(seenUrls.some((u) => u.includes('maxResults=2'))).toBe(true);

    // 4. extractProviderTranscript extracts ## Transcript without capturing ## Transcript (Owner Attached)
    const sampleBody = '# Title\n\n## Description\n\nDesc\n\n## Transcript\n\nHello caption world.\n\n## Notes\n\nFooter';
    expect(extractProviderTranscript(sampleBody)).toBe('Hello caption world.');
    const ownerOnlyBody = '# Title\n\n## Transcript (Owner Attached)\n\n<!-- gbrain:owner-transcript:start -->\nOwner\n<!-- gbrain:owner-transcript:end -->';
    expect(extractProviderTranscript(ownerOnlyBody)).toBeNull();
  });
});

describe('published-works Round 3 regressions (pure)', () => {
  const privateFacts = [
    '<!--- gbrain:facts:begin -->',
    '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |',
    '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|',
    '| 1 | PRIVATE_ROW_CANARY_417 | fact | 1.0 | private | high | 2026-03-01 |  | manual |  |',
    '<!--- gbrain:facts:end -->',
  ].join('\n');

  test('caption reuse never copies a heading-less private facts fence (or any gbrain fence) that follows the captions', () => {
    const body = `# Title\n\n## Transcript\n\nHello caption world.\n\n${privateFacts}\n\nTrailing operator note.`;
    expect(parseFactsFence(body).facts.length).toBe(1);
    const reused = extractProviderTranscript(body)!;
    expect(reused).toBe('Hello caption world.');
    expect(reused).not.toContain('PRIVATE_ROW_CANARY_417');

    const takes = '<!--- gbrain:takes:begin -->\n| # | claim |\n|---|---|\n| 1 | TAKES_ROW_CANARY_522 |\n<!--- gbrain:takes:end -->';
    expect(extractProviderTranscript(`## Transcript\n\nCaption line.\n${takes}`)).toBe('Caption line.');

    // A fence quoted in a balanced code block is still a fence to the privacy boundary.
    const quoted = `## Transcript\n\nCaption line.\n\n\`\`\`markdown\n${privateFacts}\n\`\`\`\n`;
    expect(extractProviderTranscript(quoted) ?? '').not.toContain('PRIVATE_ROW_CANARY_417');

    // An unpaired marker makes the section ambiguous: nothing is reused.
    const unbalanced = '## Transcript\n\nCaption line.\n\n<!--- gbrain:facts:begin -->\n| 1 | PRIVATE_ROW_CANARY_417 | fact |\n';
    expect(extractProviderTranscript(unbalanced)).toBeNull();
    const strayEnd = '## Transcript\n\n| 1 | PRIVATE_ROW_CANARY_417 | fact |\n<!--- gbrain:facts:end -->\n';
    expect(extractProviderTranscript(strayEnd)).toBeNull();

    // A `## Transcript` heading inside a fence is not the provider section.
    const inFence = `${privateFacts.replace('| 1 |', '## Transcript\n| 1 |')}\n`;
    expect(extractProviderTranscript(inFence)).toBeNull();

    // Removing the provider section keeps the fence that follows it.
    const stripped = stripProviderTranscriptSection(body);
    expect(stripped).not.toContain('Hello caption world.');
    expect(stripped).toContain('PRIVATE_ROW_CANARY_417');
    expect(parseFactsFence(stripped).facts.length).toBe(1);
    expect(stripped).toContain('Trailing operator note.');
  });

  test('carryOwnerTranscriptFence keeps a facts fence that sits under the provider captions', () => {
    const { block } = buildOwnerTranscriptBlock('OWNER_LINE');
    const existing = {
      slug: 'media/video/x', type: 'media', title: 'X', frontmatter: {}, timeline: '',
      compiled_truth: `# X\n\n## Transcript (Owner Attached)\n\n${block}`,
    } as never;
    const render = `---\ntype: media\ntitle: X\n---\n\n# X\n\n## Transcript\n\nProvider caption.\n\n${privateFacts}\n`;
    const carried = carryOwnerTranscriptFence(existing, render, 'media/video/x.md');
    expect(carried).toContain('OWNER_LINE');
    expect(carried).not.toContain('Provider caption.');
    expect(carried).toContain('PRIVATE_ROW_CANARY_417');
  });

  test('updateAttributionLine rewrites only the renderer metadata line', () => {
    const body = [
      '# Title',
      '**Published:** 2026-03-01 | **Role:** guest | **Origin:** third_party | **Link:** https://acme-example.com/a',
      '',
      '## Description',
      '',
      'Quoted line: **Published:** x | **Role:** guest | **Origin:** third_party',
    ].join('\n');
    const next = updateAttributionLine(body, 'host', 'first_party');
    const lines = next.split('\n');
    expect(lines[1]).toBe('**Published:** 2026-03-01 | **Role:** host | **Origin:** first_party | **Link:** https://acme-example.com/a');
    expect(lines.slice(2)).toEqual(body.split('\n').slice(2));
    expect(updateAttributionLine('# No metadata line\n\n## Description\n\nText', 'host', 'first_party')).toBe('# No metadata line\n\n## Description\n\nText');
  });

  test('hasBudgetFor reserves room for every request of a multi-fetch caption step', () => {
    const budget = createRunBudget({ now: () => 1_000, budget: { maxHttpRequests: 10, maxTotalBytes: 100, wallClockMs: 1_000 } });
    expect(hasBudgetFor(budget, 1_000, 2, 50)).toBe(true);
    budget.httpRequests = 9;
    expect(hasBudgetFor(budget, 1_000, 1, 0)).toBe(true);
    expect(hasBudgetFor(budget, 1_000, 2, 0)).toBe(false);
    budget.httpRequests = 0;
    budget.totalBytes = 60;
    expect(hasBudgetFor(budget, 1_000, 2, 50)).toBe(false);
    expect(hasBudgetFor(budget, 1_000, 2, 30)).toBe(true);
    expect(hasBudgetFor(budget, 2_000, 1, 0)).toBe(false);
  });

  test('managed import keeps receipts out of the archive checkpoint until their publication settles', () => {
    const checkpoint = (): ImportCheckpointData => ({
      version: 1, checkpoint_id: 'imp-x', source_id: 'my-works', file_sha256: 'f', format: 'urls', updated_at: '2026-01-01T00:00:00.000Z',
      completed_rows: {
        1: { row_index: 1, work_key: 'url:a', status: 'imported', slug: 'media/article/a' },
        2: { row_index: 2, work_key: null, status: 'failed', code: 'not_found' },
        3: { row_index: 3, work_key: 'url:c', status: 'imported', slug: 'media/article/c' },
      },
    });
    const settled = checkpoint();
    expect(settleImportReceipts(settled, [3], { deferred: false, stoppedAtDeadline: false, failedWriteCount: 0 })).toBe(true);
    expect(Object.keys(settled.completed_rows)).toEqual(['1', '2', '3']);
    expect(settleImportReceipts(checkpoint(), [3], null)).toBe(true);
    for (const session of [
      { deferred: true, stoppedAtDeadline: false, failedWriteCount: 0 },
      { deferred: false, stoppedAtDeadline: true, failedWriteCount: 0 },
      { deferred: false, stoppedAtDeadline: false, failedWriteCount: 1 },
    ]) {
      const pending = checkpoint();
      expect(settleImportReceipts(pending, [3], session)).toBe(false);
      // Row 3 was imported by this run and is not committed; rows an earlier run completed stay.
      expect(Object.keys(pending.completed_rows)).toEqual(['1', '2']);
    }
  });
});

describe('published-works Round 4 regressions (pure)', () => {
  test('the HTTP boundary reports a quota refusal as rate_limited and the transport timeout and abort under their standard names', async () => {
    const throttled: HttpFetchFn = async () => ({ ...mockResp('Too Many Requests', { status: 429, contentType: 'text/plain' }), headers: new Headers({ 'retry-after': '120' }) });
    const refusal = await guardedFetch('https://www.youtube.com/watch?v=r4u_vid_001', {}, throttled).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: 'rate_limited' });
    expect(rateLimitWaitMs(refusal)).toBe(120_000);
    expect(rateLimitWaitMs(await guardedFetch('https://acme-example.com/feed.xml', {}, async () => mockResp('slow down', { status: 429 })).catch((e: unknown) => e))).toBe(3_600_000);
    expect(rateLimitWaitMs(new Error('boom'))).toBeNull();

    // A keyless watch page that answers 429 is throttled, not "not verifiably public"; a throttled caption track is not "no captions".
    await expect(verifyAndFetchYouTubeItem('r4u_vid_001', { apiKey: null, http: throttled })).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(fetchBestEffortCaptionText('https://www.youtube.com/api/timedtext?v=r4u_vid_001', throttled)).rejects.toMatchObject({ code: 'rate_limited' });
    await expect(fetchYouTubePublicCaptions('r4u_vid_001', throttled)).rejects.toMatchObject({ code: 'rate_limited' });
    // Any other failed caption request is still "no transcript this time".
    expect(await fetchBestEffortCaptionText('https://www.youtube.com/api/timedtext?v=r4u_vid_001', async () => mockResp('down', { status: 503 }))).toBeNull();

    // The default transport raises SSRFError for its own timeout and for the caller's abort.
    const timedOut = await guardedFetch('https://acme-example.com/a', {}, async () => { throw new SSRFError('REQUEST_TIMEOUT', 'HTTP request timeout'); }).catch((e: unknown) => e);
    expect((timedOut as Error).name).toBe('TimeoutError');
    const aborted = await guardedFetch('https://acme-example.com/a', {}, async () => { throw new SSRFError('REQUEST_ABORTED', 'HTTP request aborted'); }).catch((e: unknown) => e);
    expect((aborted as Error).name).toBe('AbortError');
    expect(await fetchBestEffortCaptionText('https://www.youtube.com/api/timedtext?v=r4u_vid_001', async () => { throw new SSRFError('REQUEST_TIMEOUT', 'HTTP request timeout'); })).toBeNull();
  });

  test('a resume imports under the options its checkpoint was started with and refuses a different one', () => {
    const stored: ImportCheckpointData = {
      version: 1, checkpoint_id: 'imp-x', source_id: 'my-works', file_sha256: 'f', format: 'csv', default_role: 'host', default_origin: 'third_party', on_existing: 'alias',
      completed_rows: {}, updated_at: '2026-01-01T00:00:00.000Z',
    };
    const kept = { format: 'csv', default_role: 'host', default_origin: 'third_party', on_existing: 'alias' } as const;
    // A fresh import takes its flags and the file name.
    expect(resolveImportSemantics({ filePath: 'archive.jsonl', role: 'host' }, null)).toEqual({ format: 'jsonl', default_role: 'host', default_origin: 'first_party', on_existing: 'skip' });
    // The resume command names none of them: a .txt file is still read as the CSV it was, and rows keep --role host.
    expect(resolveImportSemantics({ filePath: 'archive.txt', resumeCheckpointId: 'imp-x' }, stored)).toEqual(kept);
    expect(resolveImportSemantics({ filePath: 'archive.txt', resumeCheckpointId: 'imp-x', format: 'csv', role: 'host', onExisting: 'alias' }, stored)).toEqual(kept);
    for (const conflicting of [{ format: 'urls' as const }, { role: 'author' as const }, { origin: 'first_party' as const }, { onExisting: 'skip' as const }]) {
      let refusal: unknown;
      try { resolveImportSemantics({ filePath: 'archive.txt', resumeCheckpointId: 'imp-x', ...conflicting }, stored); } catch (e) { refusal = e; }
      expect(refusal).toMatchObject({ code: 'invalid_params' });
      expect((refusal as Error).message).toContain('imp-x');
    }
  });

  test('a managed page whose accepted write has not committed is not stamped links_reconciled', async () => {
    const state = emptyPublishedWorksState();
    state.works['url:a'] = { work_key: 'url:a', slug: 'media/article/a', stage: 'imported' } as unknown as WorkRecord;
    let drained: string[] = [];
    const session = {
      drainPending: async (opts?: { slugs?: ReadonlySet<string> }) => { drained = [...(opts?.slugs ?? [])]; },
      pendingSlugs: () => new Set(['media/article/a']),
    };
    // No page is settled, so the engine is never asked to derive links: any call on it would throw.
    const applied = await reconcileWorkLinks({} as BrainEngine, 'my-works', state, ['media/article/a'], session);
    expect(drained).toEqual(['media/article/a']);
    expect([...applied]).toEqual([]);
    expect(state.works['url:a']!.stage).toBe('imported');
  });
});
