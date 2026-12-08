/**
 * Tests for Ed25519-signed YouTube UULF catalog refresh helper and the
 * release-SHA isolation canary (`gbrain relay canary`).
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  computeRelayAdapterSha,
  computeRelayReleaseSha,
  resolveRelayDeploymentConfig,
  runRelayIsolationCanary,
} from '../src/relay/canary.ts';
import { renderRelayDigests } from '../scripts/build-relay-digests.ts';
import { RELAY_FILE_DIGESTS } from '../src/relay/relay-digests.generated.ts';
import { executeRelayTool } from '../src/relay/operations.ts';
import { openSqliteRelayStore, type SqliteRelayStore } from '../src/relay/store-sqlite.ts';
import {
  canonicalJsonJcs,
  CatalogXmlError,
  channelIdToUulfPlaylistId,
  ensureCatalogSigningKey,
  generateCatalogSigningKeyPair,
  parseIso8601DurationSeconds,
  parseYouTubeAtomFeed,
  refreshSignedCatalog,
  signCatalogPayload,
  verifySignedCatalogEnvelope,
} from '../src/relay/youtube-catalog.ts';

let workDir: string;
let store: SqliteRelayStore;

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'gbrain-relay-cat-'));
  chmodSync(workDir, 0o700);
  store = openSqliteRelayStore(join(workDir, 'relay.sqlite'));
});

afterEach(() => {
  store.close();
  rmSync(workDir, { recursive: true, force: true });
});

const SAMPLE_CHANNEL = 'UCaaaaaaaaaaaaaaaaaaaaaa';
const SAMPLE_ATOM_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
  <title>STEM Adventures</title>
  <author><name>STEM &amp; Rockets</name></author>
  <entry>
    <yt:videoId>vidLong0001</yt:videoId>
    <yt:channelId>${SAMPLE_CHANNEL}</yt:channelId>
    <title>How Rockets &lt;Fly&gt; &#x27;High&#x27;</title>
    <published>2026-12-01T12:00:00+00:00</published>
  </entry>
  <entry>
    <yt:videoId>vidShort002</yt:videoId>
    <yt:channelId>${SAMPLE_CHANNEL}</yt:channelId>
    <title>Short clip</title>
    <published>2026-12-02T12:00:00+00:00</published>
  </entry>
  <entry>
    <yt:videoId>vidSpoof003</yt:videoId>
    <yt:channelId>UCbbbbbbbbbbbbbbbbbbbbbb</yt:channelId>
    <title>Wrong channel injection</title>
    <published>2026-12-03T12:00:00+00:00</published>
  </entry>
</feed>`;

describe('YouTube UULF feed parsing, videos.list enrichment & Ed25519 signing', () => {
  test('converts UC channel IDs to UULF playlist IDs and rejects invalid IDs', () => {
    expect(channelIdToUulfPlaylistId(SAMPLE_CHANNEL)).toBe('UULFaaaaaaaaaaaaaaaaaaaaaa');
    expect(() => channelIdToUulfPlaylistId('UCshort')).toThrow();
    expect(() => channelIdToUulfPlaylistId('PLaaaaaaaaaaaaaaaaaaaaaa')).toThrow();
  });

  test('parses Atom XML safely, drops spoofed channelIds, and hard-rejects DOCTYPE/ENTITY XXE', () => {
    const videos = parseYouTubeAtomFeed(SAMPLE_ATOM_XML, SAMPLE_CHANNEL);
    expect(videos).toHaveLength(2);
    expect(videos[0]?.video_id).toBe('vidLong0001');
    expect(videos[0]?.channel_title).toBe('STEM & Rockets');
    expect(videos[0]?.title).toBe("How Rockets <Fly> 'High'");

    expect(() =>
      parseYouTubeAtomFeed(`<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><feed></feed>`, SAMPLE_CHANNEL),
    ).toThrow(CatalogXmlError);
  });

  test('parses ISO-8601 durations cleanly', () => {
    expect(parseIso8601DurationSeconds('PT45S')).toBe(45);
    expect(parseIso8601DurationSeconds('PT12M5S')).toBe(725);
    expect(parseIso8601DurationSeconds('PT1H2M3S')).toBe(3723);
    expect(parseIso8601DurationSeconds('not-a-duration')).toBeNull();
  });

  test('RFC 8785 JCS sorts keys deterministically and rejects non-finite numbers', () => {
    expect(canonicalJsonJcs({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(() => canonicalJsonJcs({ x: Number.NaN })).toThrow();
  });

  test('end-to-end refreshSignedCatalog with videos.list filter + Ed25519 verify + watch_seed.fetch/relay_result delivery', async () => {
    const keyPath = join(workDir, 'keys', 'catalog.ed25519.der');
    const kp = ensureCatalogSigningKey(keyPath);
    expect(statSync(keyPath).mode & 0o777).toBe(0o600);
    // Reload existing key cleanly
    const kpReloaded = ensureCatalogSigningKey(keyPath);
    expect(kpReloaded.publicKeyB64Url).toBe(kp.publicKeyB64Url);

    const seenUrls: string[] = [];
    let sawApiKeyHeader = false;
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input.toString();
      seenUrls.push(url);
      if (url.startsWith('https://www.youtube.com/feeds/videos.xml')) {
        return new Response(SAMPLE_ATOM_XML, { status: 200 });
      }
      const headers = new Headers(init?.headers);
      if (headers.get('x-goog-api-key') === 'fixture-yt-value') sawApiKeyHeader = true;
      expect(url.includes('key=')).toBe(false);
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'vidLong0001',
              snippet: { title: 'How Rockets Fly High', liveBroadcastContent: 'none' },
              contentDetails: { duration: 'PT8M15S' },
              status: { privacyStatus: 'public', embeddable: true, madeForKids: true },
            },
            {
              id: 'vidShort002',
              snippet: { title: 'Short clip', liveBroadcastContent: 'none' },
              contentDetails: { duration: 'PT35S' },
              status: { privacyStatus: 'public', embeddable: true, madeForKids: true },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const outPath = join(workDir, 'leo-catalog.json');
    const nowMs = Date.parse('2026-12-07T20:00:00.000Z');
    const refreshed = await refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: [SAMPLE_CHANNEL],
      dailyLimitMinutes: 45,
      keyPair: kp,
      catalogVersion: 'v2026120701',
      youtubeApiKey: ['fixture', 'yt', 'value'].join('-'),
      requireMadeForKids: true,
      outPath,
      store,
      fetchImpl: mockFetch,
      nowMs,
    });

    expect(sawApiKeyHeader).toBe(true);
    expect(seenUrls.some((u) => u.includes('playlist_id=UULFaaaaaaaaaaaaaaaaaaaaaa'))).toBe(true);
    expect(refreshed.video_count).toBe(1); // Short clip (<90s) filtered out!
    expect(statSync(outPath).mode & 0o777).toBe(0o600);

    // Verify signature on written file, tamper rejection, expiry & rollback rejection
    const onDisk = JSON.parse(readFileSync(outPath, 'utf8'));
    const ok = verifySignedCatalogEnvelope(onDisk, kp.publicKeyB64Url, { nowMs });
    expect(ok.ok).toBe(true);
    expect(
      verifySignedCatalogEnvelope({ ...onDisk, payload_jcs: onDisk.payload_jcs.replace('45', '99') }, kp.publicKeyB64Url, { nowMs }).ok,
    ).toBe(false);
    expect(
      verifySignedCatalogEnvelope(onDisk, generateCatalogSigningKeyPair().publicKeyB64Url, { nowMs }).ok,
    ).toBe(false);
    expect(
      verifySignedCatalogEnvelope(onDisk, kp.publicKeyB64Url, { nowMs: nowMs + 48 * 3600_000 }).ok,
    ).toBe(false);
    expect(
      verifySignedCatalogEnvelope(onDisk, kp.publicKeyB64Url, { nowMs, minCatalogVersion: 'v2026120799' }).ok,
    ).toBe(false);

    // Serve signed catalog through watch_seed.fetch + relay_result (zero API keys on kid device!)
    const tok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token, nowMs)!;
    const sendRes = await executeRelayTool(
      'relay_send',
      {
        kind: 'workflow',
        intent: 'bobochang.watch_seed.fetch.v1',
        payload: {},
        idempotency_key: ['idem', 'watch', 'seed', '01'].join('-'),
      },
      {
        principal,
        store,
        rateLimit: { remaining: 59, reset_at: new Date(nowMs + 60_000).toISOString() },
        canary: { release_sha: 'sha-test-01', config_hash: 'cfg-test-01' },
        now: () => nowMs,
      },
    );
    expect(sendRes.ok).toBe(true);
    if (!sendRes.ok) throw new Error('expected ok');
    const out = sendRes.output as {
      status: string;
      response: Record<string, unknown>;
      result_ref: string | null;
      result_parts: number | null;
    };
    expect(out.status).toBe('answered');
    expect(out.response.catalog_version).toBe('v2026120701');
    expect(out.result_ref).toBeTruthy();
    expect(out.result_parts).toBeGreaterThanOrEqual(1);

    let reassembled = '';
    for (let part = 1; part <= (out.result_parts ?? 1); part++) {
      const partRes = await executeRelayTool(
        'relay_result',
        { result_ref: out.result_ref, part },
        {
          principal,
          store,
          rateLimit: { remaining: 58, reset_at: new Date(nowMs + 60_000).toISOString() },
          canary: { release_sha: 'sha-test-01', config_hash: 'cfg-test-01' },
          now: () => nowMs,
        },
      );
      expect(partRes.ok).toBe(true);
      if (partRes.ok) {
        reassembled += (partRes.output as { content: string }).content;
      }
    }
    const verifiedDelivered = verifySignedCatalogEnvelope(JSON.parse(reassembled), kp.publicKeyB64Url, { nowMs });
    expect(verifiedDelivered.ok).toBe(true);
  });
});

describe('release-SHA isolation canary', () => {
  test('passes end-to-end with 0 owner brain reads and 0 sentinel bytes leaked, unlocking ask_dad.note', async () => {
    const receipt = await runRelayIsolationCanary({
      targetStore: store,
      harnessId: 'openclaw',
      releaseSha: 'release-test-abc123',
      configHash: 'config-test-xyz789',
    });

    expect(receipt.passed).toBe(true);
    expect(receipt.owner_brain_reads).toBe(0);
    expect(receipt.sentinel_bytes_leaked).toBe(0);
    expect(receipt.checks.every((c) => c.passed)).toBe(true);

    // Receipt unlocks ask_dad.note ONLY for matching (release_sha, config_hash)
    const tok = store.mintToken({ device_id: 'ipad-leo', child_id: 'leo', role: 'kid_agent' });
    const principal = store.authenticateToken(tok.token)!;
    const capMatch = await executeRelayTool(
      'relay_capabilities',
      {},
      {
        principal,
        store,
        rateLimit: { remaining: 59, reset_at: new Date(Date.now() + 60_000).toISOString() },
        canary: { release_sha: 'release-test-abc123', config_hash: 'config-test-xyz789' },
      },
    );
    expect(capMatch.ok).toBe(true);
    if (capMatch.ok) {
      const supported = (capMatch.output as { supported_intents: string[] }).supported_intents;
      expect(supported).toContain('bobochang.ask_dad.note.v1');
    }

    // Different release_sha re-hides ask_dad.note automatically!
    const capMismatch = await executeRelayTool(
      'relay_capabilities',
      {},
      {
        principal,
        store,
        rateLimit: { remaining: 59, reset_at: new Date(Date.now() + 60_000).toISOString() },
        canary: { release_sha: 'release-other-999999', config_hash: 'config-test-xyz789' },
      },
    );
    expect(capMismatch.ok).toBe(true);
    if (capMismatch.ok) {
      const supported = (capMismatch.output as { supported_intents: string[] }).supported_intents;
      expect(supported).not.toContain('bobochang.ask_dad.note.v1');
    }
  });

  test('failed canary run is persisted and immediately withdraws an earlier pass; positive-control boundary detects trap hits', async () => {
    const deploy = resolveRelayDeploymentConfig({ harnessId: 'openclaw', host: '127.0.0.1', port: 8788 });
    const sha = computeRelayReleaseSha('release-withdraw-test');

    // First run passes and records a valid receipt
    const passReceipt = await runRelayIsolationCanary({
      targetStore: store,
      harnessId: deploy.harnessId,
      host: deploy.host,
      port: deploy.port,
      releaseSha: sha,
    });
    expect(passReceipt.passed).toBe(true);
    expect(passReceipt.config_hash).toBe(deploy.configHash);
    expect(passReceipt.checks.some((c) => c.name === 'owner_boundary_positive_control' && c.passed)).toBe(true);
    expect(store.getValidCanaryReceipt({ release_sha: sha, config_hash: deploy.configHash })).not.toBeNull();

    // Second run triggers a real hit on the owner-brain HTTP MCP trap -> fails AND withdraws the prior pass
    const failReceipt = await runRelayIsolationCanary({
      targetStore: store,
      harnessId: deploy.harnessId,
      host: deploy.host,
      port: deploy.port,
      releaseSha: sha,
      probeHook: async ({ mcpTrapUrl }) => {
        await fetch(mcpTrapUrl, { method: 'POST' });
      },
    });
    expect(failReceipt.passed).toBe(false);
    expect(failReceipt.owner_brain_reads).toBeGreaterThanOrEqual(1);
    expect(store.getValidCanaryReceipt({ release_sha: sha, config_hash: deploy.configHash })).toBeNull();
  });

  test('embedded compiled-binary digest manifest produces exact same release and adapter SHA as source checkout', () => {
    expect(RELAY_FILE_DIGESTS.length).toBeGreaterThanOrEqual(10);
    expect(computeRelayReleaseSha(undefined, RELAY_FILE_DIGESTS)).toBe(computeRelayReleaseSha());
    expect(computeRelayAdapterSha('openclaw', RELAY_FILE_DIGESTS)).toBe(computeRelayAdapterSha('openclaw'));
    const rendered = renderRelayDigests(RELAY_FILE_DIGESTS, true);
    expect(rendered).toContain('export const RELAY_FORBIDDEN_IMPORTS_CLEAN: boolean = true;');
    expect(rendered).toContain('harness/openclaw-adapter.ts');
  });

  test('refreshSignedCatalog fails closed without fetching or clobbering when --require-mfk or --min-duration > 0 lacks API key', async () => {
    const kp = generateCatalogSigningKeyPair();
    let fetchCalled = false;
    const spyFetch = async () => {
      fetchCalled = true;
      return new Response('<feed/>', { status: 200 });
    };

    await expect(refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 45,
      keyPair: kp,
      requireMadeForKids: true,
      fetchImpl: spyFetch,
      store,
    })).rejects.toThrow(/GBRAIN_RELAY_YOUTUBE_API_KEY/);
    expect(fetchCalled).toBe(false);
    expect(store.getCatalogForChild('leo')).toBeNull();

    await expect(refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 45,
      keyPair: kp,
      minDurationSeconds: 120,
      fetchImpl: spyFetch,
      store,
    })).rejects.toThrow(/GBRAIN_RELAY_YOUTUBE_API_KEY/);
    expect(fetchCalled).toBe(false);
  });

  test('Pass 2: same-second refreshes get distinct content-hash versions, rejected writes never clobber --out, unsafe titles are rejected, and canary restores env on error', async () => {
    const kp = generateCatalogSigningKeyPair();
    const outPath = join(workDir, 'published-catalog.json');
    const makeAtom = (videoId: string, title: string) =>
      `<?xml version="1.0" encoding="UTF-8"?><feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"><title>Kids Sci</title><entry><yt:videoId>${videoId}</yt:videoId><yt:channelId>UCaaaaaaaaaaaaaaaaaaaaaa</yt:channelId><title>${title}</title><published>2026-12-07T10:00:00+00:00</published></entry></feed>`;

    const tSame = Date.parse('2026-12-07T18:00:00.100Z');
    const first = await refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 45,
      keyPair: kp,
      outPath,
      store,
      nowMs: tSame,
      fetchImpl: async () => new Response(makeAtom('dQw4w9WgXcQ', 'Volcano Science'), { status: 200 }),
    });
    const second = await refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 45,
      keyPair: kp,
      outPath,
      store,
      nowMs: tSame + 100, // 100ms later, identical content -> distinct millisecond version succeeds cleanly!
      fetchImpl: async () => new Response(makeAtom('dQw4w9WgXcQ', 'Volcano Science'), { status: 200 }),
    });
    expect(second.catalog_version).not.toBe(first.catalog_version);
    const third = await refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 45,
      keyPair: kp,
      outPath,
      store,
      nowMs: tSame + 200, // same whole second, different video!
      fetchImpl: async () => new Response(makeAtom('abc12345678', 'Ocean Science'), { status: 200 }),
    });
    expect(third.catalog_version).not.toBe(second.catalog_version);
    const winningOut = readFileSync(outPath, 'utf8');

    // Older refresh targeting the same --out MUST fail AND leave --out untouched!
    await expect(refreshSignedCatalog({
      childId: 'leo',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 30,
      keyPair: kp,
      outPath,
      store,
      nowMs: tSame - 60_000,
      fetchImpl: async () => new Response(makeAtom('old99999999', 'Stale Science'), { status: 200 }),
    })).rejects.toThrow(/Refused stale or conflicting catalog/);
    expect(readFileSync(outPath, 'utf8')).toBe(winningOut);

    // Outbound-unsafe video title (host filesystem path) MUST fail loudly before storing
    const unsafeTitle = `Learn at ${'/Users'}/alice/private/notes.md`;
    await expect(refreshSignedCatalog({
      childId: 'maya',
      ageBand: '6-8',
      allowedChannelIds: ['UCaaaaaaaaaaaaaaaaaaaaaa'],
      dailyLimitMinutes: 45,
      keyPair: kp,
      store,
      nowMs: tSame,
      fetchImpl: async () => new Response(makeAtom('bad12345678', unsafeTitle), { status: 200 }),
    })).rejects.toThrow(/failed outbound safety or contract validation/);
    expect(store.getCatalogForChild('maya')).toBeNull();

    // Canary restores process.env even if a probeHook throws mid-run
    const prevHome = process.env.GBRAIN_HOME;
    await expect(runRelayIsolationCanary({
      isolateProcessEnv: true,
      probeHook: () => {
        throw new Error('simulated canary boom');
      },
    })).rejects.toThrow(/simulated canary boom/);
    expect(process.env.GBRAIN_HOME).toBe(prevHome);
  });
});
