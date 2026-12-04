import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { withEnv } from './helpers/with-env.ts';
import { installSourceRawBaseline, classifySourceRawImport, rawImportInput } from '../src/core/persistence/source-raw-provenance.ts';
import { captureNativeSourceBaseline, nativeBaselineTransport, NativeBaselineReadStop } from '../src/core/persistence/native-raw-baseline-runner.ts';
import { nativeBaselineHeader, nativeAnchorForResource, observeNativeRawImport, nativeResourceBinding, NATIVE_BASELINE_OP } from '../src/core/persistence/native-raw-baseline.ts';
import { nativeRawProof, googleNativeResource } from '../src/core/persistence/native-raw-proof.ts';
import { GmailClient, CalendarClient, PeopleClient } from '../src/core/google/google-clients.ts';
import { GitHubClient, fetchItemData, renderItemPage, runGitHubSync } from '../src/core/github-source.ts';
import { importFromContent } from '../src/core/import-file.ts';
import type { Page } from '../src/core/types.ts';
import { makeNativeRawBaselineHandler } from '../src/core/minions/handlers/native-raw-baseline.ts';
import { runGoogleSync, parseGoogleSourceConfig } from '../src/core/google/google-source.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { MinionJobContext } from '../src/core/minions/types.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { sameRawBody } from '../src/core/page-body/body-digests.ts';
import { publishSegmentedPage, segmentText } from './helpers/page-body-fixtures.ts';

let engine: PGLiteEngine;
let schemaVersion: string;
const home = mkdtempSync(join(tmpdir(), 'gbrain-native-baseline-test-'));
const id = 'google-personal', account = 'fixture@example.invalid', slug = 'emails/legacy/thread';
const rawThread = { id: 'thread123', historyId: '71', messages: [{ id: 'message123', threadId: 'thread123', internalDate: '1760000000000',
  payload: { mimeType: 'text/plain', headers: [{ name: 'Subject', value: 'Fixture' }, { name: 'From', value: 'sender@example.invalid' }], body: { data: Buffer.from('Original provider body.').toString('base64url') } } }] };
const config = { kind: 'google', g_account: account, g_services: 'gmail', g_access: 'env', g_token_env: 'NATIVE_FIXTURE_TOKEN' };
const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
function jobContext(data: Record<string, unknown>, progress: unknown[] = []): MinionJobContext {
  const signal = new AbortController().signal;
  return { id: 1, name: 'native-raw-baseline', idempotency_key: null, data, attempts_made: 1, signal, shutdownSignal: signal, deadlineAtMs: null,
    updateProgress: async value => { progress.push(value); }, updateTokens: async () => { throw new Error('No model tokens permitted'); },
    log: async () => {}, isActive: async () => true, readInbox: async () => [] };
}
function fetchDouble(read: (...args: Parameters<typeof fetch>) => Promise<Response>): typeof fetch {
  return Object.assign(read, { preconnect: () => { throw new Error('Native transport must not preconnect outside the read fixture'); } });
}
const fixtureFetch = (read: (url: URL) => Response | Promise<Response>): typeof fetch => fetchDouble(async (input: RequestInfo | URL, init?: Parameters<typeof fetch>[1]) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  expect(init?.method ?? 'GET').toBe('GET');
  if (!['gmail.googleapis.com', 'www.googleapis.com', 'people.googleapis.com', 'api.github.com'].includes(url.hostname)) throw new Error('A model or embedding provider was called');
  if (url.pathname.endsWith('/profile')) return json({ emailAddress: account, historyId: '999' });
  return read(url);
});

beforeAll(async () => {
  engine = await connectTemplateBrain(join(home, 'database'));
  const version = await engine.getConfig('version');
  if (!version) throw new Error('Migrated native fixture brain is missing its schema version');
  schemaVersion = version;
}, 30000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });
beforeEach(async () => {
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
  await engine.setConfig('version', schemaVersion);
  await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb)', [id, JSON.stringify(config)]);
  await engine.setConfig('embed.backfill_max_usd', '5');
});
async function oldPage(thread = 'thread123', pageSlug = slug, sourceId = id, email = account): Promise<Page> {
  await engine.putPage(pageSlug, { type: 'email', title: 'Old renderer', compiled_truth: 'Old stored canonical body, not the current renderer.', source_path: null,
    source_uri: `gmail://thread/${thread}`,
    frontmatter: { account: email, thread_id: thread, message_ids: ['message123'] } }, { sourceId });
  await installFixtureChunks(engine, pageSlug, [{ chunk_index: 0, chunk_text: 'Old stored canonical body, not the current renderer.', chunk_source: 'compiled_truth' }], { sourceId });
  await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE source_id=$1 AND slug=$2', [sourceId, pageSlug]);
  await engine.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
    SELECT s.incarnation,p.slug,p.knowledge_revision,'protocol_activation' FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.source_id=$1 AND p.slug=$2`, [sourceId, pageSlug]);
  return (await engine.getPage(pageSlug, { sourceId }))!;
}
async function oldNativePage(sourceId: string, pageSlug: string, sourcePath: string | null, frontmatter: Record<string, unknown>, origin: string): Promise<Page> {
  await engine.putPage(pageSlug, { type: 'email', title: 'Old native formatter', compiled_truth: 'Frozen legacy body differs from the current formatter.',
    source_path: sourcePath, source_uri: origin, frontmatter }, { sourceId });
  await installFixtureChunks(engine, pageSlug, [{ chunk_index: 0, chunk_text: 'Frozen legacy body differs from the current formatter.', chunk_source: 'compiled_truth' }], { sourceId });
  await engine.executeRaw('UPDATE pages SET chunker_version=3,text_projection_revision=NULL WHERE source_id=$1 AND slug=$2', [sourceId, pageSlug]);
  await engine.executeRaw(`INSERT INTO page_projection_jobs(source_incarnation,slug,revision,reason)
    SELECT s.incarnation,p.slug,p.knowledge_revision,'protocol_activation' FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.source_id=$1 AND p.slug=$2`, [sourceId, pageSlug]);
  return (await engine.getPage(pageSlug, { sourceId }))!;
}
async function stopped(pages: Page[]) {
  const sources = await engine.executeRaw<{ id: string; config: Record<string, unknown>; local_path: string | null }>('SELECT id,config,local_path FROM sources ORDER BY id');
  await installSourceRawBaseline(engine, { version: 1, capture_id: 'native-stopped-fixture', captured_at: '2026-10-08T00:00:00.000Z',
    sources: sources.map(source => ({ source_id: source.id, root: null,
      pages: pages.filter(page => page.source_id === source.id).map(page => ({ page_id: page.id, slug: page.slug, origin: page.source_path ?? null,
        native_resource: nativeResourceBinding(source, page), native_origin: page.source_uri ?? null })), files: [] })) });
}
async function projectionState() {
  return { pages: await engine.executeRaw('SELECT id,knowledge_revision,text_projection_revision,chunker_version,content_hash,compiled_truth FROM pages WHERE source_id=$1 ORDER BY id', [id]),
    chunks: await engine.executeRaw('SELECT c.id,c.page_id,c.chunk_text,c.embedding::text FROM content_chunks c JOIN pages p ON p.id=c.page_id WHERE p.source_id=$1 ORDER BY c.id', [id]),
    jobs: await engine.executeRaw('SELECT slug,revision,reason FROM page_projection_jobs ORDER BY slug') };
}
const capture = (fetchImpl: typeof fetch, maxPages = 100) => withEnv({ NATIVE_FIXTURE_TOKEN: 'synthetic-only-token' }, () => captureNativeSourceBaseline(engine, id, { fetchImpl, maxPages }));

test('raw observation compares segmented bodies and refuses a stale snapshot', async () => {
  const pageSlug = 'notes/segmented-raw-observation';
  const truth = 'A segmented first paragraph.\nA second paragraph.';
  await publishSegmentedPage(engine, pageSlug, [segmentText(truth)], { sourceId: id });
  const snapshot = (await engine.readPageSnapshot(pageSlug, { sourceId: id }))!;
  expect(snapshot.page.body_storage).toBe('segmented');
  expect(await sameRawBody(engine, snapshot.page, truth, '', snapshot)).toBe(true);
  expect(await sameRawBody(engine, snapshot.page, `${truth} changed`, '', snapshot)).toBe(false);
  await engine.executeRaw('UPDATE pages SET title=$1 WHERE id=$2', ['Changed after the snapshot', snapshot.page.id]);
  await expect(sameRawBody(engine, snapshot.page, truth, '', snapshot)).rejects.toThrow();
});

test('current provider R0 anchors stored H0 without claiming its renderer produced H0 or touching projections/jobs', async () => {
  const page = await oldPage(); await stopped([page]); const before = await projectionState();
  const receipt = await capture(fixtureFetch(() => json(rawThread)));
  expect(receipt).toMatchObject({ scanned: 1, anchored: 1, held: 0, census_ready: true });
  expect(receipt.completed_at).toBeDefined(); expect(receipt.completion_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(await projectionState()).toEqual(before);
  const resource = googleNativeResource(account, 'gmail', rawThread.id);
  const anchor = await nativeAnchorForResource(engine, id, receipt.incarnation, resource);
  expect(anchor).toMatchObject({ page_id: page.id, origin: null, canonical_hash: page.content_hash, canonical_revision: page.knowledge_revision,
    proof: { rawSha256: nativeRawProof(resource, rawThread).rawSha256, upstreamRevision: '71' } });
  const changedRenderer = '---\ntype: email\ntitle: New renderer\naccount: fixture@example.invalid\nthread_id: thread123\n---\nTotally different static formatter output.\n';
  expect(await importFromContent(engine, slug, changedRenderer, { sourceId: id, sourcePath: null, nativeRawProof: anchor!.proof, rawSourceSha256: null, noEmbed: false }))
    .toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes', chunks: 0 });
  expect(await projectionState()).toEqual(before);
  expect(await capture(fixtureFetch(() => { throw new Error('Completed baseline must not re-read'); }))).toEqual(receipt);
});

test('provider revision-only changes cannot launder a new formatter body and advance only the latest raw truth', async () => {
  const page = await oldPage(); await stopped([page]); const receipt = await capture(fixtureFetch(() => json(rawThread)));
  const before = await projectionState(), resource = googleNativeResource(account, 'gmail', rawThread.id);
  const proof = nativeRawProof(resource, { ...rawThread, historyId: '999', etag: 'new-metadata-only' }, '999');
  const prior = (await nativeAnchorForResource(engine, id, receipt.incarnation, resource))!;
  expect(proof.rawSha256).not.toBe(prior.proof.rawSha256);
  expect(proof.contentSha256).toBe(prior.proof.contentSha256);
  const input = await rawImportInput(engine, id, page, null, null, proof);
  expect(await classifySourceRawImport(engine, input)).toMatchObject({ status: 'held', reason: 'same_raw_bytes' });
  expect(await observeNativeRawImport(engine, input)).toBe(true);
  expect((await nativeAnchorForResource(engine, id, receipt.incarnation, resource))?.proof).toEqual(proof);
  expect(await nativeBaselineHeader(engine, id, receipt.incarnation)).toEqual(receipt);
  expect(await importFromContent(engine, slug, '---\ntype: email\n---\nDifferent new-renderer-only body.', {
    sourceId: id, sourcePath: null, nativeRawProof: proof, rawSourceSha256: null, noEmbed: false,
  })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
  expect(await projectionState()).toEqual(before);
});
test('GitHub frontmatter and head/check fetch metadata cannot release an old formatter body', async () => {
  const githubId = 'github-personal', repo = 'acme/app', githubSlug = 'gh/legacy/custom-1';
  await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb)', [githubId,
    JSON.stringify({ kind: 'github', gh_scope: 'repos', gh_repos: repo, gh_token_env: 'NATIVE_GITHUB_FIXTURE_TOKEN' })]);
  const page = await oldNativePage(githubId, githubSlug, null, { repo, kind: 'pr', number: 1 }, `https://github.com/${repo}/pull/1`);
  await stopped([page]);
  let metadataOnly = false, changedBody = false, missingProof = false, modelCalls = 0;
  const transport = fetchDouble(async input => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'api.github.com') { modelCalls++; throw new Error('Held GitHub history attempted a model request'); }
    if (/\/(issues|pulls)\/1$/.test(url.pathname)) return json({ number: 1, title: 'Native PR', state: 'open', body: changedBody ? 'Changed native description.' : 'Original native description.',
      labels: [], assignees: [], milestone: null, merged: false, html_url: `https://github.com/${repo}/pull/${missingProof ? 999 : 1}`,
      draft: metadataOnly, head: { sha: metadataOnly ? 'new-head-sha' : 'old-head-sha', ref: metadataOnly ? 'renamed-branch' : 'original-branch' },
      created_at: '2026-01-01T00:00:00Z', updated_at: metadataOnly ? '2026-02-01T00:00:00Z' : '2026-01-01T00:00:00Z',
      user: { login: metadataOnly ? 'metadata-author' : 'original-author' } });
    if (url.pathname.endsWith('/check-runs')) return json({ check_runs: [{ name: 'CI', status: 'completed', conclusion: metadataOnly ? 'neutral' : 'success' }] });
    if (url.pathname.endsWith('/status')) return json({ statuses: [] });
    if (/\/(comments|reviews)$/.test(url.pathname)) return json([]);
    throw new Error('Unexpected GitHub source read');
  });
  const receipt = await withEnv({ NATIVE_GITHUB_FIXTURE_TOKEN: 'synthetic-only-token' },
    () => captureNativeSourceBaseline(engine, githubId, { fetchImpl: transport }));
  expect(receipt).toMatchObject({ anchored: 1, held: 0 });
  expect(receipt.completed_at).toBeDefined();
  const before = await engine.getPage(githubSlug, { sourceId: githubId });
  metadataOnly = true;
  const current = await fetchItemData(repo, 1, 'pr', new GitHubClient('synthetic-only-token', transport));
  const proof = current.nativeRawProof!;
  const prior = (await nativeAnchorForResource(engine, githubId, receipt.incarnation, proof.resource))!;
  expect(proof.rawSha256).not.toBe(prior.proof.rawSha256);
  expect(proof.contentSha256).toBe(prior.proof.contentSha256);
  expect(await classifySourceRawImport(engine, await rawImportInput(engine, githubId, page, null, null, proof)))
    .toMatchObject({ status: 'held', reason: 'same_raw_bytes' });
  const originalFetch = globalThis.fetch; globalThis.fetch = transport;
  try {
    expect(await importFromContent(engine, githubSlug, renderItemPage(current, true, null), {
      sourceId: githubId, sourcePath: null, nativeRawProof: proof, rawSourceSha256: null, noEmbed: false,
    })).toMatchObject({ status: 'skipped', projection_hold: 'same_raw_bytes' });
  } finally { globalThis.fetch = originalFetch; }
  expect(await engine.getPage(githubSlug, { sourceId: githubId })).toEqual(before);
  const dir = mkdtempSync(join(home, 'github-unmanaged-'));
  const cfg = { tokenEnv: 'NATIVE_GITHUB_FIXTURE_TOKEN', app: null, scope: 'repos' as const, repos: [repo], dir };
  const options = { sourceId: githubId, githubItem: { repo, number: 1, kind: 'pr' as const }, noEmbed: true, noExtract: true, noSchemaPack: true };
  await withEnv({ NATIVE_GITHUB_FIXTURE_TOKEN: 'synthetic-only-token' }, async () => {
    await runGitHubSync(engine, githubId, cfg, options, transport);
    expect(await engine.getPage(githubSlug, { sourceId: githubId })).toEqual(before);
    expect(await engine.getPage(`gh/${repo}/1`, { sourceId: githubId })).toBeNull();
    changedBody = true;
    missingProof = true;
    await runGitHubSync(engine, githubId, cfg, options, transport);
    expect(await engine.getPage(githubSlug, { sourceId: githubId })).toEqual(before);
    expect(await engine.getPage(`gh/${repo}/1`, { sourceId: githubId })).toBeNull();
    missingProof = false;
    await runGitHubSync(engine, githubId, cfg, options, transport);
    expect((await engine.getPage(githubSlug, { sourceId: githubId }))?.compiled_truth).toContain('Changed native description.');
    expect(await engine.getPage(`gh/${repo}/1`, { sourceId: githubId })).toBeNull();
  });
  expect(modelCalls).toBe(0);
});
for (const service of ['contacts', 'calendar'] as const) {
  for (const mode of ['unmanaged', 'managed-unanchored', 'managed-anchored', 'managed-unanchored-held'] as const) {
    test(`${service} rename cleans old identity unless ${mode} import actually retains its anchored slug`, async () => {
      const managed = mode !== 'unmanaged', anchored = mode === 'managed-anchored';
      const held = mode === 'managed-unanchored-held';
      const dir = mkdtempSync(join(home, 'native-rename-'));
      const sourceConfig = { ...config, g_services: service, g_dir: dir };
      await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [id, JSON.stringify(sourceConfig)]);
      const oldSlug = service === 'contacts' ? 'people/old-name' : 'calendar/legacy-event';
      const oldPath = `${oldSlug}.md`, providerId = service === 'contacts' ? 'people/contact123' : 'event123';
      const start = new Date(Date.now() + 86_400_000).toISOString(), end = new Date(Date.now() + 90_000_000).toISOString();
      const fm = service === 'contacts' ? { google_contact_id: providerId, account }
        : { event_id: providerId, account, start, end };
      const page = await oldNativePage(id, oldSlug, oldPath, fm, `google://${service}/${providerId}`);
      const oldFileBody = `---\n${service === 'contacts' ? 'google_contact_id' : 'event_id'}: "${providerId}"\n---\n${page.compiled_truth}`;
      if (!managed || held) {
        mkdirSync(join(dir, service === 'contacts' ? 'people' : 'calendar'), { recursive: true });
        writeFileSync(join(dir, oldPath), oldFileBody);
      }
      const beforeHeld = held ? await projectionState() : null;
      const raw = service === 'contacts' ? { resourceName: providerId, etag: 'native-person-revision',
        names: [{ displayName: 'New Contact', metadata: { primary: true } }], emailAddresses: [{ value: 'contact@example.invalid' }] }
        : { id: providerId, etag: 'native-event-revision', summary: 'Rescheduled Event', status: 'confirmed',
          start: { dateTime: start }, end: { dateTime: end } };
      let modelCalls = 0;
      const transport = fetchDouble(async input => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        if (url.hostname === 'openidconnect.googleapis.com' && url.pathname.endsWith('/userinfo')) return json({ email: account });
        // Env access performs this existing read-only identity bootstrap even
        // for contacts/calendar. It is not a chat or embedding provider route.
        if (url.href === 'https://gmail.googleapis.com/gmail/v1/users/me/settings/sendAs') return json({ sendAs: [] });
        if (!['people.googleapis.com', 'www.googleapis.com'].includes(url.hostname)) {
          modelCalls++; throw new Error('Held native rename attempted model work');
        }
        if (url.hostname === 'people.googleapis.com') {
          if (url.pathname.endsWith('/people/me')) return json({ emailAddresses: [{ value: account, metadata: { primary: true } }] });
          if (url.pathname.endsWith('/connections')) return json({ connections: [raw], nextSyncToken: 'contacts-after-rename' });
          if (url.pathname.endsWith('/people/contact123')) return json(raw);
        }
        if (url.hostname === 'www.googleapis.com') {
          if (url.pathname.endsWith('/calendars/primary')) return json({ id: account });
          if (url.pathname.endsWith('/events')) return json({ items: [raw], nextSyncToken: 'calendar-after-rename' });
          if (url.pathname.endsWith('/events/event123')) return json(raw);
        }
        throw new Error('Unexpected provider/model route in native rename regression');
      });
      const originalFetch = globalThis.fetch; globalThis.fetch = transport;
      try {
        await withEnv({ GBRAIN_HOME: home, NATIVE_FIXTURE_TOKEN: 'synthetic-only-token' }, async () => {
          if (managed) expect(await activatePersistence(engine, { confirmQuiesced: true })).toMatchObject({ enabled: true, activated: true });
          if (anchored || held) await stopped([page]);
          if (anchored) {
            expect(await captureNativeSourceBaseline(engine, id, { fetchImpl: transport })).toMatchObject({ anchored: 1, held: 0 });
          }
          await runGoogleSync(engine, id, parseGoogleSourceConfig(sourceConfig, dir),
            { sourceId: id, full: true, noSchemaPack: true, noExtract: !held, noEmbed: !held }, transport);
        });
      } finally { globalThis.fetch = originalFetch; }
      const pages = await engine.executeRaw<{ id: number; slug: string; compiled_truth: string }>(
        'SELECT id,slug,compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
      expect(pages).toHaveLength(1);
      if (anchored || held) expect(pages[0]).toEqual({ id: page.id, slug: oldSlug, compiled_truth: page.compiled_truth });
      else expect(pages[0].slug).not.toBe(oldSlug);
      if (held) {
        if (beforeHeld === null) throw new Error('Held rename fixture failed to capture its frozen projection state');
        const afterHeld = await projectionState();
        const canonical = (rows: typeof beforeHeld.pages) => rows.map(({ id, knowledge_revision, content_hash, compiled_truth }) =>
          ({ id, knowledge_revision, content_hash, compiled_truth }));
        expect(canonical(afterHeld.pages)).toEqual(canonical(beforeHeld.pages));
        expect(readFileSync(join(dir, oldPath), 'utf8')).toBe(oldFileBody);
        expect(modelCalls).toBe(0);
      }
    });
  }
}

test('a genuine native raw delta with byte-identical stored body advances only raw observation, never jobs or embeddings', async () => {
  const page = await oldPage(); await stopped([page]); const receipt = await capture(fixtureFetch(() => json(rawThread)));
  const before = await projectionState(), resource = googleNativeResource(account, 'gmail', rawThread.id);
  const changed = { ...rawThread, messages: [...rawThread.messages, { ...rawThread.messages[0], id: 'secondmessage' }] };
  const proof = nativeRawProof(resource, changed);
  expect(await importFromContent(engine, slug, `---\ntype: email\ntitle: Metadata only\n---\n${page.compiled_truth}`, {
    sourceId: id, sourcePath: null, nativeRawProof: proof, rawSourceSha256: null, noEmbed: false,
  })).toMatchObject({ status: 'skipped', projection_hold: 'same_canonical_content' });
  expect(await projectionState()).toEqual(before);
  expect((await nativeAnchorForResource(engine, id, receipt.incarnation, resource))?.proof).toEqual(proof);
});

test('normal managed Google sync before R0 capture holds existing native history before downstream loop/model work', async () => {
  const recent = { ...rawThread, messages: [{ ...rawThread.messages[0], internalDate: String(Date.now()) }] };
  const page = await oldPage(); await stopped([page]); const before = await projectionState();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  await engine.setConfig('loops.extraction_enabled', 'true');
  let modelCalls = 0;
  const transport = fetchDouble(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.hostname !== 'gmail.googleapis.com') { modelCalls++; throw new Error('Held history attempted a model/provider request'); }
    if (url.pathname.endsWith('/settings/sendAs')) return json({ sendAs: [] });
    if (url.pathname.endsWith('/profile')) return json({ emailAddress: account, historyId: '71' });
    if (url.pathname.endsWith('/messages')) return json({ messages: [{ id: 'message123', threadId: 'thread123' }] });
    if (url.pathname.endsWith('/messages/message123')) return json({ id: 'message123', threadId: 'thread123', labelIds: [] });
    if (url.pathname.endsWith('/history')) return json({ historyId: '71', history: [] });
    if (url.pathname.endsWith('/threads/thread123')) return json(recent);
    throw new Error('Unexpected native provider route');
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = transport;
  try {
    await withEnv({ GBRAIN_HOME: home, NATIVE_FIXTURE_TOKEN: 'synthetic-only-token', OPENAI_API_KEY: 'synthetic-never-used-key' },
      () => runGoogleSync(engine, id, parseGoogleSourceConfig(config, ''), { sourceId: id, full: true, noSchemaPack: true }, transport));
  } finally { globalThis.fetch = originalFetch; }
  expect(modelCalls).toBe(0);
  const after = await projectionState();
  const canonical = (rows: typeof before.pages) => rows.map(({ id, knowledge_revision, content_hash, compiled_truth }) =>
    ({ id, knowledge_revision, content_hash, compiled_truth }));
  expect(canonical(after.pages)).toEqual(canonical(before.pages));
  expect(await engine.executeRaw("SELECT id FROM minion_jobs WHERE name='loops_extract'")).toEqual([]);
  expect(await engine.executeRaw('SELECT id FROM open_loops WHERE source_id=$1', [id])).toEqual([]);
});


test('genuinely new native resources are eligible before provider capture only with a complete valid local old-binding census', async () => {
  const old = await oldPage(); await stopped([old]);
  const resource = googleNativeResource(account, 'gmail', 'newthread');
  const proof = nativeRawProof(resource, { ...rawThread, id: 'newthread' });
  expect(await classifySourceRawImport(engine, await rawImportInput(engine, id, null, 'emails/new.md', null, proof)))
    .toMatchObject({ status: 'allowed', reason: 'new_file' });
  expect(await nativeBaselineHeader(engine, id, (await rawImportInput(engine, id, null, null, null, proof)).incarnation)).toBeNull();
});


test('stale background admission incarnation rejects before any lease, checkpoint or provider read', async () => {
  let reads = 0;
  const handler = makeNativeRawBaselineHandler(engine, fixtureFetch(() => { reads++; throw new Error('No provider read permitted'); }));
  const before = await engine.executeRaw('SELECT op,fingerprint,completed_keys FROM op_checkpoints ORDER BY op,fingerprint');
  await expect(handler(jobContext({ sourceIds: [id], sourceIncarnations: { [id]: '00000000-0000-0000-0000-000000000000' } })))
    .rejects.toThrow('incarnation changed');
  expect(reads).toBe(0);
  expect(await engine.executeRaw("SELECT id FROM gbrain_cycle_locks WHERE id='gbrain-native-raw-baseline'")).toEqual([]);
  expect(await engine.executeRaw('SELECT op,fingerprint,completed_keys FROM op_checkpoints ORDER BY op,fingerprint')).toEqual(before);
});

test('future real provider delta reaches the existing bounded incremental projection path; renderer alone cannot', async () => {
  const page = await oldPage(); await stopped([page]);
  const receipt = await capture(fixtureFetch(() => json(rawThread)));
  const changed = { ...rawThread, historyId: '72', messages: [...rawThread.messages, { ...rawThread.messages[0], id: 'newmessage' }] };
  const resource = googleNativeResource(account, 'gmail', rawThread.id);
  const proof = nativeRawProof(resource, changed, changed.historyId);
  const input = await rawImportInput(engine, id, page, null, null, proof);
  expect(await classifySourceRawImport(engine, input)).toMatchObject({ status: 'allowed', reason: 'raw_delta' });
  expect(await engine.getConfig('embed.backfill_max_usd')).toBe('5');
  const content = '---\ntype: email\ntitle: Real change\naccount: fixture@example.invalid\nthread_id: thread123\n---\nA genuinely new message is now present.\n';
  expect(await importFromContent(engine, slug, content, { sourceId: id, sourcePath: null, nativeRawProof: proof, rawSourceSha256: null, noEmbed: true })).toMatchObject({ status: 'imported' });
  const current = (await engine.getPage(slug, { sourceId: id }))!;
  expect(current.id).toBe(page.id);
  const [projection] = await engine.executeRaw<{ chunker_version: number; text_projection_revision: string; knowledge_revision: string }>(
    'SELECT chunker_version,text_projection_revision,knowledge_revision FROM pages WHERE id=$1', [page.id]);
  expect(projection.chunker_version).toBe(4);
  expect(projection.text_projection_revision).toBe(projection.knowledge_revision);
  expect(await nativeBaselineHeader(engine, id, receipt.incarnation)).toEqual(receipt);
  expect((await nativeAnchorForResource(engine, id, receipt.incarnation, resource))?.proof).toEqual(proof);
});

test('429 persists Retry-After and resumes this resource, never completes a partial header or resets source cursors', async () => {
  const first = await oldPage(); const second = await oldPage('thread456', 'emails/legacy/second'); await stopped([first, second]);
  const sourceBefore = await engine.executeRaw('SELECT last_sync_at,last_commit FROM sources WHERE id=$1', [id]);
  const calls: string[] = [];
  const partial = await capture(fixtureFetch(url => {
    calls.push(url.pathname);
    return url.pathname.endsWith('/thread123') ? json(rawThread) : json({}, { status: 429, headers: { 'retry-after': '120' } });
  }));
  expect(partial).toMatchObject({ scanned: 1, anchored: 1, blocked: 'rate_limited' });
  expect(partial.completed_at).toBeUndefined(); expect(Date.parse(partial.retry_at!)).toBeGreaterThan(Date.now() + 110_000);
  expect(await capture(fixtureFetch(() => { throw new Error('Retry deadline must prevent reads'); }))).toEqual(partial);
  await engine.executeRaw(`UPDATE op_checkpoints SET completed_keys=jsonb_set(completed_keys,'{0,retry_at}',to_jsonb($3::text)) WHERE op=$1 AND fingerprint=$2`,
    [NATIVE_BASELINE_OP, `${id}:${partial.incarnation}`, '2020-01-01T00:00:00.000Z']);
  const resumedCalls: string[] = [];
  const complete = await capture(fixtureFetch(url => { resumedCalls.push(url.pathname); return json({ ...rawThread, id: 'thread456' }); }));
  expect(complete).toMatchObject({ scanned: 2, anchored: 2 }); expect(complete.completed_at).toBeDefined();
  expect(resumedCalls.some(path => path.endsWith('/thread123'))).toBe(false);
  expect(await engine.executeRaw('SELECT last_sync_at,last_commit FROM sources WHERE id=$1', [id])).toEqual(sourceBefore);
});

test('source incarnation, old page ID, origin and unknown binding cannot release history or declare partial capture complete', async () => {
  const page = await oldPage(); await stopped([page]); const receipt = await capture(fixtureFetch(() => json(rawThread)));
  const input = await rawImportInput(engine, id, page, null, null, nativeRawProof(googleNativeResource(account, 'gmail', rawThread.id), { ...rawThread, historyId: 'changed' }));
  for (const mismatch of [{ incarnation: '00000000-0000-0000-0000-000000000000' }, { page: { ...page, id: page.id + 1 } }, { origin: 'invented.md' }]) {
    expect(await classifySourceRawImport(engine, { ...input, ...mismatch })).toMatchObject({ status: 'held', reason: 'origin_mismatch' });
  }
  expect((await nativeBaselineHeader(engine, id, receipt.incarnation))?.completed_at).toBeDefined();
});

test('unknown frozen bindings hold a partial source and cannot be laundered by newly edited metadata', async () => {
  const valid = await oldPage(), invalid = await oldPage('', 'emails/legacy/unknown'); await stopped([valid, invalid]);
  const partial = await capture(fixtureFetch(() => json(rawThread)));
  expect(partial).toMatchObject({ scanned: 2, anchored: 1, held: 1, census_ready: false, blocked: 'unresolved_resource_bindings' });
  expect(partial.completed_at).toBeUndefined();
  const resource = googleNativeResource(account, 'gmail', 'thread789');
  const input = await rawImportInput(engine, id, null, 'emails/new.md', null, nativeRawProof(resource, { ...rawThread, id: 'thread789' }));
  expect(await classifySourceRawImport(engine, input)).toMatchObject({ status: 'held', reason: 'missing_source_baseline' });
  await engine.executeRaw(`UPDATE pages SET frontmatter=jsonb_set(frontmatter,'{thread_id}',to_jsonb('thread456'::text)) WHERE id=$1`, [invalid.id]);
  const calls: string[] = [];
  const resumed = await capture(fixtureFetch(url => { calls.push(url.pathname); return json({ ...rawThread, id: 'thread456' }); }));
  expect(resumed).toMatchObject({ scanned: 2, anchored: 1, held: 1, census_ready: false });
  expect(resumed.completed_at).toBeUndefined();
  expect(calls.some(path => path.endsWith('/thread123'))).toBe(false);
});

test('a valid frozen resource held by temporary provider unavailability resumes only that resource without recounting old pages', async () => {
  const first = await oldPage(), second = await oldPage('thread456', 'emails/legacy/second'); await stopped([first, second]);
  const partial = await capture(fixtureFetch(url => url.pathname.endsWith('/thread123') ? json(rawThread) : json({}, { status: 404 })));
  expect(partial).toMatchObject({ scanned: 2, anchored: 1, held: 1, census_ready: true });
  expect(partial.completed_at).toBeUndefined();
  const calls: string[] = [];
  const complete = await capture(fixtureFetch(url => { calls.push(url.pathname); return json({ ...rawThread, id: 'thread456' }); }));
  expect(complete).toMatchObject({ scanned: 2, anchored: 2, held: 0 }); expect(complete.completed_at).toBeDefined();
  expect(calls.some(path => path.endsWith('/thread123'))).toBe(false);
});

test('background handler reads approved accounts sequentially, exposes progress and never invokes a renderer/model/import', async () => {
  const secondId = 'google-myriad', secondAccount = 'second@example.invalid';
  await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb)',
    [secondId, JSON.stringify({ ...config, g_account: secondAccount, g_token_env: 'NATIVE_SECOND_TOKEN' })]);
  const first = await oldPage(), second = await oldPage('thread456', 'emails/legacy/second', secondId, secondAccount); await stopped([first, second]);
  let active = 0, maximum = 0; const reads: string[] = [];
  const transport = fetchDouble(async (input: RequestInfo | URL, init?: Parameters<typeof fetch>[1]) => {
    active++; maximum = Math.max(maximum, active);
    try {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      if (url.hostname !== 'gmail.googleapis.com') throw new Error('Unexpected model/provider request');
      const secondSource = new Headers(init?.headers).get('authorization') === 'Bearer synthetic-second-token';
      reads.push(`${secondSource ? secondId : id}:${url.pathname}`);
      await Promise.resolve();
      return url.pathname.endsWith('/profile') ? json({ emailAddress: secondSource ? secondAccount : account })
        : json({ ...rawThread, id: secondSource ? 'thread456' : 'thread123' });
    } finally { active--; }
  });
  const progress: unknown[] = [];
  const incarnations = await engine.executeRaw<{ id: string; incarnation: string }>('SELECT id,incarnation FROM sources WHERE id=ANY($1::text[])', [[id, secondId]]);
  const sourceIncarnations = Object.fromEntries(incarnations.map(source => [source.id, source.incarnation]));
  const result = await withEnv({ NATIVE_FIXTURE_TOKEN: 'synthetic-first-token', NATIVE_SECOND_TOKEN: 'synthetic-second-token' },
    () => makeNativeRawBaselineHandler(engine, transport)(jobContext({ sourceIds: [id, secondId], sourceIncarnations }, progress)));
  expect(result).toMatchObject({ model_calls: 0, embedding_calls: 0, sources: [{ source_id: id, anchored: 1 }, { source_id: secondId, anchored: 1 }] });
  expect(maximum).toBe(1);
  const secondStart = reads.findIndex(read => read.startsWith(`${secondId}:`));
  expect(secondStart).toBeGreaterThan(0); expect(reads.slice(secondStart).every(read => read.startsWith(`${secondId}:`))).toBe(true);
  expect(progress.length).toBe(2);
});

test('rate-limited background continuation preserves the original admission incarnation map', async () => {
  const page = await oldPage(); await stopped([page]);
  const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [id]);
  const sourceIncarnations = { [id]: source.incarnation };
  const result = await withEnv({ GBRAIN_HOME: home, NATIVE_FIXTURE_TOKEN: 'synthetic-only-token' },
    () => makeNativeRawBaselineHandler(engine, fixtureFetch(() => json({}, { status: 429, headers: { 'retry-after': '60' } })))(
      jobContext({ sourceIds: [id], sourceIncarnations })));
  expect(result).toMatchObject({ sources: [{ source_id: id, blocked: 'rate_limited', scanned: 0 }] });
  const [queued] = await engine.executeRaw<{ data: Record<string, unknown>; status: string }>(
    "SELECT data,status FROM minion_jobs WHERE name='native-raw-baseline' ORDER BY id DESC LIMIT 1");
  expect(queued.status).toBe('delayed');
  expect(queued.data).toEqual({ sourceIds: [id], sourceIncarnations });
});

test('all Google service hooks hash unrendered provider records including revision metadata, not normalized display fields', async () => {
  const tokens = { getAccessToken: async () => 'synthetic', forceRefresh: async () => 'synthetic' };
  const event = { id: 'event123', etag: 'real-event-etag', summary: 'Event', start: { dateTime: '2026-10-08T12:00:00Z' }, end: { dateTime: '2026-10-08T13:00:00Z' } };
  const person = { resourceName: 'people/contact123', etag: 'real-person-etag', names: [{ displayName: 'Contact' }], emailAddresses: [{ value: 'contact@example.invalid' }] };
  const transport = fixtureFetch(url => url.hostname === 'gmail.googleapis.com' ? json(rawThread) : url.pathname.includes('/events') ? json({ items: [event] }) : json({ connections: [person] }));
  const thread = await new GmailClient(tokens, transport).getThread(rawThread.id, account);
  expect(thread.nativeRawProof).toEqual(nativeRawProof(googleNativeResource(account, 'gmail', rawThread.id), rawThread, rawThread.historyId));
  const calendar = await new CalendarClient(tokens, transport).listEvents(account, {});
  expect(calendar.events[0].nativeRawProof).toEqual(nativeRawProof(googleNativeResource(account, 'calendar', event.id, 'primary'), event, event.etag));
  const contacts = await new PeopleClient(tokens, transport).listConnections({ account });
  expect(contacts.contacts[0].nativeRawProof).toEqual(nativeRawProof(googleNativeResource(account, 'contacts', person.resourceName), person, person.etag));
});

test('GitHub proof includes original detail and comment responses; equal updated_at cannot launder comment delta', async () => {
  const issue = { number: 1, title: 'Issue', state: 'closed', body: 'Body', updated_at: '2026-10-08T00:00:00Z', created_at: '2026-01-01T00:00:00Z', labels: [], assignees: [], html_url: 'https://github.com/example/repo/issues/1', user: { login: 'fixture' } };
  const data = (body: string) => fetchItemData('example/repo', 1, 'issue', new GitHubClient('synthetic', fixtureFetch(url => url.pathname.endsWith('/comments') ? json([{ id: 2, body }]) : json(issue))));
  const old = await data('Original comment'), same = await data('Original comment'), changed = await data('Real changed comment');
  expect(old.nativeRawProof).toEqual(same.nativeRawProof);
  expect(old.nativeRawProof?.rawSha256).not.toBe(changed.nativeRawProof?.rawSha256);
  expect(old.nativeRawProof?.upstreamRevision).toBe(changed.nativeRawProof?.upstreamRevision);
});

test('native transport distinguishes Google quota, GitHub secondary Retry-After and authorization without any model requests', async () => {
  for (const [host, response, expected] of [
    ['gmail.googleapis.com', json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 }), 'rate_limited'],
    ['api.github.com', json({}, { status: 403, headers: { 'retry-after': '45' } }), 'rate_limited'],
    ['api.github.com', json({}, { status: 403 }), 'authorization_blocked'],
  ] as const) {
    const transport = nativeBaselineTransport(fetchDouble(async () => response));
    let caught: unknown;
    try { await transport(`https://${host}/read`); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(NativeBaselineReadStop);
    expect((caught as NativeBaselineReadStop).reason).toBe(expected);
  }
});

test('Google frontmatter-only and unused provider fields leave native body proofs unchanged', () => {
  const event = { id: 'event123', summary: 'Meeting', start: { dateTime: '2026-10-08T12:00:00Z', timeZone: 'UTC' },
    end: { dateTime: '2026-10-08T13:00:00Z', timeZone: 'UTC' }, organizer: { email: 'first@example.invalid' },
    htmlLink: 'https://calendar.example.invalid/first', attendees: [{ email: 'guest@example.invalid', self: false, displayName: 'Guest', responseStatus: 'accepted' }] };
  const eventMetadata = { ...event, organizer: { email: 'metadata@example.invalid' }, htmlLink: 'https://calendar.example.invalid/metadata',
    start: { ...event.start, timeZone: 'Etc/UTC' }, attendees: [{ ...event.attendees[0], self: true, organizer: true }] };
  const person = { resourceName: 'people/contact123', names: [{ displayName: 'Contact', givenName: 'Original', metadata: { primary: true } }],
    emailAddresses: [{ value: 'contact@example.invalid', type: 'work' }], organizations: [{ name: 'Org', title: 'Role', metadata: { primary: true } }] };
  const personMetadata = { ...person, names: [{ ...person.names[0], givenName: 'Metadata' }, { displayName: 'Unused secondary name' }],
    emailAddresses: [{ value: ' CONTACT@example.invalid ', type: 'home' }],
    organizations: [...person.organizations, { name: 'Unused Org', title: 'Unused Role', metadata: { primary: false } }] };
  const threadMetadata = { ...rawThread, messages: rawThread.messages.map(message => ({ ...message, payload: {
    ...message.payload, headers: [...message.payload.headers, { name: 'Date', value: 'metadata' }, { name: 'Bcc', value: 'metadata@example.invalid' },
      { name: 'In-Reply-To', value: 'metadata' }, { name: 'References', value: 'metadata' }] } })) };
  for (const [resource, oldRaw, newRaw] of [
    [googleNativeResource(account, 'calendar', event.id, 'primary'), event, eventMetadata],
    [googleNativeResource(account, 'contacts', person.resourceName), person, personMetadata],
    [googleNativeResource(account, 'gmail', rawThread.id), rawThread, threadMetadata],
  ] as const) {
    const oldProof = nativeRawProof(resource, oldRaw), newProof = nativeRawProof(resource, newRaw);
    expect(newProof.rawSha256).not.toBe(oldProof.rawSha256);
    expect(newProof.contentSha256).toBe(oldProof.contentSha256);
  }
  expect(nativeRawProof(googleNativeResource(account, 'calendar', event.id, 'primary'), { ...event, summary: 'Genuine new title' }).contentSha256)
    .not.toBe(nativeRawProof(googleNativeResource(account, 'calendar', event.id, 'primary'), event).contentSha256);
  expect(nativeRawProof(googleNativeResource(account, 'contacts', person.resourceName), { ...person, names: [{ displayName: 'Genuine new name' }] }).contentSha256)
    .not.toBe(nativeRawProof(googleNativeResource(account, 'contacts', person.resourceName), person).contentSha256);
});
