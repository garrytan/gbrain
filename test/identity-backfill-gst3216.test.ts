import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { OperationError } from '../src/core/ops/contract.ts';
import { renderThreadPage } from '../src/core/google/google-render.ts';
import type { GmailMessageMeta } from '../src/core/google/types.ts';
import { type BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { readSpeakerOwners } from '../src/core/identity/speaker-owner.ts';
import { addMember } from '../src/core/access/members.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { findFreshExtractionOutcomes, runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { regularPageVersionToken, outcomeSession } from '../src/core/facts/conversation-window-extract.ts';
import { TERMINAL_AUDIT_SOURCE } from '../src/core/facts/audit-sources.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git } from '../src/core/git/git-run.ts';
import * as commitPushMod from '../src/core/git/commit-push.ts';
import * as gitRunMod from '../src/core/git/git-run.ts';
import { commitOwnedBatch, readOwnedState, writeOwnedState } from '../src/core/owned-folder/writer.ts';
import { imessageHelper } from '../src/core/apple/helper-client.ts';
import { imessageChatKey, imessagePagePath } from '../src/core/imessage/render.ts';
import { runIMessageSync } from '../src/core/imessage/imessage-source.ts';
import { parseIMessageSourceConfig } from '../src/core/imessage/source-config.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { options } from './helpers/connector-fixture.ts';
import { HELPER_TEST_TOKEN, helperFetch, type FakeHelper } from './helpers/imessage-helper-fixture.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { syncLockId, tryAcquireDbLock } from '../src/core/db-lock.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { __setMaintenanceWriteWaitForTests } from '../src/core/persistence/maintenance-wait.ts';
import { operations, type OperationContext } from '../src/core/operations.ts';
import { installPageEmbeddings, readProjectionSnapshot } from '../src/core/page-state/projections.ts';

const account = 'alice@example.com';
const msg = (from: string, labelIds: string[]): GmailMessageMeta => ({
  id: 'a1b2c3d4e5f6', threadId: 'test', from, fromAddress: account, to: [], cc: [], subject: 'Example', dateIso: '2026-01-01T14:00:00Z',
  internalDateMs: 0, labelIds, listUnsubscribe: false, bodyText: 'Example.' } as GmailMessageMeta);
const date = '2026-01-01 14:00';
const text = `**Me** (${date}): Hello.`;
const heading = `## → Alice Example <${account}> · ${date}`;
const sourceId = 'texts';
const slug = 'imessage/example/2026-01-01';
const markdown = ['---', 'type: imessage', 'title: Bob Example 2026-01-01', 'group: false', 'messages: 1', 'connector: imessage', 'source_kind: imessage', 'visibility: private', '---', '', text].join('\n');
const fm = { connector: 'imessage', source_kind: 'imessage', group: false, messages: 1 };
const me = { label: 'Me', basis: 'is_from_me' as const, turns: 1 };
const backfill = () => import('../src/core/identity/speaker-backfill.ts');

test('the renderer never puts the sent arrow on an incoming heading or hides an owner-label collision', () => {
  const thread = renderThreadPage({ threadId: 'test', account, messages: [
    msg(' → → Alice Example <bob@example.com>', []), msg('Alice Example <alice@example.com>', ['SENT']),
  ] }, { member: null })!;
  expect(thread.markdown.split('\n').filter(line => /^##\s+→/u.test(line))).toHaveLength(1);
  expect(thread.markdown).not.toContain('speaker_owner:');
});

test('proof requires connector evidence, exact turns and unambiguous labels', async () => {
  const { proveStoredSpeakerOwner: prove } = await backfill();
  const page = { slug, title: 'Bob Example 2026-01-01', type: 'imessage', frontmatter: fm as Record<string, unknown>, compiled_truth: text, content_hash: 'hash',
    content_author: 'connector:imessage', content_author_hash: 'hash' };
  const im = (change: Partial<typeof page> = {}) => prove({ ...page, ...change }, 'imessage', { member: null });
  expect(im()).toEqual({ marker: me });
  expect(im({ title: 'Me 2026-01-01' })).toEqual({ reason: 'label_collision' });
  expect(im({ title: 'Me: 2026-01-01' })).toEqual({ reason: 'label_collision' });
  expect(im({ title: '(Me) 2026-01-01' })).toEqual({ reason: 'label_collision' });
  expect(im({ frontmatter: { ...fm, group: true }, title: 'Family 2026-01-01' })).toEqual({ reason: 'group_unproven' });
  expect(im({ frontmatter: { connector: 'imessage', source_kind: 'imessage', messages: 1 } })).toEqual({ reason: 'group_unproven' });
  expect(im({ compiled_truth: text.replace('Me', '👤 Me') })).toEqual({ reason: 'label_collision' });
  expect(im({ compiled_truth: text + '\n' + text })).toEqual({ reason: 'turn_count_mismatch' });
  expect(im({ content_author: 'mcp:put_page' })).toEqual({ reason: 'untrusted_writer' });
  expect(im({ content_author_hash: 'stale' })).toEqual({ reason: 'untrusted_writer' });
  const mail = { ...page, type: 'email', slug: 'emails/example', content_author: 'connector:google', compiled_truth: heading,
    frontmatter: { account, labels: ['SENT'], message_count: 1 } };
  const gmail = (change: Partial<typeof mail> = {}) => prove({ ...mail, ...change }, 'google', { member: null }, account);
  expect(gmail()).toEqual({ marker: { label: 'Alice Example', basis: 'gmail_sent', turns: 1 } });
  expect(gmail({ frontmatter: { ...mail.frontmatter, labels: [] } })).toEqual({ reason: 'no_sent_label' });
  expect(gmail({ compiled_truth: heading.replace(account, 'bob@example.com') })).toEqual({ reason: 'sent_unproven' });
  expect(gmail({ compiled_truth: heading + '\n' + heading })).toEqual({ reason: 'heading_count_mismatch' });
  expect(gmail({ compiled_truth: heading.replace('→ ', '→ → ') })).toEqual({ reason: 'sent_unproven' });
  // Pigeonhole proof: 1 arrow heading + 1 incoming heading proves the single arrow heading is Gmail SENT.
  expect(gmail({ compiled_truth: '## Bob Example <bob@example.com> · 2026-01-01 13:00\nHello.\n' + heading + '\nReply.',
    frontmatter: { ...mail.frontmatter, message_count: 2 } })).toEqual({ marker: { label: 'Alice Example', basis: 'gmail_sent', turns: 1 } });
  // Multiple arrow headings on a pre-fix page cannot rule out a spoofed incoming "→" From header, so fail closed.
  expect(gmail({ compiled_truth: heading + '\nFirst reply.\n' + heading.replace('14:00', '18:12') + '\nSpoofed or second.',
    frontmatter: { ...mail.frontmatter, message_count: 2 } })).toEqual({ reason: 'sent_unproven' });
});

test('splicing preserves the rest of the file byte-for-byte, including CRLF and comments', async () => {
  const { spliceSpeakerOwnerFrontmatter: splice } = await backfill();
  const original = '---\r\ntitle: "Example" # Keep this\r\n---\r\n\r\n  body\n';
  expect(splice(original, me)).toBe(original.replace('\r\n---\r\n', '\r\nspeaker_owner: ' + JSON.stringify(me) + '\r\n---\r\n'));
  for (const bad of ['body', '---\n"speaker_owner": null\n---\n', '---\na: [\n---\n']) expect(splice(bad, me)).toBeNull();
});

for (const backend of testBackends()) describe(`[${backend}] identity backfill`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('texts','texts','{"kind":"imessage"}')`);
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  test('a read-only preview pins the exact revision; applying keeps fresh work fresh without moving the watermark', async () => {
    const { previewIdentityBackfill: preview, applyIdentityBackfill: apply } = await backfill();
    const config = { engine: backend, embedding_disabled: true };
    const opts = { sourceId, slugs: [slug] };
    await importFromContent(engine, slug, markdown, { sourceId, noEmbed: true, content_author: 'connector:imessage' });
    await expect(apply(engine, config, opts)).rejects.toMatchObject({ code: 'invalid_params', fix: { argv: expect.arrayContaining(['identity', 'backfill']) } });
    const before = await engine.executeRaw('SELECT * FROM op_checkpoints ORDER BY op,fingerprint');
    const first = await preview(engine, opts);
    expect(first.eligible).toBe(1);
    expect(await engine.executeRaw('SELECT * FROM op_checkpoints ORDER BY op,fingerprint')).toEqual(before);
    await importFromContent(engine, slug, markdown + ' Good morning.', { sourceId, noEmbed: true, content_author: 'connector:imessage' });
    await expect(apply(engine, config, { ...opts, expect: first.preview_hash })).rejects.toMatchObject({ code: 'preview_changed', fix: { argv: expect.arrayContaining(['identity', 'backfill']) } });
    const live = await preview(engine, opts);
    const p = (await engine.getPage(slug, { sourceId }))!;
    await engine.executeRaw(`INSERT INTO facts(source_id, source_markdown_slug, fact, source, source_session) VALUES($1,$2,'EXTRACTION_COMPLETE',$3,$4)`,
      [sourceId, slug, TERMINAL_AUDIT_SOURCE, outcomeSession(TERMINAL_AUDIT_SOURCE, slug, regularPageVersionToken(p))]);
    await engine.executeRaw(`INSERT INTO extract_atoms_page_state(source_incarnation,page_id,content_hash,fail_count,tombstoned)
      SELECT incarnation,$2,$3,2,true FROM sources WHERE id=$1`, [sourceId, p.id, p.content_hash]);
    await engine.executeRaw(`INSERT INTO chronicle_page_state(source_id,page_id,content_hash,extractor_version,slug,state,trigger,campaign_id,cost_usd) VALUES($1,$2,$3,1,$4,'extracted','backfill','camp-1',0.25),($1,$2,$3,2,$4,'pending','auto','camp-1',0)`, [sourceId,p.id,p.content_hash,slug]);
    await engine.executeRaw(`INSERT INTO page_extraction_state(page_id,pipeline,pipeline_version,watermark_bytes,watermark_sha256) VALUES($1,'conversation_facts',1,15,'example')`, [p.id]);
    await engine.setConfig('embedding_model', 'openai:text-embedding-3-small');
    const projection = (await readProjectionSnapshot(engine, slug, sourceId))!;
    expect((await installPageEmbeddings(engine, projection, projection.chunks.map(c => ({ chunk_index: c.chunk_index,
      chunk_source: c.chunk_source, chunk_text: c.chunk_text, model: projection.embeddingModel!, embedding: new Float32Array(projection.embeddingColumn.dimensions).fill(0.25) })))).complete).toBe(true);
    const vectors = () => engine.executeRaw(`SELECT id,md5(embedding::text) AS hash FROM content_chunks WHERE page_id=$1 AND embedding IS NOT NULL ORDER BY id`, [p.id]);
    const embedded = await vectors();
    expect(embedded.length).toBeGreaterThan(0);
    const watermark = await engine.executeRaw('SELECT * FROM page_extraction_state');
    expect(await apply(engine, config, { ...opts, expect: live.preview_hash })).toMatchObject({ applied: 1 });
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug }]))[0]).toMatchObject({ status: 'trusted', marker: me });
    expect((await findFreshExtractionOutcomes(engine, sourceId, [p])).has(slug)).toBe(true);
    let calls = 0;
    const extraction = await runExtractConversationFactsCore(engine, { sourceId, slugs: [slug], sleepMs: 0, noEmbed: true, overrideDisabled: true,
      extractor: async () => { calls++; return []; } });
    expect([extraction.pages_skipped_completed, calls]).toEqual([1, 0]);
    expect(await vectors()).toEqual(embedded);
    expect(await engine.executeRaw('SELECT * FROM page_extraction_state')).toEqual(watermark);
    expect(await engine.executeRaw('SELECT tombstoned,fail_count FROM extract_atoms_page_state WHERE page_id=$1', [p.id])).toEqual(Array(2).fill({ tombstoned: true, fail_count: 2 }));
    const { campaignSpentUsd } = await import('../src/core/chronicle/campaign.ts');
    expect(await campaignSpentUsd(engine, 'camp-1')).toBe(0.25);
    expect(await engine.executeRaw('SELECT extractor_version, state, campaign_id, cost_usd::float8 AS cost_usd FROM chronicle_page_state WHERE page_id=$1 AND content_hash=$2 ORDER BY extractor_version',
      [p.id, live.items[0]!.new_content_hash])).toEqual([{ extractor_version: 1, state: 'extracted', campaign_id: null, cost_usd: 0 }]);
  }, 60_000);
  test('a page renamed after its extraction stays fresh when its marker is written', async () => {
    const { previewIdentityBackfill: preview, applyIdentityBackfill: apply } = await backfill();
    const old = slug + '-before', renamed = slug + '-after', opts = { sourceId, slugs: [renamed] };
    await importFromContent(engine, renamed, markdown, { sourceId, noEmbed: true, content_author: 'connector:imessage' });
    const page = async () => (await engine.getPage(renamed, { sourceId }))!;
    await engine.executeRaw(`INSERT INTO facts(source_id, source_markdown_slug, fact, source, source_session) VALUES($1,$2,'EXTRACTION_COMPLETE',$3,$4)`,
      [sourceId, renamed, TERMINAL_AUDIT_SOURCE, outcomeSession(TERMINAL_AUDIT_SOURCE, old, regularPageVersionToken(await page()))]);
    expect(await apply(engine, { engine: backend, embedding_disabled: true }, { ...opts, expect: (await preview(engine, opts)).preview_hash })).toMatchObject({ applied: 1 });
    expect((await findFreshExtractionOutcomes(engine, sourceId, [await page()])).has(renamed)).toBe(true);
  }, 60_000);
  test('stale extraction tokens are not promoted, and a remote edit loses writer proof', async () => {
    const { previewIdentityBackfill: preview, applyIdentityBackfill: apply } = await backfill();
    const stale = slug + '-stale', edited = 'emails/edited', mailSource = 'remote-mail';
    const config = { engine: backend, embedding_disabled: true };
    await importFromContent(engine, stale, markdown, { sourceId, noEmbed: true, content_author: 'connector:imessage' });
    await engine.executeRaw('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb)', [mailSource, JSON.stringify({ kind: 'google', g_account: account })]);
    const mail = renderThreadPage({ threadId: 'edited', account, messages: [msg('Alice Example <alice@example.com>', ['SENT'])] })!.markdown;
    await importFromContent(engine, edited, mail, { sourceId: mailSource, noEmbed: true, content_author: 'connector:google' });
    const snapshot = await engine.readPageSnapshot(edited, { sourceId: mailSource });
    await operations.find(o => o.name === 'put_page')!.handler({ engine, config, sourceId: mailSource, remote: true, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } } as OperationContext, { slug: edited, content: mail + ' New words.', expected_revision: snapshot!.revision });
    expect(await preview(engine, { sourceId: mailSource })).toMatchObject({ eligible: 0, skipped: { untrusted_writer: 1 } });
    const opts = { sourceId, slugs: [stale] };
    const live = await preview(engine, opts);
    expect(live.eligible).toBe(1);
    await engine.executeRaw(`INSERT INTO facts(source_id,source_markdown_slug,fact,source,source_session) VALUES($1,$2,'EXTRACTION_COMPLETE',$3,'stale')`, [sourceId,stale,TERMINAL_AUDIT_SOURCE]);
    expect(await apply(engine, config, { ...opts, expect: live.preview_hash })).toMatchObject({ applied: 1 });
    expect((await findFreshExtractionOutcomes(engine,sourceId,[(await engine.getPage(stale,{ sourceId }))!])).size).toBe(0);
    expect((await readSpeakerOwners(engine,[{ source_id: mailSource, slug: edited }]))[0]?.status).toBe('absent');
  }, 60_000);
  test('an unbound shared source or a source bound to two people is never upgraded', async () => {
    const { previewIdentityBackfill: preview } = await backfill();
    await addMember(engine, 'alice-example'); await addMember(engine, 'bob-example');
    const refusal = { code: 'shared_source_unowned', fix: { argv: ['gbrain', 'identity', '--json'] } };
    await expect(preview(engine, { sourceId })).rejects.toMatchObject(refusal);
    await bindMemberSource(engine, 'alice-example', sourceId);
    await bindMemberSource(engine, 'bob-example', sourceId);
    await expect(preview(engine, { sourceId })).rejects.toMatchObject(refusal);
    // Rebinding an iMessage source onto a different member on the same incarnation after prior owner facts were recorded fails closed.
    const { recordOwnerEntityChoice } = await import('../src/core/identity/owner-entity-record.ts');
    const { ownerIdentity } = await import('../src/core/identity/owner.ts');
    await engine.executeRaw('DELETE FROM access_member_sources WHERE source_id=$1', [sourceId]);
    await bindMemberSource(engine, 'alice-example', sourceId);
    const aliceId = await ownerIdentity(engine, { member: 'alice-example' });
    await recordOwnerEntityChoice(engine, sourceId, aliceId, aliceId.entity.slug);
    await engine.executeRaw('DELETE FROM access_member_sources WHERE source_id=$1', [sourceId]);
    await bindMemberSource(engine, 'bob-example', sourceId);
    const bobId = await ownerIdentity(engine, { member: 'bob-example' });
    // Even after Bob publishes an owner fact (which updates op_checkpoints), Alice's prior-member record must stay so backfill stays refused.
    await recordOwnerEntityChoice(engine, sourceId, bobId, bobId.entity.slug);
    await expect(preview(engine, { sourceId })).rejects.toMatchObject({ code: 'shared_source_unowned' });
    // Personal brain (member: null) later bound to a non-owner member must also refuse backfill.
    const { setOwner } = await import('../src/core/access/owner.ts');
    await setOwner(engine, 'alice-example');
    await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('imsg-personal','imsg-personal','{"kind":"imessage"}')`);
    await recordOwnerEntityChoice(engine, 'imsg-personal', { ...aliceId, member: null, entity: { slug: 'memory/owner', basis: 'reserved_page', source_id: null } }, 'memory/owner');
    await bindMemberSource(engine, 'bob-example', 'imsg-personal');
    await expect(preview(engine, { sourceId: 'imsg-personal' })).rejects.toMatchObject({ code: 'shared_source_unowned' });
  });
});

for (const backend of testBackends()) test(`[${backend}] managed approval survives a pending receipt and publishes only the reviewed file`, async () => {
  const { previewIdentityBackfill: preview, applyIdentityBackfill: apply } = await backfill();
  const sourceId = 'default', slug = 'emails/example', rel = slug + '.md';
  const bytes = renderThreadPage({ threadId: 'example', account, messages: [msg('Alice Example <alice@example.com>', ['SENT'])] })!.markdown;
  await managedBrain(async ({ engine, ctx, root }) => {
    const opts = { sourceId, slugs: [slug] };
    const live = await preview(engine, opts);
    expect(live.items[0]!.file_mode).toBe('managed');
    const reviewed = { ...opts, expect: live.preview_hash };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const restore = __setMaintenanceWriteWaitForTests(0);
    installFaultHook(async point => { if (point === 'consumer:prepared') await gate; });
    try {
      const error = await apply(engine, ctx.config, reviewed).then(() => null, error => error);
      expect(error).toMatchObject({ code: 'write_pending', pending_requests: [{ slug, request_id: expect.any(String) }] });
      expect(error.fix.argv).toEqual(['gbrain','write-request','--',error.pending_requests[0].request_id]);
      expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='repair-approval'")).toHaveLength(1);
    } finally { restore(); release(); installFaultHook(undefined); }
    const resumed = await apply(engine, ctx.config, reviewed);
    expect(resumed.applied + resumed.already_applied).toBe(1);
    expect((await readSpeakerOwners(engine,[{ source_id: sourceId, slug }]))[0]?.status).toBe('trusted');
    expect(await engine.executeRaw("SELECT 1 FROM op_checkpoints WHERE op='repair-approval'")).toHaveLength(0);
    expect(readFileSync(join(root,rel),'utf8').replace(/^speaker_owner: .*\n/m,'')).toBe(bytes);
    expect(statSync(join(root,rel)).mode & 0o777).toBe(0o600);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: async ({ engine, root }) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE sources SET config=$1::text::jsonb WHERE id='default'", [JSON.stringify({ kind: 'google', g_account: account })]);
    mkdirSync(dirname(join(root,rel)), { recursive: true });
    writeFileSync(join(root,rel), bytes);
    await importFromContent(engine, slug, bytes, { sourceId, sourcePath: rel, noEmbed: true, content_author: 'connector:google' });
  } });
}, 120_000);

for (const backend of testBackends()) test(`[${backend}] a private email in a private source is stamped in its committed file too`, async () => {
  const sourceId = 'default', slug = 'emails/private-example', rel = slug + '.md';
  const bytes = renderThreadPage({ threadId: 'private-example', account, messages: [msg('Alice Example <alice@example.com>', ['SENT'])] })!.markdown.replace('---\n', '---\nvisibility: private\n');
  await managedBrain(async ({ engine, ctx, root }) => {
    const { previewIdentityBackfill: preview, applyIdentityBackfill: apply } = await backfill();
    const live = await preview(engine, { sourceId, slugs: [slug] });
    expect(live.items).toMatchObject([{ slug, file_mode: 'managed' }]);
    expect(await apply(engine, ctx.config, { sourceId, slugs: [slug], expect: live.preview_hash })).toMatchObject({ applied: 1 });
    const file = readFileSync(join(root, rel), 'utf8');
    expect(file).toMatch(/^speaker_owner: /m);
    expect(file.replace(/^speaker_owner: .*\n/m, '')).toBe(bytes);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: async ({ engine, root }) => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw("UPDATE sources SET config=$1::text::jsonb WHERE id='default'", [JSON.stringify({ kind: 'google', g_account: account, private_to: 'owner' })]);
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), bytes);
    await importFromContent(engine, slug, bytes, { sourceId, sourcePath: rel, noEmbed: true, content_author: 'connector:google' });
  } });
}, 120_000);

for (const backend of testBackends()) describe(`[${backend}] connector files during identity backfill`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let root: string;
  const cfg = { engine: backend, embedding_disabled: true };
  const checkout = (...args: string[]) => {
    const result = git(root, args);
    if (result.code) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? process.env.DATABASE_URL : undefined));
    root = mkdtempSync(join(tmpdir(), 'gbrain-identity-files-'));
    checkout('init', '-q', '-b', 'main');
    checkout('config', 'user.name', 'alice-example');
    checkout('config', 'user.email', 'alice@example.invalid');
    checkout('commit', '--allow-empty', '-qm', 'Start example checkout');
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  afterAll(async () => { try { await close?.(); } finally { if (root) rmSync(root, { recursive: true, force: true }); } });

  test('Gmail commits only the marker, keeping original file bytes and mode private', async () => {
    const sourceId = 'mail-a';
    const thread = { threadId: 'test', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
    const { relPath, markdown } = renderThreadPage(thread)!;
    const path = join(root, relPath);
    const slug = slugifyPath(relPath);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
      [sourceId, root, JSON.stringify({ kind: 'google', g_account: account })]);
    mkdirSync(dirname(path), { recursive: true });
    const bytes = markdown.replace('type: email', 'type: email  # original bytes');
    writeFileSync(path, bytes);
    checkout('add', '--', relPath);
    checkout('commit', '-qm', 'Import example mail');
    await importFromContent(engine, slug, bytes, { sourceId, sourcePath: relPath, noEmbed: true, content_author: 'connector:google' });
    const { previewIdentityBackfill, applyIdentityBackfill, spliceSpeakerOwnerFrontmatter } = await backfill();
    const lossyComment = Buffer.from(bytes.replace('original bytes', 'original Xytes'));
    lossyComment[lossyComment.indexOf('Xytes')] = 0xff;
    writeFileSync(path, lossyComment);
    expect(await previewIdentityBackfill(engine, { sourceId })).toMatchObject({ eligible: 0, skipped: { file_drift: 1 } });
    expect(readFileSync(path)).toEqual(lossyComment);
    writeFileSync(path, bytes);
    const preview = await previewIdentityBackfill(engine, { sourceId });
    expect(preview.eligible).toBe(1);
    expect(await applyIdentityBackfill(engine, cfg, { sourceId, expect: preview.preview_hash })).toMatchObject({ applied: 1 });
    const next = spliceSpeakerOwnerFrontmatter(bytes, preview.items[0]!.marker);
    expect(readFileSync(path, 'utf8')).toBe(next!);
    expect(git(root, ['show', `HEAD:${relPath}`]).stdout).toBe(next!);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug }]))[0]?.status).toBe('trusted');
    const rendered = renderThreadPage(thread, { member: null })!;
    expect((await importFromContent(engine, slug, rendered.markdown, { sourceId, sourcePath: relPath, noEmbed: true, content_author: 'connector:google' })).status).toBe('skipped');
    expect((await engine.getPage(slug, { sourceId }))?.content_hash).toBe(preview.items[0]!.new_content_hash);
  }, 60_000);

  test('commit_lock_busy retries once then fails with fix.argv pointing to the approved apply', async () => {
    const sourceId = 'mail-busy';
    const thread = { threadId: 'busy', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
    const { relPath, markdown } = renderThreadPage(thread)!;
    const path = join(root, relPath);
    const slug = slugifyPath(relPath);
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
      [sourceId, root, JSON.stringify({ kind: 'google', g_account: account })]);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, markdown);
    checkout('add', '--', relPath);
    checkout('commit', '-qm', 'Import busy example mail');
    await importFromContent(engine, slug, markdown, { sourceId, sourcePath: relPath, noEmbed: true, content_author: 'connector:google' });
    const { previewIdentityBackfill, applyIdentityBackfill } = await backfill();
    const preview = await previewIdentityBackfill(engine, { sourceId });
    expect(preview.eligible).toBe(1);
    let calls = 0;
    const spy = spyOn(commitPushMod, 'commitAndPush').mockImplementation(() => {
      calls++;
      throw new OperationError('commit_lock_busy', 'Another writer held the commit lock.', 'Retry once the other writer finishes.');
    });
    try {
      await expect(applyIdentityBackfill(engine, cfg, { sourceId, expect: preview.preview_hash, retryDelayMs: 0 })).rejects.toMatchObject({
        code: 'commit_lock_busy',
        fix: { argv: preview.apply_argv },
      });
      expect(calls).toBe(2);
    } finally {
      spy.mockRestore();
    }
    // Resuming the same approved apply once the lock clears succeeds cleanly.
    expect(await applyIdentityBackfill(engine, cfg, { sourceId, expect: preview.preview_hash })).toMatchObject({ applied: 1 });
  }, 60_000);

  test('the iMessage owned folder can rebuild the trusted marker and the next sync does not hold the day', async () => {
    const sourceId = 'imessage-a';
    const threadId = 'chat-example-1';
    const day = '2026-01-01';
    const relPath = imessagePagePath(imessageChatKey(threadId), day);
    const slug = slugifyPath(relPath);
    const rel = `.gbrain-owned/${sourceId}`;
    const source = { kind: 'imessage', federated: false };
    await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]);
    const [s] = await engine.executeRaw<{ incarnation: string }>('INSERT INTO sources(id,name,config) VALUES($1,$1,$2::text::jsonb) RETURNING incarnation', [sourceId, JSON.stringify(source)]);
    const incarnation = s!.incarnation;
    const legacy = commitOwnedBatch({ root, rel, sourceId, incarnation, kind: 'imessage', pushUrls: [], writes: new Map([[relPath, markdown]]),
      removes: [], message: 'Import example chat' }, null);
    await writeOwnedState(engine, sourceId, 'imessage', { incarnation, push_urls: [], files: legacy.written, last_batch: legacy.sha });
    const at = Date.parse(day + 'T14:00:00Z');
    const fake: FakeHelper = { down: true, calls: [], token: HELPER_TEST_TOKEN, chats: [{ threadId, displayName: 'Bob Example', participants: [threadId],
      messages: [{ rowid: 1, at, text: 'Hello.', fromMe: true }] }] };
    const helper = imessageHelper({ sourceId, port: 47001, token: HELPER_TEST_TOKEN, fetchImpl: helperFetch(fake) });
    const sync = () => runIMessageSync(engine, sourceId, parseIMessageSourceConfig(source), { ...options, full: true }, { helper, now: () => at + 60000 });
    expect((await sync()).added).toBe(1);
    const { applyIdentityBackfill, previewIdentityBackfill } = await backfill();
    const preview = await previewIdentityBackfill(engine, { sourceId });
    expect(preview.eligible).toBe(1);
    const lock = await tryAcquireDbLock(engine, syncLockId(sourceId));
    expect(lock).not.toBeNull();
    try {
      await expect(applyIdentityBackfill(engine, cfg, { sourceId, expect: preview.preview_hash })).rejects.toMatchObject({ code: 'lock_busy' });
      expect(checkout('rev-parse', 'HEAD')).toBe(legacy.sha!);
    } finally { await lock!.release(); }
    expect(await applyIdentityBackfill(engine, cfg, { sourceId, expect: preview.preview_hash })).toMatchObject({ applied: 1 });
    const state = await readOwnedState(engine, sourceId, incarnation, 'imessage');
    expect(state?.files[relPath]).toBe(checkout('rev-parse', `HEAD:${rel}/${relPath}`));
    expect(checkout('show', `HEAD:${rel}/${relPath}`)).toContain('speaker_owner: ');
    await engine.executeRaw('DELETE FROM pages WHERE source_id=$1', [sourceId]);
    expect((await sync()).added).toBe(1);
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug }]))[0]).toMatchObject({ status: 'trusted', marker: me });
    fake.down = false;
    expect((await sync()).failedFiles ?? 0).toBe(0);
    expect((await readOwnedState(engine, sourceId, incarnation, 'imessage'))?.held?.[relPath]).toBeUndefined();
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug }]))[0]?.status).toBe('trusted');
  }, 60_000);

  test('Google backfill honors config.g_dir over local_path, skips missing canonical files, holds commit lock and pins --brain', async () => {
    const gDir = mkdtempSync(join(tmpdir(), 'gbrain-identity-gdir-'));
    try {
      const gGit = (...args: string[]) => { const r = git(gDir, args); if (r.code) throw new Error(r.stderr); return r.stdout.trim(); };
      gGit('init', '-q', '-b', 'main');
      gGit('config', 'user.name', 'alice-example');
      gGit('config', 'user.email', 'alice@example.invalid');
      gGit('commit', '--allow-empty', '-qm', 'Init gdir');
      const sourceId = 'mail-gdir';
      const thread = { threadId: 'gdir-1', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
      const { relPath, markdown: mailMd } = renderThreadPage(thread)!;
      const gPath = join(gDir, relPath);
      const slug = slugifyPath(relPath);
      await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
        [sourceId, root, JSON.stringify({ kind: 'google', g_account: account, g_dir: gDir })]);
      await importFromContent(engine, slug, mailMd, { sourceId, sourcePath: relPath, noEmbed: true, content_author: 'connector:google' });
      const { previewIdentityBackfill, applyIdentityBackfill } = await backfill();
      // Missing expected file under g_dir must skip as file_drift rather than silently patching database-only.
      expect(await previewIdentityBackfill(engine, { sourceId })).toMatchObject({ eligible: 0, skipped: { file_drift: 1 } });
      mkdirSync(dirname(gPath), { recursive: true });
      writeFileSync(gPath, mailMd);
      gGit('add', '--', relPath);
      gGit('commit', '-qm', 'Add canonical g_dir mail');
      const preview = await previewIdentityBackfill(engine, { sourceId, brainFlag: 'work' });
      expect(preview.eligible).toBe(1);
      expect(preview.items[0]!.file_mode).toBe('google_git');
      expect(preview.apply_argv.slice(0, 3)).toEqual(['gbrain', '--brain', 'work']);
      let lockHeldDuringCommit = false;
      const realCommit = commitPushMod.commitAndPush;
      const spy = spyOn(commitPushMod, 'commitAndPush').mockImplementation((opts) => {
        lockHeldDuringCommit = Boolean(process.env[commitPushMod.COMMIT_LOCK_ENV]);
        return realCommit(opts);
      });
      try {
        expect(await applyIdentityBackfill(engine, cfg, { sourceId, expect: preview.preview_hash, brainFlag: 'work' })).toMatchObject({ applied: 1 });
      } finally { spy.mockRestore(); }
      expect(lockHeldDuringCommit).toBe(true);
      expect(readFileSync(gPath, 'utf8')).toContain('speaker_owner: ');
      expect(existsSync(join(root, relPath))).toBe(false);

      // Untracked Google file inside enclosing Git repo must NOT be staged or pushed via commitAndPush,
      // and private unmanaged Google emails with write-through on still update their canonical file on disk.
      const t2 = { threadId: 'gdir-untracked-private', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
      const { relPath: rel2, markdown: md2raw } = renderThreadPage(t2)!;
      const md2 = md2raw.replace(/^---\n/, '---\nprivacy: private\n');
      const gPath2 = join(gDir, rel2);
      const slug2 = slugifyPath(rel2);
      mkdirSync(dirname(gPath2), { recursive: true });
      writeFileSync(gPath2, md2);
      await importFromContent(engine, slug2, md2, { sourceId, sourcePath: rel2, noEmbed: true, content_author: 'connector:google' });
      const headBefore = gGit('rev-parse', 'HEAD');
      const p2 = await previewIdentityBackfill(engine, { sourceId, slugs: [slug2] });
      expect(p2.eligible).toBe(1);
      expect(p2.items[0]!.file_mode).toBe('google_file');
      let commitCalls = 0;
      const spyUntracked = spyOn(commitPushMod, 'commitAndPush').mockImplementation((opts) => { commitCalls++; return realCommit(opts); });
      try {
        expect(await applyIdentityBackfill(engine, cfg, { sourceId, slugs: [slug2], expect: p2.preview_hash })).toMatchObject({ applied: 1 });
      } finally { spyUntracked.mockRestore(); }
      expect(commitCalls).toBe(0);
      expect(gGit('rev-parse', 'HEAD')).toBe(headBefore);
      expect(gGit('ls-files', '--', rel2)).toBe('');
      expect(readFileSync(gPath2, 'utf8')).toContain('speaker_owner: ');

      // Non-repo-absence git failure (e.g. dubious ownership) must fail closed as git_unavailable, never fall back to unlocked direct write.
      const t3 = { threadId: 'gdir-git-err', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
      const { relPath: rel3, markdown: md3 } = renderThreadPage(t3)!;
      const gPath3 = join(gDir, rel3);
      const slug3 = slugifyPath(rel3);
      mkdirSync(dirname(gPath3), { recursive: true });
      writeFileSync(gPath3, md3);
      await importFromContent(engine, slug3, md3, { sourceId, sourcePath: rel3, noEmbed: true, content_author: 'connector:google' });
      const gitErrSpy = spyOn(gitRunMod, 'git').mockImplementation(() => ({ code: 128, stdout: '', stderr: 'fatal: detected dubious ownership in repository' }));
      try {
        await expect(previewIdentityBackfill(engine, { sourceId, slugs: [slug3] })).rejects.toMatchObject({ code: 'git_unavailable' });
      } finally { gitErrSpy.mockRestore(); }
      expect(readFileSync(gPath3, 'utf8')).not.toContain('speaker_owner: ');

      // Broken gitdir diagnostic ("fatal: not a git repository: '<gitdir>'") must also throw git_unavailable, not treat as non-git dir.
      const brokenGitSpy = spyOn(gitRunMod, 'git').mockImplementation(() => ({ code: 128, stdout: '', stderr: "fatal: not a git repository: '/broken/.git'" }));
      try {
        await expect(previewIdentityBackfill(engine, { sourceId, slugs: [slug3] })).rejects.toMatchObject({ code: 'git_unavailable' });
      } finally { brokenGitSpy.mockRestore(); }

      // Untracked bracketed filename must use literal pathspec matching, never matching tracked sibling emails/a.md.
      const trackedSibling = join(gDir, 'emails', 'a.md');
      mkdirSync(dirname(trackedSibling), { recursive: true });
      writeFileSync(trackedSibling, 'sibling');
      gGit('add', 'emails/a.md');
      gGit('commit', '-m', 'track sibling a.md');
      const bracketRel = 'emails/[a].md';
      const bracketPath = join(gDir, bracketRel);
      const bracketSlug = 'emails/bracket-a';
      writeFileSync(bracketPath, md3);
      await importFromContent(engine, bracketSlug, md3, { sourceId, sourcePath: bracketRel, noEmbed: true, content_author: 'connector:google' });
      const pBracket = await previewIdentityBackfill(engine, { sourceId, slugs: [bracketSlug] });
      expect(pBracket.eligible).toBe(1);
      expect(pBracket.items[0]!.file_mode).toBe('google_file');

      // Re-checking git tracking inside the commit lock refuses file_drift if another lock holder untracks the file during retry.
      const t4 = { threadId: 'gdir-untrack-race', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
      const { relPath: rel4, markdown: md4 } = renderThreadPage(t4)!;
      const gPath4 = join(gDir, rel4);
      const slug4 = slugifyPath(rel4);
      mkdirSync(dirname(gPath4), { recursive: true });
      writeFileSync(gPath4, md4);
      gGit('add', rel4);
      gGit('commit', '-m', 'track rel4 before untrack race');
      await importFromContent(engine, slug4, md4, { sourceId, sourcePath: rel4, noEmbed: true, content_author: 'connector:google' });
      const p4 = await previewIdentityBackfill(engine, { sourceId, slugs: [slug4] });
      expect(p4.items[0]!.file_mode).toBe('google_git');
      const headBeforeRace = gGit('rev-parse', 'HEAD');
      const { OperationError } = await import('../src/core/ops/contract.ts');
      const realAcquire = commitPushMod.acquireCommitLock;
      let acquireAttempts = 0;
      const untrackSpy = spyOn(commitPushMod, 'acquireCommitLock').mockImplementation((root: string, waitMs?: number) => {
        acquireAttempts++;
        if (acquireAttempts === 1) {
          gGit('rm', '--cached', '--', rel4);
          throw new OperationError('commit_lock_busy', 'Lock held by another writer', 'Retry once.');
        }
        return realAcquire(root, waitMs);
      });
      let res4: Awaited<ReturnType<typeof applyIdentityBackfill>>;
      try {
        res4 = await applyIdentityBackfill(engine, cfg, { sourceId, slugs: [slug4], expect: p4.preview_hash, retryDelayMs: 1 });
      } finally { untrackSpy.mockRestore(); }
      expect(acquireAttempts).toBe(2);
      expect(res4).toMatchObject({ applied: 0, file_drift: 1 });
      expect(gGit('rev-parse', 'HEAD')).toBe(headBeforeRace);
      expect(gGit('ls-files', '--', rel4)).toBe('');
      expect(readFileSync(gPath4, 'utf8')).not.toContain('speaker_owner: ');
    } finally { rmSync(gDir, { recursive: true, force: true }); }
  }, 60_000);
});

for (const backend of testBackends()) test(`[${backend}] a managed private iMessage day stays off disk even on a bound worktree`, async () => {
  const sourceId = 'default';
  const rel = slug + '.md';
  await managedBrain(async ({ engine, root, ctx }) => {
    const { previewIdentityBackfill, applyIdentityBackfill } = await backfill();
    const preview = await previewIdentityBackfill(engine, { sourceId });
    expect(preview.items).toMatchObject([{ slug, file_mode: 'database' }]);
    expect(await applyIdentityBackfill(engine, ctx.config, { sourceId, expect: preview.preview_hash })).toMatchObject({ applied: 1 });
    expect(existsSync(join(root, rel))).toBe(false);
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug }]))[0]).toMatchObject({ status: 'trusted', marker: me });
    expect(await engine.executeRaw('SELECT state FROM persistence_requests WHERE source_id=$1 AND slug=$2', [sourceId, slug])).toEqual([{ state: 'committed' }]);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: async ({ engine }) => {
    await engine.executeRaw(`UPDATE sources SET config='{"kind":"imessage"}' WHERE id='default'`);
    await importFromContent(engine, slug, markdown, { sourceId, sourcePath: rel, noEmbed: true, content_author: 'connector:imessage' });
  } });
}, 120_000);

for (const backend of testBackends()) test(`[${backend}] managed resume refuses database-only approval once write-through enables a canonical Google file`, async () => {
  const sourceId = 'default';
  const thread = { threadId: 'managed-drift-1', account, messages: [msg(`Alice Example <${account}>`, ['SENT'])] };
  const { relPath, markdown: mailMd } = renderThreadPage(thread)!;
  const gSlug = slugifyPath(relPath);
  await managedBrain(async ({ engine, root, ctx }) => {
    const { previewIdentityBackfill, applyIdentityBackfill } = await backfill();
    const { _resetWriteThroughCacheForTest } = await import('../src/core/write-through.ts');
    await engine.setConfig('sync.write_through', 'false');
    _resetWriteThroughCacheForTest();
    const preview = await previewIdentityBackfill(engine, { sourceId });
    expect(preview.items).toMatchObject([{ slug: gSlug, file_mode: 'database' }]);
    const { saveApprovedSet } = await import('../src/core/persistence/preview-approval.ts');
    await saveApprovedSet(engine, { command: 'identity-backfill', hash: preview.preview_hash }, [preview]);
    await engine.setConfig('sync.write_through', 'true');
    _resetWriteThroughCacheForTest();
    const gFile = join(root, relPath);
    mkdirSync(dirname(gFile), { recursive: true });
    writeFileSync(gFile, mailMd);
    const applied = await applyIdentityBackfill(engine, ctx.config, { sourceId, expect: preview.preview_hash });
    expect(applied).toMatchObject({ applied: 0, file_drift: 1 });
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug: gSlug }]))[0]?.status).toBe('absent');

    // Also verify post-prepare topology drift: prepare while write-through is disabled, then enable write-through before validate/apply.
    await engine.setConfig('sync.write_through', 'false');
    _resetWriteThroughCacheForTest();
    rmSync(gFile, { force: true });
    await saveApprovedSet(engine, { command: 'identity-backfill', hash: preview.preview_hash }, [preview]);
    const { prepareIdentityBackfill, IDENTITY_BACKFILL_INTENT } = await backfill();
    const { maintenancePreflight } = await import('../src/core/persistence/prepared-maintenance.ts');
    const auth = await maintenancePreflight(engine, sourceId);
    const snap = await engine.readPageSnapshot(gSlug, { sourceId });
    const fakeRow = {
      id: '00000000-0000-4000-a000-000000000001',
      source_id: sourceId,
      source_incarnation: preview.source_incarnation,
      slug: gSlug,
      page_id: preview.items[0]!.page_id,
      worktree_id: null,
      authority: auth!.writer,
      intent: { kind: IDENTITY_BACKFILL_INTENT, expected_revision: snap!.revision, preview_hash: preview.preview_hash },
    } as never;
    const prepared = await prepareIdentityBackfill(engine, fakeRow);
    expect(prepared.file).toBeUndefined();
    await engine.setConfig('sync.write_through', 'true');
    _resetWriteThroughCacheForTest();
    writeFileSync(gFile, mailMd);
    expect(prepared.validate).toBeDefined();
    await expect(engine.transaction(tx => prepared.validate!(tx))).rejects.toMatchObject({ code: 'file_database_drift' });
    await expect(engine.transaction(tx => prepared.apply(tx, snap))).rejects.toMatchObject({ code: 'file_database_drift' });
    expect((await readSpeakerOwners(engine, [{ source_id: sourceId, slug: gSlug }]))[0]?.status).toBe('absent');
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: async ({ engine }) => {
    await engine.executeRaw('UPDATE sources SET config=$1::text::jsonb WHERE id=$2', [JSON.stringify({ kind: 'google', g_account: account }), sourceId]);
    await importFromContent(engine, gSlug, mailMd, { sourceId, sourcePath: relPath, noEmbed: true, content_author: 'connector:google' });
  } });
}, 120_000);
