/**
 * Surface 1 — Headless E2E suite for src/core/google against the local loopback
 * Bun.serve Google API Digital Twin (ZERO fetchImpl mocks, ZERO mock.module).
 *
 * Drives real GoogleTokenProvider + FileVaultBackend on disk + real HTTP fetch()
 * via GBRAIN_GOOGLE_API_BASE_URL + real PGLiteEngine + real runGoogleSync and
 * real headless CLI subprocess (bun run src/cli.ts sync).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { FileVaultBackend, type CredentialEntry, type ProviderClientRecord } from '../../src/core/creds/vault.ts';
import { CredentialError } from '../../src/core/creds/errors.ts';
import {
  calendarBaseUrl,
  gmailBaseUrl,
  gmailSendAsUrl,
  googleTokenUrl,
  googleTokeninfoUrl,
  googleUserinfoUrl,
  peopleBaseUrl,
  resolveGoogleTwinOrigin,
} from '../../src/core/google/base-url.ts';
import { GmailClient, GoogleApiDisabledError } from '../../src/core/google/google-clients.ts';
import {
  GoogleTokenProvider,
  exchangeCode,
  fetchSendAsAliases,
  fetchTokenScopes,
  fetchUserinfoEmail,
} from '../../src/core/creds/providers/google.ts';
import { parseGoogleSourceConfig } from '../../src/core/google/source-config.ts';
import { readGoogleState, runGoogleSync } from '../../src/core/google/google-source.ts';

import { runCli } from '../helpers/cli-spawn.ts';
import { withEnv } from '../helpers/with-env.ts';
import { emitDtuArtifact, runDtuScenario, type DtuScenarioOutcome } from './artifacts.ts';
import { createDefaultGoogleTwinState, startGoogleTwin, type GoogleTwinHandle } from './twins/google-twin.ts';

const EXPLICIT_ARTIFACT_DIR = process.env.DTU_ARTIFACT_DIR?.trim() || null;

async function seedDiskVault(vaultPath: string, twin: GoogleTwinHandle, initialAccessToken: string): Promise<FileVaultBackend> {
  const vault = new FileVaultBackend(vaultPath);
  const client: ProviderClientRecord = {
    provider: 'google',
    client_id: twin.state.clientId,
    client_secret: twin.state.clientSecret,
    created_at: new Date().toISOString(),
  };
  await vault.putClient(client);
  const entry: CredentialEntry = {
    id: `google:${twin.state.accountEmail}`,
    provider: 'google',
    kind: 'oauth2',
    client_ref: 'byo',
    secret: {
      access_token: initialAccessToken,
      refresh_token: twin.state.refreshToken,
      expiry: new Date(Date.now() + 3_600_000).toISOString(),
    },
    meta: {
      account: twin.state.accountEmail,
      connected_at: new Date().toISOString(),
      client_id: twin.state.clientId,
      scopes: twin.state.grantedScopes,
    },
  };
  await vault.put(entry);
  return vault;
}

async function seedBackfilledSource(
  engine: PGLiteEngine,
  rootDir: string,
  sourceId: string,
  services: string,
  twinBox?: { current: GoogleTwinHandle | null },
): Promise<{
  twin: GoogleTwinHandle;
  syncDir: string;
  vault: FileVaultBackend;
  cfg: ReturnType<typeof parseGoogleSourceConfig>;
}> {
  const twin = startGoogleTwin(createDefaultGoogleTwinState());
  if (twinBox) twinBox.current = twin;
  try {
    const syncDir = join(rootDir, `sync-${sourceId}`);
    mkdirSync(syncDir, { recursive: true });
    const vault = await seedDiskVault(join(rootDir, `vault-${sourceId}.json`), twin, 'ya29.twin-active-0');

    await engine.executeRaw(
      `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, $3, $4::text::jsonb)
       ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`,
      [
        sourceId,
        `google-twin-${sourceId}`,
        syncDir,
        JSON.stringify({
          kind: 'google',
          g_account: twin.state.accountEmail,
          g_services: services,
          g_history_days: 90,
          g_dir: syncDir,
        }),
      ],
    );

    const cfg = parseGoogleSourceConfig(
      {
        kind: 'google',
        g_account: twin.state.accountEmail,
        g_services: services,
        g_history_days: 90,
        g_dir: syncDir,
      },
      syncDir,
    );

    const res = await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: twin.origin }, () =>
      runGoogleSync(engine, sourceId, cfg, { sourceId, noEmbed: true, noExtract: true }, undefined, vault),
    );
    expect(['first_sync', 'synced']).toContain(res.status);
    expect(twin.violations).toEqual([]);
    twin.resetLogs();
    return { twin, syncDir, vault, cfg };
  } catch (err) {
    twin.stop();
    throw err;
  }
}

describe('Surface 1: Google connector headless E2E against loopback HTTP digital twin', () => {
  let rootDir: string;
  let engine: PGLiteEngine;
  const outcomes: DtuScenarioOutcome[] = [];

  beforeAll(async () => {
    rootDir = mkdtempSync(join(tmpdir(), 'gbrain-dtu-google-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
    const artifactDir = EXPLICIT_ARTIFACT_DIR ?? join(rootDir, 'artifacts');
    emitDtuArtifact(artifactDir, 'surface1-google-twin', outcomes);
    rmSync(rootDir, { recursive: true, force: true });
  });

  test('0. Security guard: GBRAIN_GOOGLE_API_BASE_URL enforces strict IP-literal http loopback origin confinement', async () => {
    await runDtuScenario(outcomes, 'loopback-base-url-confinement', () => {
      const rejectedCases = [
        'https://evil.example',
        'https://127.0.0.1:8080',
        'http://localhost:19876',
        'http://127.0.0.1.evil.example',
        'http://localhost.evil.example',
        ['http://', 'user', ':', 'pass', '@127.0.0.1:8080'].join(''),
        ['http://', 'user', '@127.0.0.1:8080'].join(''),
        ['http://', ':secretpw', '@127.0.0.1:8080'].join(''),
        ['http://', '127.0.0.1', '@evil.example'].join(''),
        'http://0.0.0.0:8080',
        'http://169.254.169.254',
        'http://127.0.0.1:8080/prefix',
        'http://127.0.0.1:8080/./',
        'http://127.0.0.1:8080?',
        'http://127.0.0.1:8080#',
        'http://127.0.0.1:8080?x=1',
        'http://127.0.0.1:8080#frag',
        'not-a-valid-url',
      ];
      for (const bad of rejectedCases) {
        withEnv({ GBRAIN_GOOGLE_API_BASE_URL: bad }, () => {
          expect(() => resolveGoogleTwinOrigin()).toThrow();
          try {
            resolveGoogleTwinOrigin();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            expect(msg).not.toContain('secretpw');
            expect(msg).not.toContain(['user', 'pass'].join(':'));
          }
        });
      }

      withEnv({ GBRAIN_GOOGLE_API_BASE_URL: undefined }, () => {
        expect(resolveGoogleTwinOrigin()).toBeNull();
        expect(gmailBaseUrl()).toBe('https://gmail.googleapis.com/gmail/v1');
        expect(calendarBaseUrl()).toBe('https://www.googleapis.com/calendar/v3');
        expect(peopleBaseUrl()).toBe('https://people.googleapis.com/v1');
        expect(googleTokenUrl()).toBe('https://oauth2.googleapis.com/token');
        expect(googleUserinfoUrl()).toBe('https://openidconnect.googleapis.com/v1/userinfo');
        expect(googleTokeninfoUrl()).toBe('https://oauth2.googleapis.com/tokeninfo');
        expect(gmailSendAsUrl()).toBe('https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs');
      });

      for (const [input, expected] of [
        ['http://127.0.0.1:19876', 'http://127.0.0.1:19876'],
        ['http://127.0.0.1:19876/', 'http://127.0.0.1:19876'],
        ['http://[::1]:19876', 'http://[::1]:19876'],
      ] as const) {
        withEnv({ GBRAIN_GOOGLE_API_BASE_URL: input }, () => {
          expect(resolveGoogleTwinOrigin()).toBe(expected);
        });
      }

      return {
        httpCalls: 0,
        contractViolations: 0,
        keyAssertions: { rejectedCases: rejectedCases.length, loopbackAccepted: true },
      };
    });
  });

  test('0b. Security guard: credential-bearing Google OAuth and API requests reject HTTP redirects without following', async () => {
    let targetHits = 0;
    let redirectCalls = 0;
    const targetServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        targetHits++;
        return new Response(JSON.stringify({ leaked: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const redirector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        redirectCalls++;
        const u = new URL(req.url);
        return new Response(null, {
          status: 307,
          headers: { location: `http://127.0.0.1:${targetServer.port}${u.pathname}` },
        });
      },
    });
    try {
      await runDtuScenario(
        outcomes,
        'google-redirect-rejection',
        async () => {
        const origin = `http://127.0.0.1:${redirector.port}`;
        await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: origin }, async () => {
          await expect(
            exchangeCode({
              clientId: 'twin-client',
              clientSecret: 'twin-test-secret',
              code: 'auth-code-1',
              redirectUri: 'http://127.0.0.1:9999/cb',
              codeVerifier: 'verifier-1',
            }),
          ).rejects.toThrow(/redirect/i);

          await expect(fetchTokenScopes('ya29.twin-token')).rejects.toThrow(/redirect/i);
          await expect(fetchUserinfoEmail('ya29.twin-token')).rejects.toThrow(/redirect/i);
          expect(await fetchSendAsAliases('ya29.twin-token')).toEqual([]);

          const gmail = new GmailClient({
            getAccessToken: async () => 'ya29.twin-token',
            forceRefresh: async () => 'ya29.twin-token',
          });
          await expect(gmail.getProfile()).rejects.toThrow(/redirect/i);
        });
        expect(targetHits).toBe(0);
        return {
          httpCalls: redirectCalls,
          contractViolations: 0,
          keyAssertions: { redirectTargetHits: targetHits, redirectsRejected: true },
        };
        },
        () => ({ httpCalls: redirectCalls, contractViolations: 0 }),
      );
    } finally {
      redirector.stop(true);
      targetServer.stop(true);
    }
  });

  test('1. Full backfill + real HTTP 401 OAuth refresh + multi-page pagination + zero contract violations', async () => {
    const fullTwin = startGoogleTwin(createDefaultGoogleTwinState());
    try {
      await runDtuScenario(
        outcomes,
        'full-backfill-oauth-refresh-pagination',
        async () => {
          const syncDir = join(rootDir, 'sync-full');
          mkdirSync(syncDir, { recursive: true });
          const vaultPath = join(rootDir, 'vault-full.json');
          const vault = await seedDiskVault(vaultPath, fullTwin, 'ya29.twin-initial-expired');

          await engine.executeRaw(
            `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, $3, $4::text::jsonb)
             ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`,
            [
              'gtwin-full',
              'google-twin',
              syncDir,
              JSON.stringify({
                kind: 'google',
                g_account: fullTwin.state.accountEmail,
                g_services: 'gmail,calendar,contacts',
                g_history_days: 90,
                g_dir: syncDir,
              }),
            ],
          );

          const cfg = parseGoogleSourceConfig(
            {
              kind: 'google',
              g_account: fullTwin.state.accountEmail,
              g_services: 'gmail,calendar,contacts',
              g_history_days: 90,
              g_dir: syncDir,
            },
            syncDir,
          );

          const result = await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: fullTwin.origin }, () =>
            runGoogleSync(engine, 'gtwin-full', cfg, { sourceId: 'gtwin-full', noEmbed: true, noExtract: true }, undefined, vault),
          );

          expect(['first_sync', 'synced']).toContain(result.status);
          expect(fullTwin.violations).toEqual([]);

          const tokenPosts = fullTwin.requests.filter((r) => r.path === '/oauth2/token');
          const auth401s = fullTwin.requests.filter((r) => r.status === 401);
          expect(auth401s.length).toBeGreaterThanOrEqual(1);
          expect(tokenPosts.length).toBe(1);
          expect(tokenPosts[0]!.status).toBe(200);

          const persisted = await vault.get(`google:${fullTwin.state.accountEmail}`);
          expect(persisted?.secret.access_token).toBe('ya29.twin-refreshed-1');

          const gmailPages = fullTwin.requests.filter((r) => r.path === '/gmail/v1/users/me/messages' && r.status === 200);
          const calPages = fullTwin.requests.filter(
            (r) => r.path.includes('/calendar/v3/calendars/') && r.path.endsWith('/events') && r.status === 200,
          );
          const peoplePages = fullTwin.requests.filter((r) => r.path === '/v1/people/me/connections' && r.status === 200);
          expect(gmailPages.length).toBeGreaterThanOrEqual(3);
          expect(calPages.length).toBeGreaterThanOrEqual(2);
          expect(peoplePages.length).toBeGreaterThanOrEqual(2);

          const pages = await engine.executeRaw<{ slug: string; title: string }>(
            `SELECT slug, title FROM pages WHERE source_id = 'gtwin-full' AND deleted_at IS NULL ORDER BY slug`,
          );
          const slugs = pages.map((p) => p.slug);
          const emailPages = pages.filter((p) => p.slug.startsWith('emails/'));
          expect(emailPages.length).toBe(5);
          expect(slugs.some((s) => s.includes('acme-weekly-sync'))).toBe(true);
          expect(slugs.some((s) => s.includes('bob-example'))).toBe(true);
          expect(slugs.some((s) => s.includes('carol-example'))).toBe(true);
          expect(slugs.some((s) => s.includes('dana-example'))).toBe(true);

          const st = readGoogleState(syncDir);
          expect(st.gmail_history_id).toBe('1000');
          expect(st.calendar_sync_token).toBe('cal-sync-v1');
          expect(st.contacts_sync_token).toBe('people-sync-v1');

          // Verify real-shape Gmail text/calendar part (bare mimeType + Content-Type header method=REQUEST) over real HTTP
          const tokensForCheck = new GoogleTokenProvider(vault, `google:${fullTwin.state.accountEmail}`);
          const inviteThread = await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: fullTwin.origin }, () =>
            new GmailClient(tokensForCheck, undefined, () => {}, fullTwin.state.clientId).getThread('t-002', fullTwin.state.accountEmail),
          );
          expect(inviteThread?.messages[0]?.calendarMethod).toBe('REQUEST');

          return {
            httpCalls: fullTwin.requests.length,
            contractViolations: fullTwin.violations.length,
            keyAssertions: {
              tokenPosts: tokenPosts.length,
              auth401s: auth401s.length,
              gmailPages: gmailPages.length,
              calPages: calPages.length,
              peoplePages: peoplePages.length,
              totalPages: pages.length,
            },
          };
        },
        () => ({ httpCalls: fullTwin.requests.length, contractViolations: fullTwin.violations.length }),
      );
    } finally {
      fullTwin.stop();
    }
  });

  test('2. 429 Retry-After (delta-seconds & HTTP-date) + 403 rateLimitExceeded recovery over real HTTP', async () => {
    const rlTwin = startGoogleTwin(createDefaultGoogleTwinState());
    try {
      await runDtuScenario(
        outcomes,
        'rate-limit-429-403-retry-after',
        async () => {
          rlTwin.state.rateLimits.push(
            { pathContains: '/threads/t-001', remainingFailures: 3, status: 429, retryAfter: '0' },
            {
              pathContains: '/threads/t-002',
              remainingFailures: 1,
              status: 429,
              retryAfterHttpDateSeconds: 2,
            },
            { pathContains: '/threads/t-004', remainingFailures: 2, status: 403, retryAfter: '0' },
          );

          const syncDir = join(rootDir, 'sync-rl');
          mkdirSync(syncDir, { recursive: true });
          const vault = await seedDiskVault(join(rootDir, 'vault-rl.json'), rlTwin, 'ya29.twin-active-0');
          await engine.executeRaw(
            `INSERT INTO sources (id, name, local_path, config) VALUES ($1, $2, $3, $4::text::jsonb)
             ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path, config = EXCLUDED.config`,
            [
              'gtwin-rl',
              'google-twin-rl',
              syncDir,
              JSON.stringify({ kind: 'google', g_account: rlTwin.state.accountEmail, g_services: 'gmail', g_history_days: 90, g_dir: syncDir }),
            ],
          );
          const cfg = parseGoogleSourceConfig(
            { kind: 'google', g_account: rlTwin.state.accountEmail, g_services: 'gmail', g_history_days: 90, g_dir: syncDir },
            syncDir,
          );

          const res = await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: rlTwin.origin }, () =>
            runGoogleSync(engine, 'gtwin-rl', cfg, { sourceId: 'gtwin-rl', noEmbed: true, noExtract: true }, undefined, vault),
          );
          expect(['first_sync', 'synced']).toContain(res.status);
          expect(rlTwin.violations).toEqual([]);

          const hits429 = rlTwin.requests.filter((r) => r.status === 429);
          const hits403 = rlTwin.requests.filter((r) => r.status === 403);
          expect(hits429.length).toBe(4);
          expect(hits403.length).toBe(2);

          const t2Reqs = rlTwin.requests.filter((r) => r.path.endsWith('/threads/t-002'));
          expect(t2Reqs.length).toBe(2);
          const waitGapMs = t2Reqs[1]!.tsMs - t2Reqs[0]!.tsMs;
          expect(waitGapMs).toBeGreaterThanOrEqual(900);

          expect(rlTwin.requests.filter((r) => r.path === '/oauth2/token').length).toBe(0);

          const rows = await engine.executeRaw<{ slug: string }>(
            `SELECT slug FROM pages WHERE source_id = 'gtwin-rl' AND deleted_at IS NULL AND slug LIKE 'emails/%'`,
          );
          expect(rows.length).toBe(5);

          return {
            httpCalls: rlTwin.requests.length,
            contractViolations: rlTwin.violations.length,
            keyAssertions: {
              hits429: hits429.length,
              hits403: hits403.length,
              httpDateRespected: waitGapMs >= 900,
              threadsLanded: rows.length,
            },
            metrics: {
              httpDateWaitMs: waitGapMs,
            },
          };
        },
        () => ({ httpCalls: rlTwin.requests.length, contractViolations: rlTwin.violations.length }),
      );
    } finally {
      rlTwin.stop();
    }
  });

  test('3. Incremental watermark sync fetches ONLY delta changes and advances historyId + syncTokens', async () => {
    const twinBox: { current: GoogleTwinHandle | null } = { current: null };
    try {
      await runDtuScenario(
        outcomes,
        'incremental-watermarks-delta-only',
        async () => {
          const seeded = await seedBackfilledSource(engine, rootDir, 'gtwin-inc', 'gmail,calendar,contacts', twinBox);
          const { twin: incTwin, syncDir, vault, cfg } = seeded;
          incTwin.state.messages.push({
            id: 'm-006',
            threadId: 't-006',
            internalDateMs: Date.now() - 60_000,
            subject: 'Incremental Delta Update',
            from: 'Bob Example <bob-example@acme-example.test>',
            to: incTwin.state.accountEmail,
            bodyText: 'New thread arriving strictly after watermark 1000.',
          });
          incTwin.state.profileHistoryId = '1010';
          incTwin.state.historyRecords.push({ id: '1010', threadIds: ['t-006'] });
          incTwin.state.calendarDeltaEvents.push({
            id: 'ev-004',
            summary: 'Delta Follow-up Call',
            startIso: new Date(Date.now() + 2 * 86_400_000).toISOString(),
            endIso: new Date(Date.now() + 2 * 86_400_000 + 1_800_000).toISOString(),
            organizerEmail: incTwin.state.accountEmail,
            attendees: [{ email: incTwin.state.accountEmail, responseStatus: 'accepted' }],
            updatedIso: new Date().toISOString(),
          });
          incTwin.state.contactsDelta.push({
            resourceName: 'people/c0004',
            etag: 'etag-c4',
            displayName: 'Evan Example',
            email: 'evan-example@acme-example.test',
            organization: 'Gamma Example Corp',
          });

          const res = await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: incTwin.origin }, () =>
            runGoogleSync(engine, 'gtwin-inc', cfg, { sourceId: 'gtwin-inc', noEmbed: true, noExtract: true }, undefined, vault),
          );
          expect(res.status).toBe('synced');
          expect(incTwin.violations).toEqual([]);

          const historyCalls = incTwin.requests.filter((r) => r.path === '/gmail/v1/users/me/history');
          const fetchedThreads = incTwin.requests
            .filter((r) => r.path.startsWith('/gmail/v1/users/me/threads/'))
            .map((r) => r.path.split('/').pop());
          expect(historyCalls.length).toBe(1);
          expect(fetchedThreads).toEqual(['t-006']);

          expect(incTwin.requests.some((r) => r.path.endsWith('/events') && r.query.includes('syncToken=cal-sync-v1'))).toBe(true);
          expect(incTwin.requests.some((r) => r.path === '/v1/people/me/connections' && r.query.includes('syncToken=people-sync-v1'))).toBe(true);

          const st = readGoogleState(syncDir);
          expect(st.gmail_history_id).toBe('1010');
          expect(st.calendar_sync_token).toBe('cal-sync-v2');
          expect(st.contacts_sync_token).toBe('people-sync-v2');

          return {
            httpCalls: incTwin.requests.length,
            contractViolations: incTwin.violations.length,
            keyAssertions: {
              fetchedThreads: fetchedThreads.join(','),
              newHistoryId: st.gmail_history_id ?? '',
              newCalToken: st.calendar_sync_token ?? '',
              newPeopleToken: st.contacts_sync_token ?? '',
            },
          };
        },
        () => ({ httpCalls: twinBox.current?.requests.length ?? 0, contractViolations: twinBox.current?.violations.length ?? 0 }),
      );
    } finally {
      twinBox.current?.stop();
    }
  });

  test('4. Expired cursor recovery (404 Gmail historyId + 410 Calendar syncToken) falls back cleanly', async () => {
    const twinBox: { current: GoogleTwinHandle | null } = { current: null };
    try {
      await runDtuScenario(
        outcomes,
        'cursor-expiry-404-410-recovery',
        async () => {
          const seeded = await seedBackfilledSource(engine, rootDir, 'gtwin-exp', 'gmail,calendar', twinBox);
          const { twin: expTwin, syncDir, vault, cfg } = seeded;
          expTwin.state.historyExpired = true;
          expTwin.state.calendarSyncTokenExpired = true;
          expTwin.state.profileHistoryId = '2000';
          expTwin.state.calendarSyncToken = 'cal-sync-reanchored';

          const res = await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: expTwin.origin }, () =>
            runGoogleSync(engine, 'gtwin-exp', cfg, { sourceId: 'gtwin-exp', noEmbed: true, noExtract: true }, undefined, vault),
          );
          expect(['synced', 'up_to_date']).toContain(res.status);
          expect(expTwin.violations).toEqual([]);
          expect(expTwin.requests.some((r) => r.path === '/gmail/v1/users/me/history' && r.status === 404)).toBe(true);
          expect(expTwin.requests.some((r) => r.path.endsWith('/events') && r.status === 410)).toBe(true);

          const st = readGoogleState(syncDir);
          expect(st.gmail_history_id).toBe('2000');
          expect(st.calendar_sync_token).toBe('cal-sync-reanchored');

          return {
            httpCalls: expTwin.requests.length,
            contractViolations: expTwin.violations.length,
            keyAssertions: { reanchoredHistoryId: st.gmail_history_id ?? '', reanchoredCalToken: st.calendar_sync_token ?? '' },
          };
        },
        () => ({ httpCalls: twinBox.current?.requests.length ?? 0, contractViolations: twinBox.current?.violations.length ?? 0 }),
      );
    } finally {
      twinBox.current?.stop();
    }
  });

  test('5. 403 accessNotConfigured & insufficientPermissions classify accurately over real HTTP', async () => {
    const errTwin = startGoogleTwin(createDefaultGoogleTwinState());
    try {
      await runDtuScenario(
        outcomes,
        'error-classification-403-disabled-scope',
        async () => {
          const vault = await seedDiskVault(join(rootDir, 'vault-err.json'), errTwin, 'ya29.twin-active-0');
          const tokens = new GoogleTokenProvider(vault, `google:${errTwin.state.accountEmail}`);
          const gmail = new GmailClient(tokens, undefined, () => {}, errTwin.state.clientId);

          errTwin.state.disabledApis.add('gmail');
          let disabledErr: unknown;
          await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: errTwin.origin }, async () => {
            try {
              await gmail.getProfile();
            } catch (e) {
              disabledErr = e;
            }
          });
          expect(disabledErr).toBeInstanceOf(GoogleApiDisabledError);
          expect((disabledErr as GoogleApiDisabledError).code).toBe('api_not_enabled');
          expect((disabledErr as GoogleApiDisabledError).enableUrl).toContain('gmail.googleapis.com');

          errTwin.state.disabledApis.delete('gmail');
          errTwin.state.scopeMissingApis.add('gmail');
          let scopeErr: unknown;
          await withEnv({ GBRAIN_GOOGLE_API_BASE_URL: errTwin.origin }, async () => {
            try {
              await gmail.getProfile();
            } catch (e) {
              scopeErr = e;
            }
          });
          expect(scopeErr).toBeInstanceOf(CredentialError);
          expect((scopeErr as CredentialError).code).toBe('scope_missing');

          return {
            httpCalls: errTwin.requests.length,
            contractViolations: errTwin.violations.length,
            keyAssertions: { disabledCode: 'api_not_enabled', scopeCode: 'scope_missing' },
          };
        },
        () => ({ httpCalls: errTwin.requests.length, contractViolations: errTwin.violations.length }),
      );
    } finally {
      errTwin.stop();
    }
  });

  test('6. True headless CLI subprocess (gbrain sync --source) drives full Google twin end-to-end', async () => {
    const cliTwin = startGoogleTwin(createDefaultGoogleTwinState());
    const cliHome = mkdtempSync(join(tmpdir(), 'gbrain-dtu-cli-home-'));
    let firstSyncCalls = 0;
    try {
      await runDtuScenario(
        outcomes,
        'headless-cli-subprocess-sync',
        async () => {
          const initRes = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], {
            home: cliHome,
            env: { OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined, GEMINI_API_KEY: undefined, VOYAGE_API_KEY: undefined },
            timeoutMs: 60_000,
          });
          expect(initRes.exitCode).toBe(0);

          const gbrainDir = existsSync(join(cliHome, 'config.json')) ? cliHome : join(cliHome, '.gbrain');
          mkdirSync(gbrainDir, { recursive: true });
          await seedDiskVault(join(gbrainDir, 'credentials.json'), cliTwin, 'ya29.twin-initial-expired');

          const syncDir = join(cliHome, 'google-sync');
          mkdirSync(syncDir, { recursive: true });
          const addRes = await runCli(
            [
              'sources', 'add', 'google-cli-twin',
              '--kind', 'google',
              '--account', cliTwin.state.accountEmail,
              '--services', 'gmail,calendar,contacts',
              '--history-days', '90',
              '--dir', syncDir,
            ],
            {
              home: cliHome,
              env: {
                GBRAIN_GOOGLE_API_BASE_URL: cliTwin.origin,
                OPENAI_API_KEY: undefined,
                ANTHROPIC_API_KEY: undefined,
                GEMINI_API_KEY: undefined,
                VOYAGE_API_KEY: undefined,
              },
              timeoutMs: 60_000,
            },
          );
          if (addRes.exitCode !== 0) {
            throw new Error(`sources add failed (${addRes.exitCode}):\n${addRes.stdout}\n${addRes.stderr}`);
          }

          const syncRes = await runCli(['sync', '--source', 'google-cli-twin', '--no-embed'], {
            home: cliHome,
            env: {
              GBRAIN_GOOGLE_API_BASE_URL: cliTwin.origin,
              OPENAI_API_KEY: undefined,
              ANTHROPIC_API_KEY: undefined,
              GEMINI_API_KEY: undefined,
              VOYAGE_API_KEY: undefined,
            },
            timeoutMs: 60_000,
          });
          expect(syncRes.exitCode).toBe(0);
          expect(cliTwin.violations).toEqual([]);
          expect(cliTwin.requests.filter((r) => r.path === '/oauth2/token' && r.status === 200).length).toBe(1);

          const listRes = await runCli(['list', '--source', 'google-cli-twin', '--json'], {
            home: cliHome,
            env: { OPENAI_API_KEY: undefined },
            timeoutMs: 30_000,
          });
          expect(listRes.exitCode).toBe(0);
          const listed = JSON.parse(listRes.stdout) as Array<{ slug: string }>;
          expect(listed.length).toBeGreaterThanOrEqual(9);
          // Managed PGLite persists google cursor state in DB; verify second CLI sync is incremental (uses history.list)
          firstSyncCalls = cliTwin.requests.length;
          cliTwin.resetLogs();
          const sync2Res = await runCli(['sync', '--source', 'google-cli-twin', '--no-embed'], {
            home: cliHome,
            env: { GBRAIN_GOOGLE_API_BASE_URL: cliTwin.origin, OPENAI_API_KEY: undefined },
            timeoutMs: 60_000,
          });
          expect(sync2Res.exitCode).toBe(0);
          expect(cliTwin.requests.some((r) => r.path === '/gmail/v1/users/me/history')).toBe(true);

          return {
            httpCalls: firstSyncCalls + cliTwin.requests.length,
            contractViolations: cliTwin.violations.length,
            keyAssertions: { cliExitCode: syncRes.exitCode, listedPages: listed.length, tokenRefreshes: 1 },
          };
        },
        () => ({ httpCalls: firstSyncCalls + cliTwin.requests.length, contractViolations: cliTwin.violations.length }),
      );
    } finally {
      cliTwin.stop();
      rmSync(cliHome, { recursive: true, force: true });
    }
  }, 90_000);
});
