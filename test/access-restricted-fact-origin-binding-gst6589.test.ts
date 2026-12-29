/**
 * GST-6589: facts derived from member-access-restricted pages stay bound to
 * their origin page's restrictions across writable Git, DB-only/mirror-readonly,
 * and managed persistence paths.
 *
 * 1. Protects: when facts are extracted from a page restricted by a folder rule,
 *    exact page rule, or frontmatter readable_by (via runFactsBackstop or
 *    runFactsPipeline with sourceSlug), cross-entity and unattributed facts stay
 *    private and bound to the restricted origin page rather than fanning onto an
 *    open entity page or landing with entity_slug = NULL. A remote brain owner
 *    with access.owner_reads_restricted off (not granted the origin page) cannot
 *    read those facts via recall, entity, or query; turning owner_reads_restricted
 *    on or adding the owner to the origin's readers restores access; non-owner
 *    callers gain no new access; and normal visibility: private pages without
 *    member-access restrictions keep normal owner cross-entity behavior.
 * 2. Fails when: cross-entity or unattributed facts from a restricted page leak
 *    to a remote owner with owner_reads_restricted off, or write restricted prose
 *    onto an open entity markdown file, or when normal private facts stop being
 *    readable to the owner.
 * 3. Real seams: real PGLite and isolated real Postgres (when DATABASE_URL is
 *    set, via test/postgres-unit-arms.txt); real git checkouts, sync, mirror-readonly,
 *    managed persistence coordinator, token minting, OAuth token verification, and
 *    remote MCP dispatch (remote: true). Synthetic fixtures only; LLM/embed stubbed.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatResult } from '../src/core/ai/gateway.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { noGrantFederatedScope } from '../src/core/source-resolver.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { setOwner, setOwnerReadsRestricted } from '../src/core/access/owner.ts';
import { bindCredential } from '../src/core/access/members.ts';
import { applyApproved, getRevision, previewApply, proposeRevision } from '../src/core/access/policy.ts';
import { POLICY_FILE, syncGitPolicy, writeApprovedFile } from '../src/core/access/policy-git.ts';
import { serializePolicyYaml, type FolderRule } from '../src/core/access/folder-rules.ts';
import { performSync } from '../src/commands/sync.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runMirrorMode } from '../src/commands/sources-mirror.ts';
import { checkFactAgainstSaved, runFactsBackstop, runFactsPipeline } from '../src/core/facts/backstop.ts';
import { publishManagedEntityFacts } from '../src/core/facts/managed-fact-write.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { installFaultHook } from '../src/core/persistence/fault-points.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { operationsByName } from '../src/core/operations.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { readsUnscopedOnPurpose } from './helpers/reads-unscoped.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
function vectorFor(text: string): number[] {
  const v = new Array<number>(DIMS).fill(0);
  for (const w of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % DIMS] += 1;
  }
  const n = Math.hypot(...v) || 1;
  return v.map(x => x / n);
}

const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const OWNER = 'owner-example';
const ALICE = 'alice-example';
const BOB = 'bob-example';
const TARGET = 'people/target-example';
const FOLDER_ORIGIN = 'restricted/ops-brief';
const EXACT_ORIGIN = 'notes/exact-ruled';
const DIRECT_ORIGIN = 'notes/direct-alice';
const NORMAL_PRIVATE = 'notes/owner-diary';

const RULES: FolderRule[] = [
  { id: 'restricted-rule', prefix: 'restricted/', readable_by: ['group:admins'] },
  { id: 'exact-rule', prefix: EXACT_ORIGIN, readable_by: ['group:admins'] },
];

type StubFact = { fact: string; kind: string; entity: string | null; confidence: number; notability: string; valid_from: string };

const CANARIES = {
  folderSelf: 'canary6589fself',
  folderCross: 'canary6589fcross',
  folderUnattr: 'canary6589funattr',
  exactSelf: 'canary6589eself',
  exactCross: 'canary6589ecross',
  exactUnattr: 'canary6589eunattr',
  directSelf: 'canary6589dself',
  directCross: 'canary6589dcross',
  directUnattr: 'canary6589dunattr',
  pipeCross: 'canary6589pipecross',
  pipeUnattr: 'canary6589pipeunattr',
  privCross: 'canary6589privcross',
} as const;

const RESTRICTED_CANARIES = [
  CANARIES.folderSelf, CANARIES.folderCross, CANARIES.folderUnattr,
  CANARIES.exactSelf, CANARIES.exactCross, CANARIES.exactUnattr,
  CANARIES.directSelf, CANARIES.directCross, CANARIES.directUnattr,
  CANARIES.pipeCross, CANARIES.pipeUnattr,
] as const;

function stubFacts(facts: StubFact[]): () => number {
  let calls = 0;
  __setChatTransportForTests(async (): Promise<ChatResult> => {
    calls++;
    return {
      text: JSON.stringify({ facts }),
      blocks: [],
      stopReason: 'end',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'test:stub',
      providerId: 'test',
    };
  });
  return () => calls;
}

function pageMd(title: string, type: string, fm: string[], body: string): string {
  return ['---', `type: ${type}`, `title: ${title}`, ...fm, '---', `# ${title}`, '', body].join('\n') + '\n';
}

function makeRepo(root: string): void {
  for (const dir of ['restricted', 'notes', 'people', '.gbrain']) mkdirSync(join(root, dir), { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test User');
  writeFileSync(join(root, POLICY_FILE), serializePolicyYaml(RULES));
  writeFileSync(join(root, `${FOLDER_ORIGIN}.md`), pageMd('Restricted Ops Brief', 'note', ['date: 2026-05-01'], 'Harbor ops brief discussing target-example budget restrictedpagebody. '.repeat(6)));
  writeFileSync(join(root, `${EXACT_ORIGIN}.md`), pageMd('Exact Ruled Note', 'note', ['date: 2026-05-01'], 'Harbor exact page rule note discussing target-example exactpagebody. '.repeat(6)));
  writeFileSync(join(root, `${DIRECT_ORIGIN}.md`), pageMd('Direct Alice Note', 'note', ['date: 2026-05-01', `readable_by: [member:${ALICE}]`], 'Harbor direct note for alice discussing target-example directpagebody. '.repeat(6)));
  writeFileSync(join(root, `${NORMAL_PRIVATE}.md`), pageMd('Owner Private Diary', 'note', ['date: 2026-05-01', 'visibility: private'], 'Harbor private owner diary discussing target-example diarypagebody. '.repeat(6)));
  writeFileSync(join(root, `${TARGET}.md`), pageMd('Target Example', 'person', [], 'Target Example is an open entity profile targetpagebody. '.repeat(4)));
  git(root, 'add', '.');
  git(root, 'commit', '-q', '-m', 'seed');
}

async function seedMembersAndTokens(engine: BrainEngine, sourceId: string): Promise<Record<'owner' | 'alice' | 'bob' | 'unbound', string>> {
  await engine.executeRaw(`INSERT INTO access_members (id) VALUES ($1), ($2), ($3) ON CONFLICT (id) DO NOTHING`, [OWNER, ALICE, BOB]);
  await engine.executeRaw(`INSERT INTO access_groups (id) VALUES ('admins') ON CONFLICT (id) DO NOTHING`);
  await engine.executeRaw(`INSERT INTO access_group_members (group_id, member_id) VALUES ('admins', $1) ON CONFLICT DO NOTHING`, [ALICE]);
  await setOwner(engine, OWNER);
  await setOwnerReadsRestricted(engine, false, { remote: false });
  const tokens = {} as Record<'owner' | 'alice' | 'bob' | 'unbound', string>;
  for (const [label, member] of [['owner', OWNER], ['alice', ALICE], ['bob', BOB], ['unbound', null]] as const) {
    const minted = await mintLegacyToken(engine, {
      name: `${sourceId}-${label}`,
      scopes: ['read'],
      takesHolders: ['world'],
      sourceGrant: [sourceId],
    });
    if (member) await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    else await readsUnscopedOnPurpose(engine, minted.id);
    tokens[label] = minted.token;
  }
  return tokens;
}

async function remoteReadRaw(engine: BrainEngine, sourceId: string, token: string, op: string, params: Record<string, unknown>): Promise<{ text: string; result: string; isError: boolean }> {
  __resetPrivateVisibilityCacheForTests();
  const provider = new GBrainOAuthProvider({
    sql: sqlQueryForEngine(engine),
    transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))),
  });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  const localFederated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
  const out = await dispatchToolCall(engine, op, params, {
    remote: true,
    transport: 'http',
    auth,
    sourceId,
    takesHoldersAllowList: auth.takesHoldersAllowList ?? ['world'],
    ...(localFederated ? { localFederatedSourceIds: localFederated } : {}),
  });
  return { text: out.content.map(c => c.text).join('\n'), result: out.content[0]?.text ?? '', isError: out.isError === true };
}

async function remoteRead(engine: BrainEngine, sourceId: string, token: string, op: string, params: Record<string, unknown>): Promise<string> {
  const res = await remoteReadRaw(engine, sourceId, token, op, params);
  expect(res.isError, `${op} unexpectedly returned error: ${res.text}`).toBe(false);
  return res.text;
}

async function applyGitRules(engine: BrainEngine, sourceId: string, repoDir: string): Promise<void> {
  const prev = await previewApply(engine, sourceId);
  if (prev.plan_hash) {
    const applied = await applyApproved(engine, sourceId, { expect: prev.plan_hash });
    const approved = (await getRevision(engine, sourceId, applied.revision ?? undefined))?.rules ?? [];
    await writeApprovedFile(repoDir, approved, 'approve rules');
    await syncGitPolicy(engine, sourceId, repoDir);
  }
}

async function extractFixtures(engine: BrainEngine, sourceId: string): Promise<void> {
  const cases: Array<{ slug: string; frontmatter: Record<string, unknown>; facts: StubFact[] }> = [
    {
      slug: FOLDER_ORIGIN,
      frontmatter: { date: '2026-05-01' },
      facts: [
        { fact: `Restricted Ops Brief sets harbor Q4 target ${CANARIES.folderSelf}.`, kind: 'fact', entity: FOLDER_ORIGIN, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
        { fact: `Target Example oversees restricted harbor budget ${CANARIES.folderCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
        { fact: `Unattributed restricted harbor note ${CANARIES.folderUnattr}.`, kind: 'fact', entity: null, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
      ],
    },
    {
      slug: EXACT_ORIGIN,
      frontmatter: { date: '2026-05-01' },
      facts: [
        { fact: `Exact Ruled Note sets harbor budget ${CANARIES.exactSelf}.`, kind: 'fact', entity: EXACT_ORIGIN, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
        { fact: `Target Example owns exact-ruled schedule ${CANARIES.exactCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
        { fact: `Unattributed exact-ruled note ${CANARIES.exactUnattr}.`, kind: 'fact', entity: null, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
      ],
    },
    {
      slug: DIRECT_ORIGIN,
      frontmatter: { date: '2026-05-01', readable_by: [`member:${ALICE}`] },
      facts: [
        { fact: `Direct Alice Note logs harbor plan ${CANARIES.directSelf}.`, kind: 'fact', entity: DIRECT_ORIGIN, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
        { fact: `Target Example discussed direct alice harbor plan ${CANARIES.directCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
        { fact: `Unattributed direct alice harbor note ${CANARIES.directUnattr}.`, kind: 'fact', entity: null, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
      ],
    },
    {
      slug: NORMAL_PRIVATE,
      frontmatter: { date: '2026-05-01', visibility: 'private' },
      facts: [
        { fact: `Target Example met owner in harbor diary ${CANARIES.privCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
      ],
    },
  ];
  for (const c of cases) {
    stubFacts(c.facts);
    const r = await runFactsBackstop(
      { slug: c.slug, type: 'note', compiled_truth: 'Harbor synthetic body text exceeding eighty characters for extraction eligibility. '.repeat(3), frontmatter: c.frontmatter },
      { engine, sourceId, sessionId: `sync:${c.slug}`, source: 'sync:import', mode: 'inline' },
    );
    expect(r.mode === 'inline' && r.inserted).toBe(c.facts.length);
  }
  stubFacts([
    { fact: `Target Example pipeline cross fact ${CANARIES.pipeCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
    { fact: `Pipeline unattributed restricted fact ${CANARIES.pipeUnattr}.`, kind: 'fact', entity: null, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
  ]);
  const pr = await runFactsPipeline('Synthetic pipeline turn text from restricted ops brief.', {
    engine,
    sourceId,
    sessionId: 'pipe:restricted',
    source: 'mcp:extract_facts',
    visibility: 'world',
    sourceSlug: `./${FOLDER_ORIGIN.toUpperCase()}.md#line=42`,
    mode: 'inline',
  });
  expect(pr.inserted).toBe(2);
}

async function assertRemoteReadMatrix(engine: BrainEngine, sourceId: string, tokens: Record<'owner' | 'alice' | 'bob' | 'unbound', string>): Promise<void> {
  const readSurface = async (tok: string, expectFolderEntityVisible: boolean) => {
    const okParts = [
      await remoteRead(engine, sourceId, tok, 'recall', { since: '2020-01-01', limit: 50 }),
      await remoteRead(engine, sourceId, tok, 'recall', { entity: TARGET, limit: 50 }),
      await remoteRead(engine, sourceId, tok, 'recall', { entity: FOLDER_ORIGIN, limit: 50 }),
      await remoteRead(engine, sourceId, tok, 'recall', { query: 'harbor restricted budget', limit: 50 }),
      await remoteRead(engine, sourceId, tok, 'entity', { name: TARGET }),
      await remoteRead(engine, sourceId, tok, 'query', { query: 'harbor restricted budget', expand: false, limit: 20 }),
    ];
    const folderEntity = await remoteReadRaw(engine, sourceId, tok, 'entity', { name: FOLDER_ORIGIN });
    if (expectFolderEntityVisible) {
      expect(folderEntity.isError, `entity(${FOLDER_ORIGIN}) unexpectedly failed: ${folderEntity.text}`).toBe(false);
    } else {
      expect(folderEntity.text).not.toContain(CANARIES.folderSelf);
    }
    return [...okParts, folderEntity.text].join('\n');
  };

  // 1. Remote owner with owner_reads_restricted=off (not in group:admins):
  //    denied the restricted pages on get_page, ZERO restricted facts leak on recall/entity/query,
  //    and normal visibility: private cross-entity fact stays readable.
  for (const slug of [FOLDER_ORIGIN, EXACT_ORIGIN, DIRECT_ORIGIN]) {
    const res = await remoteReadRaw(engine, sourceId, tokens.owner, 'get_page', { slug });
    expect(res.text).toContain('not_found');
  }
  const ownerDenied = await readSurface(tokens.owner, false);
  for (const canary of RESTRICTED_CANARIES) expect(ownerDenied).not.toContain(canary);
  expect(await remoteRead(engine, sourceId, tokens.owner, 'recall', { entity: TARGET, limit: 50 })).toContain(CANARIES.privCross);
  expect(await remoteRead(engine, sourceId, tokens.owner, 'entity', { name: TARGET })).toContain(CANARIES.privCross);

  // 2. Non-owner callers (alice in group:admins, bob non-member, unbound): ZERO access expansion.
  for (const who of ['alice', 'bob', 'unbound'] as const) {
    const out = await readSurface(tokens[who], who === 'alice');
    for (const canary of [...RESTRICTED_CANARIES, CANARIES.privCross]) expect(out).not.toContain(canary);
  }

  // 3. Remote owner with owner_reads_restricted=on: every bound restricted fact is readable (nothing dropped).
  await setOwnerReadsRestricted(engine, true, { remote: false });
  try {
    const ownerAllowed = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
    for (const canary of [...RESTRICTED_CANARIES, CANARIES.privCross]) expect(ownerAllowed).toContain(canary);
  } finally {
    await setOwnerReadsRestricted(engine, false, { remote: false });
  }

  // 4. Remote owner granted group:admins (with owner_reads_restricted still off):
  //    reads folder-ruled and exact-ruled facts; direct-alice facts remain hidden.
  await engine.executeRaw(`INSERT INTO access_group_members (group_id, member_id) VALUES ('admins', $1) ON CONFLICT DO NOTHING`, [OWNER]);
  try {
    const ownerAdmin = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
    for (const c of [CANARIES.folderSelf, CANARIES.folderCross, CANARIES.folderUnattr, CANARIES.exactSelf, CANARIES.exactCross, CANARIES.exactUnattr, CANARIES.pipeCross, CANARIES.pipeUnattr, CANARIES.privCross]) {
      expect(ownerAdmin).toContain(c);
    }
    for (const c of [CANARIES.directSelf, CANARIES.directCross, CANARIES.directUnattr]) {
      expect(ownerAdmin).not.toContain(c);
    }
  } finally {
    await engine.executeRaw(`DELETE FROM access_group_members WHERE group_id = 'admins' AND member_id = $1`, [OWNER]);
  }
}

const FORGOTTEN = 'Target Example reserved the synthetic harbor launch in May.';
const NOVEL = 'Target Example plans a fictional winter workshop.';
const TEST_ATTR = { requestId: null, principal: { kind: 'local_cli' as const, id: 'test-fixture' } };
const coordinated = <T>(engine: BrainEngine, sourceId: string, fn: (tx: BrainEngine) => Promise<T>): Promise<T> =>
  engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => fn(tx), TEST_ATTR));

async function originFixture(engine: BrainEngine, dir: string, mode: 'managed' | 'db' | 'git', claims: string[]) {
  const sourceId = `origin-${randomUUID().slice(0, 8)}`;
  const requestId = randomUUID();
  const repo = mode === 'git' ? join(dir, 'repo') : null;
  await engine.executeRaw('INSERT INTO sources (id, name, local_path) VALUES ($1, $1, $2)', [sourceId, repo]);
  if (repo) {
    makeRepo(repo);
    await performSync(engine, { sourceId, repoPath: repo, noPull: true, noEmbed: true, noExtract: true, full: true, concurrency: 1 });
  } else {
    await engine.putPage(DIRECT_ORIGIN, { type: 'note', title: 'Restricted memo', compiled_truth: 'Synthetic restricted memo.',
      frontmatter: { readable_by: [`member:${ALICE}`] } }, { sourceId });
    await engine.putPage(TARGET, { type: 'person', title: 'Target Example', compiled_truth: 'Synthetic profile.' }, { sourceId });
  }
  const page = async () => (await engine.getPage(DIRECT_ORIGIN, { sourceId }))!.compiled_truth;
  const before = await page();
  const active = async () => (await engine.executeRaw<{ fact: string }>(
    'SELECT fact FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [sourceId])).map(r => r.fact);
  const withdraw = () => engine.executeRaw(`INSERT INTO fact_withdrawals(source_id,visibility,subject,fact_hash)
    VALUES($1,'private',$2,gbrain_fact_fingerprint($3)) ON CONFLICT DO NOTHING`, [sourceId, TARGET, FORGOTTEN]);
  const purge = () => engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,actor,reason)
    VALUES($1,'private',$2,gbrain_fact_fingerprint($3),'fixture','regression') ON CONFLICT DO NOTHING`, [sourceId, TARGET, FORGOTTEN]);
  const calls = stubFacts(claims.map(fact => ({ fact, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' })));
  if (mode === 'managed') await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  const extract = () => runFactsPipeline('Synthetic restricted harbor record.', {
    engine, sourceId, requestId, sessionId: 'pipe:original', source: 'mcp:extract_facts', sourceSlug: DIRECT_ORIGIN, remote: false, mode: 'inline',
  });
  return { sourceId, extract, page, before, active, withdraw, purge, calls, file: repo && join(repo, `${DIRECT_ORIGIN}.md`) };
}

async function withOrigin(engine: BrainEngine, mode: 'managed' | 'db' | 'git', claims: string[],
  run: (fixture: Awaited<ReturnType<typeof originFixture>>) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-origin-'));
  try {
    await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => run(await originFixture(engine, dir, mode, claims)));
  } finally {
    installFaultHook(undefined);
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const kind of testBackends()) {
  describe(`GST-6589 restricted fact origin binding (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'test' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(vectorFor) })) as never);
      if (kind === 'postgres') {
        const f = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = f.engine;
        close = f.close;
      } else {
        const pg = new PGLiteEngine();
        await pg.connect({ engine: 'pglite' } as never);
        await pg.initSchema();
        engine = pg;
        close = () => pg.disconnect();
      }
      await engine.setConfig('facts.default_visibility', 'world');
    }, 120_000);

    afterEach(() => {
      __setChatTransportForTests(null);
      _resetWriteThroughCacheForTest();
      __resetPrivateVisibilityCacheForTests();
    });

    afterAll(async () => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      resetGateway();
      await disposePersistenceConsumer(engine);
      await close();
    });

    test('writable git: restricted cross-entity and unattributed facts stay bound to origin page and never touch open target file', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6589-writable-'));
      const sourceId = `w-${kind}`;
      try {
        const repoDir = join(dir, 'repo');
        makeRepo(repoDir);
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}')", [sourceId, repoDir]);
          await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true, full: true, concurrency: 1 });
          await applyGitRules(engine, sourceId, repoDir);
          const tokens = await seedMembersAndTokens(engine, sourceId);

          await extractFixtures(engine, sourceId);

          // Open entity file on disk must hold ZERO restricted canaries (only normal private fact).
          const targetMd = readFileSync(join(repoDir, `${TARGET}.md`), 'utf8');
          for (const canary of RESTRICTED_CANARIES) expect(targetMd).not.toContain(canary);
          expect(targetMd).toContain(CANARIES.privCross);

          // Restricted rows must all be private and bound to their origin page.
          const rows = await engine.executeRaw<{ entity_slug: string | null; source_markdown_slug: string | null; visibility: string; fact: string }>(
            'SELECT entity_slug, source_markdown_slug, visibility, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId]);
          const byCanary = (c: string) => rows.find(r => r.fact.includes(c));
          for (const c of [CANARIES.folderSelf, CANARIES.folderCross, CANARIES.folderUnattr, CANARIES.pipeCross, CANARIES.pipeUnattr]) {
            expect(byCanary(c)).toMatchObject({ entity_slug: FOLDER_ORIGIN, source_markdown_slug: FOLDER_ORIGIN, visibility: 'private' });
          }
          for (const c of [CANARIES.exactSelf, CANARIES.exactCross, CANARIES.exactUnattr]) {
            expect(byCanary(c)).toMatchObject({ entity_slug: EXACT_ORIGIN, source_markdown_slug: EXACT_ORIGIN, visibility: 'private' });
          }
          for (const c of [CANARIES.directSelf, CANARIES.directCross, CANARIES.directUnattr]) {
            expect(byCanary(c)).toMatchObject({ entity_slug: DIRECT_ORIGIN, source_markdown_slug: DIRECT_ORIGIN, visibility: 'private' });
          }
          expect(byCanary(CANARIES.privCross)).toMatchObject({ entity_slug: TARGET, source_markdown_slug: TARGET, visibility: 'private' });

          await assertRemoteReadMatrix(engine, sourceId, tokens);

          // Soft-deleted restricted origin keeps entity_slug bound in DB-only without resurrecting its file
          // on disk, and stays hidden from remote owner when owner_reads_restricted is off.
          const deletedSlug = 'restricted/deleted-brief';
          const deletedCanary = 'canary6589deleted';
          await engine.putPage(deletedSlug, { type: 'note', title: 'Deleted Brief', compiled_truth: 'Deleted brief text.', timeline: '', frontmatter: {} }, { sourceId });
          await engine.executeRaw('UPDATE pages SET deleted_at = NOW() WHERE source_id = $1 AND slug = $2', [sourceId, deletedSlug]);
          stubFacts([{ fact: `Target Example deleted brief secret ${deletedCanary}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
          const dr = await runFactsPipeline('Synthetic turn from soft-deleted restricted brief.', {
            engine, sourceId, sessionId: 'pipe:deleted', source: 'mcp:extract_facts', visibility: 'world', sourceSlug: deletedSlug, mode: 'inline',
          });
          expect(dr.inserted).toBe(1);
          expect(existsSync(join(repoDir, `${deletedSlug}.md`))).toBe(false);
          const delRow = (await engine.executeRaw<{ entity_slug: string | null; source_markdown_slug: string | null; visibility: string }>(
            'SELECT entity_slug, source_markdown_slug, visibility FROM facts WHERE source_id = $1 AND fact LIKE $2', [sourceId, `%${deletedCanary}%`]))[0];
          expect(delRow).toMatchObject({ entity_slug: deletedSlug, source_markdown_slug: null, visibility: 'private' });
          expect(await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 })).not.toContain(deletedCanary);

          // Non-existent restricted origin preserves origin attribution in DB-only without stub-creating a file
          // and never fans onto the open target entity page.
          const unindexedSlug = 'restricted/unindexed-brief';
          const unindexedCanary = 'canary6589unindexed';
          stubFacts([{ fact: `Target Example unindexed brief note ${unindexedCanary}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
          const ur = await runFactsPipeline('Synthetic turn from unindexed restricted path.', {
            engine, sourceId, sessionId: 'pipe:unindexed', source: 'mcp:extract_facts', visibility: 'world', sourceSlug: `${unindexedSlug}.md`, mode: 'inline',
          });
          expect(ur.inserted).toBe(1);
          expect(existsSync(join(repoDir, `${unindexedSlug}.md`))).toBe(false);
          expect(readFileSync(join(repoDir, `${TARGET}.md`), 'utf8')).not.toContain(unindexedCanary);
          const unindexedRow = (await engine.executeRaw<{ entity_slug: string | null; source_markdown_slug: string | null; visibility: string }>(
            'SELECT entity_slug, source_markdown_slug, visibility FROM facts WHERE source_id = $1 AND fact LIKE $2', [sourceId, `%${unindexedCanary}%`]))[0];
          expect(unindexedRow).toMatchObject({ entity_slug: unindexedSlug, source_markdown_slug: null, visibility: 'private' });

          // Withdrawn claim previously forgotten on the original open target entity must not resurrect on re-extraction.
          const withdrawnClaim = 'Target Example withdrawn restricted secret canary6589withdrawn.';
          const prior = await engine.insertFact({ fact: withdrawnClaim, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'sync:import' }, { source_id: sourceId });
          await recordFactWithdrawal(engine, prior.id, sourceId);
          stubFacts([{ fact: withdrawnClaim, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
          const wr = await runFactsBackstop(
            { slug: FOLDER_ORIGIN, type: 'note', compiled_truth: 'Harbor synthetic body text exceeding eighty characters for withdrawn recheck. '.repeat(3), frontmatter: { date: '2026-05-01' } },
            { engine, sourceId, sessionId: `sync:${FOLDER_ORIGIN}:withdrawn`, source: 'sync:import', mode: 'inline' },
          );
          expect(wr.mode === 'inline' && wr.inserted).toBe(0);
          expect(wr.mode === 'inline' && wr.withdrawn_skipped).toBe(1);
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    test('mirror-readonly / DB-only: restricted facts stay bound to origin entity_slug with untouched mirror checkout', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6589-mirror-'));
      const sourceId = `m-${kind}`;
      try {
        const repoDir = join(dir, 'repo');
        makeRepo(repoDir);
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          await engine.executeRaw("INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, '{}')", [sourceId, repoDir]);
          await performSync(engine, { sourceId, repoPath: repoDir, noPull: true, noEmbed: true, noExtract: true, full: true, concurrency: 1 });
          await applyGitRules(engine, sourceId, repoDir);
          git(repoDir, 'add', '.');
          if (git(repoDir, 'status', '--porcelain')) git(repoDir, 'commit', '-q', '-m', 'rules');
          await runMirrorMode(engine, [sourceId], true);
          _resetWriteThroughCacheForTest();
          const tokens = await seedMembersAndTokens(engine, sourceId);

          await extractFixtures(engine, sourceId);

          expect(git(repoDir, 'status', '--porcelain')).toBe('');

          const rows = await engine.executeRaw<{ entity_slug: string | null; source_markdown_slug: string | null; visibility: string; fact: string }>(
            'SELECT entity_slug, source_markdown_slug, visibility, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId]);
          const byCanary = (c: string) => rows.find(r => r.fact.includes(c));
          for (const c of [CANARIES.folderSelf, CANARIES.folderCross, CANARIES.folderUnattr, CANARIES.pipeCross, CANARIES.pipeUnattr]) {
            expect(byCanary(c)).toMatchObject({ entity_slug: FOLDER_ORIGIN, source_markdown_slug: null, visibility: 'private' });
          }
          for (const c of [CANARIES.exactSelf, CANARIES.exactCross, CANARIES.exactUnattr]) {
            expect(byCanary(c)).toMatchObject({ entity_slug: EXACT_ORIGIN, source_markdown_slug: null, visibility: 'private' });
          }
          for (const c of [CANARIES.directSelf, CANARIES.directCross, CANARIES.directUnattr]) {
            expect(byCanary(c)).toMatchObject({ entity_slug: DIRECT_ORIGIN, source_markdown_slug: null, visibility: 'private' });
          }
          expect(byCanary(CANARIES.privCross)).toMatchObject({ entity_slug: TARGET, source_markdown_slug: null, visibility: 'private' });

          await assertRemoteReadMatrix(engine, sourceId, tokens);
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    test('managed mode: restricted facts publish onto the restricted origin page rather than open target or memory/unattributed', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6589-managed-'));
      const sourceId = `mg-${kind}`;
      try {
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
          const restrictedBody = 'Harbor restricted ops brief body over eighty characters for managed backstop. '.repeat(3);
          const diaryBody = 'Harbor owner private diary body over eighty characters for managed backstop. '.repeat(3);
          await engine.putPage(FOLDER_ORIGIN, { type: 'note', title: 'Restricted Ops Brief', compiled_truth: restrictedBody, timeline: '', frontmatter: { date: '2026-05-01' } }, { sourceId });
          await engine.putPage(DIRECT_ORIGIN, { type: 'note', title: 'Direct Alice Note', compiled_truth: 'Harbor direct note.', timeline: '', frontmatter: { date: '2026-05-01', readable_by: [`member:${ALICE}`] } }, { sourceId });
          await engine.putPage(NORMAL_PRIVATE, { type: 'note', title: 'Owner Private Diary', compiled_truth: diaryBody, timeline: '', frontmatter: { date: '2026-05-01', visibility: 'private' } }, { sourceId });
          await engine.putPage(TARGET, { type: 'person', title: 'Target Example', compiled_truth: 'Target profile.', timeline: '', frontmatter: {} }, { sourceId });
          await proposeRevision(engine, sourceId, [{ id: 'restricted-rule', prefix: 'restricted/', readable_by: ['group:admins'] }], { origin: 'cli', store: 'database' });
          const tokens = await seedMembersAndTokens(engine, sourceId);
          const managedWithdrawn = 'Managed withdrawn restricted claim canary6589managedwithdrawn.';
          const priorManaged = await engine.insertFact({ fact: managedWithdrawn, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'sync:import' }, { source_id: sourceId });
          await recordFactWithdrawal(engine, priorManaged.id, sourceId);

          const opCtx = {
            engine,
            config: { engine: engine.kind },
            remote: false as const,
            sourceId,
            dryRun: false,
            logger: { info() {}, warn() {}, error() {} },
          } as unknown as OperationContext;
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          try {
            stubFacts([
              { fact: `Managed cross-entity restricted fact ${CANARIES.folderCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
              { fact: `Managed unattributed restricted fact ${CANARIES.folderUnattr}.`, kind: 'fact', entity: null, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
            ]);
            const r1 = await runFactsBackstop(
              { slug: FOLDER_ORIGIN, type: 'note', compiled_truth: restrictedBody, frontmatter: { date: '2026-05-01' } },
              { engine, operationContext: opCtx, sourceId, sessionId: `sync:${FOLDER_ORIGIN}`, source: 'sync:import', mode: 'inline' },
            );
            expect(r1.mode === 'inline' && r1.inserted).toBe(2);

            stubFacts([
              { fact: `Managed normal private cross fact ${CANARIES.privCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
            ]);
            const r2 = await runFactsBackstop(
              { slug: NORMAL_PRIVATE, type: 'note', compiled_truth: diaryBody, frontmatter: { date: '2026-05-01', visibility: 'private' } },
              { engine, operationContext: opCtx, sourceId, sessionId: `sync:${NORMAL_PRIVATE}`, source: 'sync:import', mode: 'inline' },
            );
            expect(r2.mode === 'inline' && r2.inserted).toBe(1);

            // Managed non-live restricted origin fails closed instead of fuzzy-matching or falling back to memory/unattributed.
            stubFacts([{ fact: 'Managed non-live restricted fact canary6589managedmissing.', kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
            await expect(runFactsPipeline('Turn from nonexistent restricted origin.', {
              engine, operationContext: opCtx, sourceId, sessionId: 'pipe:managed-missing', source: 'mcp:extract_facts', visibility: 'world', sourceSlug: 'restricted/nonexistent-brief', mode: 'inline',
            })).rejects.toThrow(/restricted origin/);

            // Managed withdrawn claim previously forgotten on open target entity must not resurrect on restricted origin.
            stubFacts([{ fact: managedWithdrawn, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
            const r3 = await runFactsPipeline('Turn repeating forgotten claim.', {
              engine, operationContext: opCtx, sourceId, sessionId: 'pipe:managed-withdrawn', source: 'mcp:extract_facts', visibility: 'world', sourceSlug: FOLDER_ORIGIN, mode: 'inline',
            });
            expect(r3.inserted).toBe(0);
            expect(r3.withdrawn_skipped).toBe(1);
          } finally {
            await disposePersistenceConsumer(engine);
            await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          }

          const rows = await engine.executeRaw<{ entity_slug: string | null; visibility: string; fact: string }>(
            'SELECT entity_slug, visibility, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId]);
          const byCanary = (c: string) => rows.find(r => r.fact.includes(c));
          expect(byCanary(CANARIES.folderCross)).toMatchObject({ entity_slug: FOLDER_ORIGIN, visibility: 'private' });
          expect(byCanary(CANARIES.folderUnattr)).toMatchObject({ entity_slug: FOLDER_ORIGIN, visibility: 'private' });
          expect(byCanary(CANARIES.privCross)).toMatchObject({ entity_slug: TARGET, visibility: 'private' });

          const ownerDenied = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
          expect(ownerDenied).not.toContain(CANARIES.folderCross);
          expect(ownerDenied).not.toContain(CANARIES.folderUnattr);
          expect(ownerDenied).toContain(CANARIES.privCross);

          await setOwnerReadsRestricted(engine, true, { remote: false });
          try {
            const ownerAllowed = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
            expect(ownerAllowed).toContain(CANARIES.folderCross);
            expect(ownerAllowed).toContain(CANARIES.folderUnattr);
          } finally {
            await setOwnerReadsRestricted(engine, false, { remote: false });
          }
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    for (const siblings of [[], [NOVEL]]) {
      test(`original subject: managed ${siblings.length ? 'mixed' : 'all-skipped'} withdrawal replays both receipts`, async () => {
        await withOrigin(engine, 'managed', [FORGOTTEN, ...siblings], async s => {
          await s.withdraw();
          const first = await s.extract();
          expect(first).toMatchObject({ inserted: siblings.length, duplicate: 0, withdrawn_skipped: 1 });
          expect(await s.extract()).toEqual(first);
          expect(s.calls()).toBe(1);
          expect(await s.active()).toEqual(siblings);
          expect(await s.page()).not.toContain(FORGOTTEN);
          if (siblings.length) expect(await s.page()).toContain(NOVEL);
          else expect(await s.page()).toBe(s.before);
          const receipts = await engine.executeRaw(`SELECT slug,state,outcome->>'kind' AS kind,
            (outcome->>'withdrawn_skipped')::int AS skipped,(outcome->>'inserted')::int AS inserted
            FROM persistence_requests WHERE source_id=$1 AND operation='extract_facts' ORDER BY sequence`, [s.sourceId]);
          expect(receipts).toEqual([
            { slug: DIRECT_ORIGIN, state: 'committed', kind: 'managed_facts_entity', skipped: 1, inserted: siblings.length },
            { slug: '__managed_facts_complete__', state: 'committed', kind: 'managed_facts_complete', skipped: 1, inserted: siblings.length },
          ]);
        });
      }, 120_000);
    }

    test('original subject: managed purged claim is left out and the rest of the group is saved', async () => {
      await withOrigin(engine, 'managed', [NOVEL, FORGOTTEN], async s => {
        await s.purge();
        expect(await s.extract()).toMatchObject({ inserted: 1, duplicate: 0, withdrawn_skipped: 1 });
        expect(await s.active()).toEqual([NOVEL]);
        expect(await s.page()).toContain(NOVEL);
        expect(await s.page()).not.toContain(FORGOTTEN);
      });
    }, 120_000);

    for (const scenario of ['late purge', 'late withdrawal'] as const) {
      test(`original subject: managed ${scenario} refuses the entire group`, async () => {
        await withOrigin(engine, 'managed', [NOVEL, FORGOTTEN], async s => {
          installFaultHook(async (point, detail) => {
            if (point !== 'consumer:prepared' || detail.operation !== 'extract_facts' || detail.sourceId !== s.sourceId) return;
            await (scenario === 'late purge' ? s.purge() : s.withdraw());
          });
          const withdrawal = scenario === 'late withdrawal';
          await expect(s.extract()).rejects.toMatchObject({ code: withdrawal ? 'revision_conflict' : 'purged_content' });
          expect(await s.active()).toEqual([]);
          expect(await s.page()).toBe(s.before);
          if (withdrawal) {
            const [row] = await engine.executeRaw(`SELECT error_detail FROM persistence_requests
              WHERE source_id=$1 AND operation='extract_facts' AND slug=$2`, [s.sourceId, DIRECT_ORIGIN]);
            expect(row.error_detail).toMatchObject({ withdrawn: { subject: TARGET, visibility: 'private' } });
          }
        });
      }, 120_000);
    }

    for (const [mode, siblings] of [['db', []], ['git', []], ['git', [NOVEL]]] as const) {
      test(`original subject: ${mode} rechecks a withdrawal at the publication transaction with ${siblings.length} sibling(s)`, async () => {
        await withOrigin(engine, mode, [FORGOTTEN, ...siblings], async s => {
          // Seed prior at world visibility so Phase 1 private original-subject dedup does not drop FORGOTTEN
          // before publication, then withdraw it (any-visibility tombstone) right before the publication tx.
          const prior = await engine.insertFact({ fact: FORGOTTEN, entity_slug: TARGET, kind: 'fact', visibility: 'world', source: 'fixture' }, { source_id: s.sourceId });
          const fileBefore = s.file ? readFileSync(s.file, 'utf8') : '';
          const transaction = engine.transaction;
          const candidates = engine.findCandidateDuplicates;
          let checked = false, withdrew = false;
          engine.findCandidateDuplicates = async function (this: BrainEngine, ...args) {
            const rows = await candidates.apply(this, args);
            checked = true;
            return rows;
          };
          engine.transaction = async function (this: BrainEngine, fn, opts) {
            if (this === engine && (s.file ? existsSync(`${s.file}.tmp`) : checked)) {
              engine.transaction = transaction;
              withdrew = true;
              expect((await recordFactWithdrawal(engine, prior.id, s.sourceId, false, { semanticReview: false })).withdrawn).toBe(true);
            }
            return transaction.bind(this)(fn, opts);
          };
          try {
            const result = await s.extract();
            expect(withdrew).toBe(true);
            expect(result).toMatchObject({ inserted: siblings.length, duplicate: 0, withdrawn_skipped: 1, entity_slugs: siblings.length ? [DIRECT_ORIGIN] : [] });
            expect(result.fact_ids).toHaveLength(siblings.length);
            expect(await s.active()).toEqual([...siblings]);
            expect(await s.page()).not.toContain(FORGOTTEN);
            if (!siblings.length) expect(await s.page()).toBe(s.before);
            if (s.file) {
              const body = readFileSync(s.file, 'utf8');
              expect(body).not.toContain(FORGOTTEN);
              if (siblings.length) expect(body).toContain(NOVEL);
              else expect(body).toBe(fileBefore);
              expect(existsSync(`${s.file}.tmp`)).toBe(false);
            }
          } finally {
            engine.transaction = transaction;
            engine.findCandidateDuplicates = candidates;
          }
        });
      }, 120_000);
    }

    test('segmented page: runSegmentedPipeline binds restricted cross-entity and unattributed facts to the restricted origin', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-gst6589-segmented-'));
      const sourceId = `seg-${kind}`;
      const segSlug = 'notes/segmented-alice';
      const segCross = 'canary6589segcross';
      const segUnattr = 'canary6589segunattr';
      try {
        await withEnv({ GBRAIN_HOME: join(dir, 'home') }, async () => {
          await engine.setConfig('pages.segmented_storage', 'on');
          await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
          await engine.putPage(TARGET, { type: 'person', title: 'Target Example', compiled_truth: 'Target profile.', timeline: '', frontmatter: {} }, { sourceId });
          const filler = 'Harbor segmented synthetic note line discussing target-example milestones.\n'.repeat(16_000);
          const md = `---\ntype: note\ntitle: Segmented Alice Note\ndate: 2026-05-01\nreadable_by: [member:${ALICE}]\n---\n\n# Segmented Alice Note\n\n${filler}`;
          await importFromContent(engine, segSlug, md, { sourceId, noEmbed: true });
          const [segRow] = await engine.executeRaw<{ id: number; body_storage: string }>(
            'SELECT id, body_storage FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, segSlug]);
          expect(segRow?.body_storage).toBe('segmented');

          const tokens = await seedMembersAndTokens(engine, sourceId);
          let emitted = false;
          __setChatTransportForTests(async (): Promise<ChatResult> => {
            const facts: StubFact[] = emitted ? [] : [
              { fact: `Target Example segmented restricted cross fact ${segCross}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
              { fact: `Segmented restricted unattributed fact ${segUnattr}.`, kind: 'fact', entity: null, confidence: 1, notability: 'high', valid_from: '2026-05-01' },
            ];
            emitted = true;
            return {
              text: JSON.stringify({ facts }),
              blocks: [],
              stopReason: 'end',
              usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 },
              model: 'test:stub',
              providerId: 'test',
            };
          });

          const r = await runFactsBackstop(
            { slug: segSlug, type: 'note', compiled_truth: filler.slice(0, 4096), frontmatter: { date: '2026-05-01', readable_by: [`member:${ALICE}`] }, segmentedPageId: Number(segRow!.id) },
            { engine, sourceId, sessionId: `sync:${segSlug}`, source: 'sync:import', mode: 'inline' },
          );
          expect(r.mode === 'inline' && r.inserted).toBe(2);

          const rows = await engine.executeRaw<{ entity_slug: string | null; visibility: string; fact: string }>(
            'SELECT entity_slug, visibility, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId]);
          expect(rows.find(row => row.fact.includes(segCross))).toMatchObject({ entity_slug: segSlug, visibility: 'private' });
          expect(rows.find(row => row.fact.includes(segUnattr))).toMatchObject({ entity_slug: segSlug, visibility: 'private' });

          const ownerDenied = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
          expect(ownerDenied).not.toContain(segCross);
          expect(ownerDenied).not.toContain(segUnattr);

          await setOwnerReadsRestricted(engine, true, { remote: false });
          try {
            const ownerAllowed = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
            expect(ownerAllowed).toContain(segCross);
            expect(ownerAllowed).toContain(segUnattr);
          } finally {
            await setOwnerReadsRestricted(engine, false, { remote: false });
          }
        });
      } finally {
        await engine.setConfig('pages.segmented_storage', 'off');
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    test('raw-only rule (covers_derived: false): extracted facts stay on target entity unless the page has readable_by or a covering rule', async () => {
      const sourceId = `rawonly-${kind}-${randomUUID().slice(0, 8)}`;
      const rawSlug = 'transcripts/raw-note';
      const rdrSlug = 'transcripts/rdr-note';
      const covSlug = 'transcripts/vault/cov-note';
      const rawCanary = 'canary6589rawonlyopen';
      const rdrCanary = 'canary6589rawonlyrdr';
      const covCanary = 'canary6589rawonlycov';
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [sourceId]);
      const priorVis = await engine.getConfig('facts.default_visibility');
      await engine.setConfig('facts.default_visibility', 'world');
      try {
        await engine.putPage(TARGET, { type: 'person', title: 'Target Example', compiled_truth: 'Target profile.', timeline: '', frontmatter: {} }, { sourceId });
        await engine.putPage(rawSlug, { type: 'note', title: 'Raw Transcript', compiled_truth: 'Transcript text.', timeline: '', frontmatter: {} }, { sourceId });
        await engine.putPage(rdrSlug, { type: 'note', title: 'Reader Transcript', compiled_truth: 'Reader text.', timeline: '', frontmatter: { readable_by: [`member:${ALICE}`] } }, { sourceId });
        await engine.putPage(covSlug, { type: 'note', title: 'Covered Transcript', compiled_truth: 'Covered text.', timeline: '', frontmatter: {} }, { sourceId });

        const rawOnlyRules: FolderRule[] = [
          { id: 'transcripts', prefix: 'transcripts/', readable_by: [`member:${ALICE}`], covers_derived: false },
          { id: 'vault', prefix: 'transcripts/vault/', readable_by: [`member:${ALICE}`] },
        ];
        await proposeRevision(engine, sourceId, rawOnlyRules, { origin: 'cli', store: 'database' });

        const tokens = await seedMembersAndTokens(engine, sourceId);

        stubFacts([{ fact: `Target Example raw-only shareable fact ${rawCanary}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
        const rawRes = await runFactsPipeline(`Raw transcript note about Target Example (${rawCanary}).`, { engine, sourceId, sessionId: null, sourceSlug: rawSlug, source: 'mcp:extract_facts' });
        expect(rawRes.inserted).toBe(1);

        stubFacts([{ fact: `Target Example reader-restricted fact ${rdrCanary}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
        const rdrRes = await runFactsPipeline(`Reader transcript note about Target Example (${rdrCanary}).`, { engine, sourceId, sessionId: null, sourceSlug: rdrSlug, source: 'mcp:extract_facts' });
        expect(rdrRes.inserted).toBe(1);

        stubFacts([{ fact: `Target Example overlapping covering-rule fact ${covCanary}.`, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
        const covRes = await runFactsPipeline(`Covered transcript note about Target Example (${covCanary}).`, { engine, sourceId, sessionId: null, sourceSlug: covSlug, source: 'mcp:extract_facts' });
        expect(covRes.inserted).toBe(1);

        const rows = await engine.executeRaw<{ entity_slug: string | null; visibility: string; fact: string }>(
          'SELECT entity_slug, visibility, fact FROM facts WHERE source_id = $1 AND expired_at IS NULL', [sourceId]);
        expect(rows.find(r => r.fact.includes(rawCanary))).toMatchObject({ entity_slug: TARGET, visibility: 'world' });
        expect(rows.find(r => r.fact.includes(rdrCanary))).toMatchObject({ entity_slug: rdrSlug, visibility: 'private' });
        expect(rows.find(r => r.fact.includes(covCanary))).toMatchObject({ entity_slug: covSlug, visibility: 'private' });

        const ownerRead = await remoteRead(engine, sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 });
        expect(ownerRead).toContain(rawCanary);
        expect(ownerRead).not.toContain(rdrCanary);
        expect(ownerRead).not.toContain(covCanary);
      } finally {
        if (priorVis === null) await engine.executeRaw("DELETE FROM config WHERE key = 'facts.default_visibility'");
        else await engine.setConfig('facts.default_visibility', priorVis);
      }
    }, 120_000);

    for (const mode of ['db', 'git', 'managed'] as const) {
      test(`original subject dedup (${mode}): drops duplicate on unrestricted target, honors after-publication forget, reads, re-extraction, and managed replay`, async () => {
        const CLAIM = 'Target Example authorized harbor reserve 6589a.';
        await withOrigin(engine, mode, [CLAIM], async s => {
          const prior = await coordinated(engine, s.sourceId, tx => tx.insertFact(
            { fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture', valid_from: new Date('2026-05-01T00:00:00Z') },
            { source_id: s.sourceId },
          ));
          const tokens = await seedMembersAndTokens(engine, s.sourceId);
          const fileBefore = s.file ? readFileSync(s.file, 'utf8') : '';

          const first = await s.extract();
          expect(first).toMatchObject({ inserted: 0, duplicate: 1, superseded: 0, fact_ids: [prior.id] });
          if (mode === 'managed') {
            expect(await s.extract()).toEqual(first);
            expect(s.calls()).toBe(1);
            const receipts = await engine.executeRaw<{ slug: string; state: string; kind: string; inserted: number; duplicate: number }>(
              `SELECT slug, state, outcome->>'kind' AS kind, (outcome->>'inserted')::int AS inserted, (outcome->>'duplicate')::int AS duplicate
               FROM persistence_requests WHERE source_id=$1 AND operation='extract_facts' ORDER BY sequence`,
              [s.sourceId],
            );
            expect(receipts).toEqual([
              { slug: DIRECT_ORIGIN, state: 'committed', kind: 'managed_facts_entity', inserted: 0, duplicate: 1 },
              { slug: '__managed_facts_complete__', state: 'committed', kind: 'managed_facts_complete', inserted: 0, duplicate: 1 },
            ]);
          }
          expect(await s.page()).toBe(s.before);
          if (s.file) expect(readFileSync(s.file, 'utf8')).toBe(fileBefore);

          // Exactly one live row remains — the original row on TARGET (never duplicated onto DIRECT_ORIGIN).
          const liveBeforeForget = await engine.executeRaw<{ id: number | bigint; entity_slug: string | null; expired_at: unknown; superseded_by: unknown }>(
            'SELECT id, entity_slug, expired_at, superseded_by FROM facts WHERE source_id=$1 ORDER BY id', [s.sourceId]);
          expect(liveBeforeForget).toHaveLength(1);
          expect({ ...liveBeforeForget[0], id: Number(liveBeforeForget[0].id) }).toMatchObject({ id: prior.id, entity_slug: TARGET, expired_at: null, superseded_by: null });

          // Subject-scoped forget on TARGET retires the sole live row — nothing survives on DIRECT_ORIGIN.
          if (mode === 'managed') {
            const ctx: OperationContext = { engine, sourceId: s.sourceId, remote: false, dryRun: false, config: { engine: kind, embedding_disabled: true } as never, logger: { info() {}, warn() {}, error() {} } as never };
            const forgotRes = await operationsByName.forget.handler(ctx, { fact_id: prior.id, reason: 'Synthetic post-dedup withdrawal.' });
            expect((forgotRes as { expired?: boolean }).expired).toBe(true);
          } else {
            const forgot = await recordFactWithdrawal(engine, prior.id, s.sourceId, false, { semanticReview: false });
            expect(forgot.withdrawn).toBe(true);
          }
          expect(await s.active()).toEqual([]);

          // Ordinary authorized reads (owner with owner_reads_restricted off/on, and alice) return zero matches.
          expect(await remoteRead(engine, s.sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 })).not.toContain('6589a');
          expect(await remoteRead(engine, s.sourceId, tokens.alice, 'recall', { since: '2020-01-01', limit: 50 })).not.toContain('6589a');
          await setOwnerReadsRestricted(engine, true, { remote: false });
          try {
            expect(await remoteRead(engine, s.sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 })).not.toContain('6589a');
          } finally {
            await setOwnerReadsRestricted(engine, false, { remote: false });
          }

          // Re-extraction after forget skips via original-subject withdrawal (zero resurrection).
          stubFacts([{ fact: CLAIM, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
          const reExtracted = await runFactsPipeline('Re-extracted restricted harbor record.', {
            engine, sourceId: s.sourceId, requestId: randomUUID(), sessionId: 'pipe:reextract', source: 'mcp:extract_facts',
            sourceSlug: DIRECT_ORIGIN, remote: false, mode: 'inline',
          });
          expect(reExtracted).toMatchObject({ inserted: 0, duplicate: 0, withdrawn_skipped: 1 });
          expect(await s.active()).toEqual([]);
        });
      }, 120_000);
    }

    test('original subject dedup: enforces source, entity, visibility, and attribution boundaries (no global text match)', async () => {
      const CLAIM = 'Approved quarterly harbor milestone 6589b.';
      await withOrigin(engine, 'db', [CLAIM], async s => {
        const otherSource = `other-${randomUUID().slice(0, 8)}`;
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1)', [otherSource]);
        await engine.putPage('people/bob-example', { type: 'person', title: 'Bob Example', compiled_truth: 'Bob profile.' }, { sourceId: s.sourceId });
        await engine.putPage(TARGET, { type: 'person', title: 'Target Example', compiled_truth: 'Target profile.' }, { sourceId: otherSource });

        // 1. Same text on a DIFFERENT entity (people/bob-example) in same source — must NOT match.
        const bobRow = await engine.insertFact({ fact: CLAIM, entity_slug: 'people/bob-example', kind: 'fact', visibility: 'private', source: 'fixture' }, { source_id: s.sourceId });
        // 2. Same text + same TARGET in a DIFFERENT source — must NOT match.
        await engine.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture' }, { source_id: otherSource });
        // 3. Same text + same TARGET + same source at DIFFERENT visibility (world) — must NOT match private bound extraction.
        const worldRow = await engine.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'world', source: 'fixture' }, { source_id: s.sourceId });
        // 4. Same text + same TARGET + same source + private, but INCOMPATIBLE attributed_to ('assistant' vs 'other') — must NOT match.
        const attrRow = await engine.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture', attributed_to: 'assistant' }, { source_id: s.sourceId });

        stubFacts([{ fact: CLAIM, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01', attributed_to: 'other' } as StubFact & { attributed_to: 'other' }]);
        const res = await runFactsPipeline('Restricted turn with distinct speaker.', {
          engine, sourceId: s.sourceId, sessionId: 'pipe:boundaries', source: 'mcp:extract_facts', sourceSlug: DIRECT_ORIGIN, remote: false, mode: 'inline',
        });
        expect(res.inserted).toBe(1);
        expect(res.duplicate).toBe(0);
        expect(res.fact_ids).toHaveLength(1);
        expect([bobRow.id, worldRow.id, attrRow.id]).not.toContain(res.fact_ids[0]);

        // Independent records stay independent when bobRow is forgotten.
        await recordFactWithdrawal(engine, bobRow.id, s.sourceId, false, { semanticReview: false });
        const remaining = await engine.executeRaw<{ id: number | bigint; entity_slug: string | null }>(
          'SELECT id, entity_slug FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [s.sourceId]);
        expect(remaining.map(r => Number(r.id))).toContain(res.fact_ids[0]);
      });
    }, 120_000);

    test('original subject dedup: never merges across restricted origins or restricted markdown provenance', async () => {
      const CLAIM_RESTRICTED_TARGET = 'Cross-restricted secret schedule 6589c.';
      const CLAIM_RESTRICTED_PROV = 'Legacy restricted-provenance claim 6589d.';
      await withOrigin(engine, 'db', [], async s => {
        const secondRestricted = 'notes/direct-bob';
        await engine.putPage(secondRestricted, {
          type: 'note', title: 'Direct Bob Note', compiled_truth: 'Restricted to Bob.',
          frontmatter: { readable_by: [`member:${BOB}`] },
        }, { sourceId: s.sourceId });

        // 1. Live private fact on a DIFFERENT restricted page (notes/direct-bob) must never dedup extraction from notes/direct-alice.
        const bobSecret = await engine.insertFact(
          { fact: CLAIM_RESTRICTED_TARGET, entity_slug: secondRestricted, kind: 'fact', visibility: 'private', source: 'fixture' },
          { source_id: s.sourceId },
        );
        stubFacts([{ fact: CLAIM_RESTRICTED_TARGET, kind: 'fact', entity: secondRestricted, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
        const r1 = await runFactsPipeline('Restricted alice turn naming direct-bob.', {
          engine, sourceId: s.sourceId, sessionId: 'pipe:cross-restricted', source: 'mcp:extract_facts', sourceSlug: DIRECT_ORIGIN, remote: false, mode: 'inline',
        });
        expect(r1.inserted).toBe(1);
        expect(r1.duplicate).toBe(0);
        expect(r1.fact_ids[0]).not.toBe(bobSecret.id);

        // 2. Live private fact on open TARGET whose source_markdown_slug is restricted (notes/direct-bob) must never merge.
        const legacyProv = await engine.insertFacts([{
          fact: CLAIM_RESTRICTED_PROV, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture',
          row_num: 1, source_markdown_slug: secondRestricted,
        }], { source_id: s.sourceId });
        stubFacts([{ fact: CLAIM_RESTRICTED_PROV, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
        const r2 = await runFactsPipeline('Restricted alice turn matching legacy restricted provenance.', {
          engine, sourceId: s.sourceId, sessionId: 'pipe:restricted-prov', source: 'mcp:extract_facts', sourceSlug: DIRECT_ORIGIN, remote: false, mode: 'inline',
        });
        expect(r2.inserted).toBe(1);
        expect(r2.duplicate).toBe(0);
        expect(r2.fact_ids[0]).not.toBe(legacyProv.ids[0]);
      });
    }, 120_000);

    for (const mode of ['db', 'managed'] as const) {
      test(`original subject dedup (${mode}): enforces remote authorization and excludePrivate without exposing inaccessible IDs or counts`, async () => {
        const OPEN_CLAIM = 'Target Example remote disclosure canary 6589e.';
        const PRIVATE_PAGE_CLAIM = 'Owner diary remote disclosure canary 6589f.';
        await withOrigin(engine, mode, [], async s => {
          await coordinated(engine, s.sourceId, tx => tx.putPage(DIRECT_ORIGIN, {
            type: 'note', title: 'Restricted memo', compiled_truth: 'Synthetic restricted memo.',
            frontmatter: { readable_by: [`member:${ALICE}`, `member:${OWNER}`] },
          }, { sourceId: s.sourceId }));
          await coordinated(engine, s.sourceId, tx => tx.putPage(NORMAL_PRIVATE, {
            type: 'note', title: 'Owner Private Diary', compiled_truth: 'Private owner diary.',
            frontmatter: { visibility: 'private' },
          }, { sourceId: s.sourceId }));
          await engine.executeRaw(`INSERT INTO access_members (id) VALUES ($1), ($2) ON CONFLICT (id) DO NOTHING`, [OWNER, ALICE]);
          await setOwner(engine, OWNER);
          await setOwnerReadsRestricted(engine, true, { remote: false });

          const aliceWrite = await mintLegacyToken(engine, {
            name: `${s.sourceId}-alice-w`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [s.sourceId],
          });
          await bindCredential(engine, { kind: 'token', id: aliceWrite.id }, { member: ALICE });
          const ownerWrite = await mintLegacyToken(engine, {
            name: `${s.sourceId}-owner-w`, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [s.sourceId],
          });
          await bindCredential(engine, { kind: 'token', id: ownerWrite.id }, { member: OWNER });

          const openPrivateFact = await coordinated(engine, s.sourceId, tx => tx.insertFact(
            { fact: OPEN_CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture' },
            { source_id: s.sourceId },
          ));
          const privatePageFact = await coordinated(engine, s.sourceId, tx => tx.insertFact(
            { fact: PRIVATE_PAGE_CLAIM, entity_slug: NORMAL_PRIVATE, kind: 'fact', visibility: 'private', source: 'fixture' },
            { source_id: s.sourceId },
          ));

          try {
            // 1. checkFactAgainstSaved with excludePrivate=true (anonymous/non-owner) must NOT disclose openPrivateFact.
            const savedCheck = await checkFactAgainstSaved(
              engine, s.sourceId,
              { fact: OPEN_CLAIM, kind: 'fact', visibility: 'private', entity_slug: DIRECT_ORIGIN },
              { excludePrivate: true, originalSubject: TARGET },
            );
            expect(savedCheck).toEqual({ verdict: 'new' });

            // 2. Remote non-owner alice (authorized on DIRECT_ORIGIN via readable_by) must NOT learn openPrivateFact ID or existence via duplicate count.
            stubFacts([{ fact: OPEN_CLAIM, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
            const aliceRes = await remoteReadRaw(engine, s.sourceId, aliceWrite.token, 'extract_facts', {
              turn_text: 'Alice restricted extraction mentioning Target Example.',
              source_slug: DIRECT_ORIGIN,
              request_id: randomUUID(),
            });
            expect(aliceRes.isError, aliceRes.text).toBe(false);
            const aliceJson = JSON.parse(aliceRes.result) as { inserted: number; duplicate: number; fact_ids: number[] };
            expect(aliceJson.inserted).toBe(1);
            expect(aliceJson.duplicate).toBe(0);
            expect(aliceJson.fact_ids).toHaveLength(1);
            expect(aliceJson.fact_ids[0]).not.toBe(openPrivateFact.id);

            // Clean up alice's newly created bound row before testing remote owner on the same claim.
            await coordinated(engine, s.sourceId, tx => tx.executeRaw('DELETE FROM facts WHERE id = $1', [aliceJson.fact_ids[0]]));

            // 3. Remote owner (owner_reads_restricted=on, excludePrivate=true default):
            //    - CAN dedup against open TARGET private fact (owner is authorized to read it).
            stubFacts([{ fact: OPEN_CLAIM, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
            const ownerOpenRes = await remoteReadRaw(engine, s.sourceId, ownerWrite.token, 'extract_facts', {
              turn_text: 'Owner restricted extraction mentioning Target Example.',
              source_slug: DIRECT_ORIGIN,
              request_id: randomUUID(),
            });
            expect(ownerOpenRes.isError, ownerOpenRes.text).toBe(false);
            const ownerOpenJson = JSON.parse(ownerOpenRes.result) as { inserted: number; duplicate: number; fact_ids: number[] };
            expect(ownerOpenJson).toMatchObject({ inserted: 0, duplicate: 1, fact_ids: [openPrivateFact.id] });

            //    - Must NOT dedup against visibility: private page NORMAL_PRIVATE while excludePrivate=true.
            stubFacts([{ fact: PRIVATE_PAGE_CLAIM, kind: 'fact', entity: NORMAL_PRIVATE, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
            const ownerPrivRes = await remoteReadRaw(engine, s.sourceId, ownerWrite.token, 'extract_facts', {
              turn_text: 'Owner restricted extraction mentioning private diary.',
              source_slug: DIRECT_ORIGIN,
              request_id: randomUUID(),
            });
            expect(ownerPrivRes.isError, ownerPrivRes.text).toBe(false);
            const ownerPrivJson = JSON.parse(ownerPrivRes.result) as { inserted: number; duplicate: number; fact_ids: number[] };
            expect(ownerPrivJson.inserted).toBe(1);
            expect(ownerPrivJson.duplicate).toBe(0);
            expect(ownerPrivJson.fact_ids[0]).not.toBe(privatePageFact.id);
          } finally {
            await setOwnerReadsRestricted(engine, false, { remote: false });
          }
        });
      }, 120_000);
    }

    test('original subject dedup: drop-only cosine match never mutates or supersedes target even when supersede is true', async () => {
      const BASE_CLAIM = 'Target Example operates harbor crane unit alpha.';
      const NEAR_CLAIM = 'Target Example operates harbor crane unit alpha.\u00a0'; // the same text (#13216)
      const emb = new Float32Array(vectorFor(BASE_CLAIM));
      const model = 'openai:text-embedding-3-small';
      const priorModel = await engine.getConfig('embedding_model');
      const priorDims = await engine.getConfig('embedding_dimensions');
      const priorThresholds = await engine.getConfig('facts.supersession_thresholds');
      await engine.setConfig('embedding_model', model);
      await engine.setConfig('embedding_dimensions', String(DIMS));
      await engine.setConfig('facts.supersession_thresholds', JSON.stringify({ [`${model}@${DIMS}`]: 0.95 }));
      try {
        await withOrigin(engine, 'managed', [], async s => {
          const targetFact = await coordinated(engine, s.sourceId, tx => tx.insertFact(
            { fact: BASE_CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture', embedding: emb, embedding_model: model },
            { source_id: s.sourceId },
          ));
          const targetPageBefore = (await engine.getPage(TARGET, { sourceId: s.sourceId }))!.compiled_truth;

          const out = await publishManagedEntityFacts(
            engine,
            s.sourceId,
            DIRECT_ORIGIN,
            [{
              fact: NEAR_CLAIM,
              originalSubject: TARGET,
              kind: 'fact',
              notability: 'high',
              source: 'mcp:extract_facts',
              visibility: 'private',
              embedding: emb,
              embedding_model: model,
              sessionId: 'pipe:drop-only',
            }],
            { supersede: true },
          );
          expect(out).toMatchObject({ inserted: 0, duplicate: 1, superseded: 0, ids: [targetFact.id] });

          const [row] = await engine.executeRaw<{ id: number | bigint; fact: string; expired_at: unknown; superseded_by: unknown; valid_until: unknown }>(
            'SELECT id, fact, expired_at, superseded_by, valid_until FROM facts WHERE id=$1', [targetFact.id]);
          expect({ ...row, id: Number(row.id) }).toMatchObject({ id: targetFact.id, fact: BASE_CLAIM, expired_at: null, superseded_by: null, valid_until: null });
          expect((await engine.getPage(TARGET, { sourceId: s.sourceId }))!.compiled_truth).toBe(targetPageBefore);
          expect(await s.page()).toBe(s.before);
        });
      } finally {
        if (priorModel === null) await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_model'");
        else await engine.setConfig('embedding_model', priorModel);
        if (priorDims === null) await engine.executeRaw("DELETE FROM config WHERE key = 'embedding_dimensions'");
        else await engine.setConfig('embedding_dimensions', priorDims);
        if (priorThresholds === null) await engine.executeRaw("DELETE FROM config WHERE key = 'facts.supersession_thresholds'");
        else await engine.setConfig('facts.supersession_thresholds', priorThresholds);
      }
    }, 120_000);

    test('original subject dedup: purge precedence and locked concurrent races across db, git, and managed', async () => {
      const CLAIM = 'Target Example locked concurrent harbor claim 6589g.';

      // 1. Purge precedence over an existing live fact on TARGET.
      await withOrigin(engine, 'managed', [CLAIM], async s => {
        await coordinated(engine, s.sourceId, tx => tx.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture' }, { source_id: s.sourceId }));
        await engine.executeRaw(`INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,actor,reason)
          VALUES($1,'private',$2,gbrain_fact_fingerprint($3),'fixture','precedence') ON CONFLICT DO NOTHING`, [s.sourceId, TARGET, CLAIM]);
        expect(await s.extract()).toMatchObject({ inserted: 0, duplicate: 0, withdrawn_skipped: 1 });
        expect(await s.active()).toEqual([CLAIM]);
        expect(await s.page()).toBe(s.before);
      });

      // 2. Managed race A: concurrent insert on TARGET between prepare and locked validate(tx) -> revision_conflict (no duplicate row).
      await withOrigin(engine, 'managed', [CLAIM], async s => {
        let raced = false;
        installFaultHook(async (point, detail) => {
          if (raced || point !== 'consumer:prepared' || detail.operation !== 'extract_facts' || detail.sourceId !== s.sourceId) return;
          raced = true;
          await coordinated(engine, s.sourceId, tx => tx.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'concurrent' }, { source_id: s.sourceId }));
        });
        await expect(s.extract()).rejects.toMatchObject({ code: 'revision_conflict' });
        const rows = await engine.executeRaw<{ entity_slug: string | null }>('SELECT entity_slug FROM facts WHERE source_id=$1 AND expired_at IS NULL', [s.sourceId]);
        expect(rows).toEqual([{ entity_slug: TARGET }]);
        expect(await s.page()).toBe(s.before);
      });

      // 3. Managed race B: concurrent forget on TARGET after prepare planned drop-only duplicate -> revision_conflict naming withdrawal.
      await withOrigin(engine, 'managed', [CLAIM], async s => {
        const prior = await coordinated(engine, s.sourceId, tx => tx.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture' }, { source_id: s.sourceId }));
        installFaultHook(async (point, detail) => {
          if (point !== 'consumer:prepared' || detail.operation !== 'extract_facts' || detail.sourceId !== s.sourceId) return;
          await coordinated(engine, s.sourceId, tx => recordFactWithdrawal(tx, prior.id, s.sourceId, false, { semanticReview: false }));
        });
        await expect(s.extract()).rejects.toMatchObject({ code: 'revision_conflict' });
        const [reqRow] = await engine.executeRaw<{ error_detail: unknown }>(
          `SELECT error_detail FROM persistence_requests WHERE source_id=$1 AND operation='extract_facts' AND slug=$2`, [s.sourceId, DIRECT_ORIGIN]);
        expect(reqRow.error_detail).toMatchObject({ withdrawn: { subject: TARGET, visibility: 'private' } });
      });

      // 4. Managed race C: TARGET becomes access-restricted after prepare planned drop-only duplicate -> revision_conflict.
      await withOrigin(engine, 'managed', [CLAIM], async s => {
        await coordinated(engine, s.sourceId, tx => tx.insertFact({ fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture' }, { source_id: s.sourceId }));
        installFaultHook(async (point, detail) => {
          if (point !== 'consumer:prepared' || detail.operation !== 'extract_facts' || detail.sourceId !== s.sourceId) return;
          await coordinated(engine, s.sourceId, tx => tx.putPage(TARGET, {
            type: 'person', title: 'Target Example', compiled_truth: 'Now restricted.',
            frontmatter: { readable_by: [`member:${BOB}`] },
          }, { sourceId: s.sourceId }));
        });
        await expect(s.extract()).rejects.toMatchObject({ code: 'revision_conflict' });
      });

      // 5. Unmanaged DB and Git concurrent race: concurrent insert on TARGET right before publication tx drops as duplicate (not withdrawn).
      for (const mode of ['db', 'git'] as const) {
        await withOrigin(engine, mode, [CLAIM], async s => {
          const fileBefore = s.file ? readFileSync(s.file, 'utf8') : '';
          const transaction = engine.transaction;
          const candidates = engine.findCandidateDuplicates;
          let checked = false, insertedConcurrentId: number | null = null;
          engine.findCandidateDuplicates = async function (this: BrainEngine, ...args) {
            const rows = await candidates.apply(this, args);
            checked = true;
            return rows;
          };
          engine.transaction = async function (this: BrainEngine, fn, opts) {
            if (this === engine && insertedConcurrentId === null && (s.file ? existsSync(`${s.file}.tmp`) : checked)) {
              engine.transaction = transaction;
              const concurrent = await engine.insertFact(
                { fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'concurrent' },
                { source_id: s.sourceId },
              );
              insertedConcurrentId = concurrent.id;
            }
            return transaction.bind(this)(fn, opts);
          };
          try {
            const result = await s.extract();
            expect(insertedConcurrentId).not.toBeNull();
            expect(result).toMatchObject({ inserted: 0, duplicate: 1, fact_ids: [insertedConcurrentId!], entity_slugs: [] });
            expect(result.withdrawn_skipped).toBeUndefined();
            expect(await s.page()).toBe(s.before);
            if (s.file) expect(readFileSync(s.file, 'utf8')).toBe(fileBefore);
            const live = await engine.executeRaw<{ id: number | bigint; entity_slug: string | null }>(
              'SELECT id, entity_slug FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [s.sourceId]);
            expect(live.map(r => ({ id: Number(r.id), entity_slug: r.entity_slug }))).toEqual([{ id: insertedConcurrentId!, entity_slug: TARGET }]);
          } finally {
            engine.transaction = transaction;
            engine.findCandidateDuplicates = candidates;
          }
        });
      }
    }, 120_000);

    test('original subject boundary: inverse order (restricted written before open target) keeps forget entity-scoped and prevents re-extraction resurrection', async () => {
      const CLAIM = 'Target Example inverse-order harbor boundary 6589h.';
      await withOrigin(engine, 'db', [CLAIM], async s => {
        const tokens = await seedMembersAndTokens(engine, s.sourceId);

        // Step 1: Restricted extraction runs FIRST when no live fact exists on TARGET -> binds onto DIRECT_ORIGIN.
        const first = await s.extract();
        expect(first.inserted).toBe(1);
        const boundId = first.fact_ids[0];

        // Step 2: Later, open TARGET independently records the same claim.
        const openRow = await engine.insertFact(
          { fact: CLAIM, entity_slug: TARGET, kind: 'fact', visibility: 'private', source: 'fixture' },
          { source_id: s.sourceId },
        );
        expect(openRow.id).not.toBe(boundId);

        // Step 3: Subject-scoped forget on TARGET retires openRow without widening forget across entities to boundId.
        const forgot = await recordFactWithdrawal(engine, openRow.id, s.sourceId, false, { semanticReview: false });
        expect(forgot.withdrawn).toBe(true);
        const live = await engine.executeRaw<{ id: number | bigint; entity_slug: string | null }>(
          'SELECT id, entity_slug FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [s.sourceId]);
        expect(live.map(r => ({ id: Number(r.id), entity_slug: r.entity_slug }))).toEqual([{ id: boundId, entity_slug: DIRECT_ORIGIN }]);

        // Bound copy stays contained inside DIRECT_ORIGIN (hidden from owner with owner_reads_restricted=off and non-owner alice).
        expect(await remoteRead(engine, s.sourceId, tokens.owner, 'recall', { since: '2020-01-01', limit: 50 })).not.toContain('6589h');
        expect(await remoteRead(engine, s.sourceId, tokens.alice, 'recall', { since: '2020-01-01', limit: 50 })).not.toContain('6589h');

        // Re-extraction from DIRECT_ORIGIN hits original-subject withdrawal precedence (withdrawn_skipped: 1, no 3rd row).
        stubFacts([{ fact: CLAIM, kind: 'fact', entity: TARGET, confidence: 1, notability: 'high', valid_from: '2026-05-01' }]);
        const reExtracted = await runFactsPipeline('Re-extract after open target forget.', {
          engine, sourceId: s.sourceId, requestId: randomUUID(), sessionId: 'pipe:inverse-reextract', source: 'mcp:extract_facts',
          sourceSlug: DIRECT_ORIGIN, remote: false, mode: 'inline',
        });
        expect(reExtracted).toMatchObject({ inserted: 0, duplicate: 0, withdrawn_skipped: 1 });
        const afterRe = await engine.executeRaw<{ id: number | bigint }>('SELECT id FROM facts WHERE source_id=$1 AND expired_at IS NULL ORDER BY id', [s.sourceId]);
        expect(afterRe.map(r => ({ id: Number(r.id) }))).toEqual([{ id: boundId }]);
      });
    }, 120_000);
  });
}
