/**
 * sources_status hands the sync watermark a "remote" bit that decides whether it reads the source's local checkout (its
 * git position, so commits and files behind) and shows the drain lease holder in full (the holder is pinned in
 * as-preview-source-readers.test.ts). That bit was the bare `remote`
 * flag, which a local `--as <member>` preview leaves false, so the preview read the operator's checkout and reported what
 * the member's own key never learns. The bit now comes from the reader's policy. Each case runs sources_status three ways
 * (the member's remote key, the operator's `--as` preview composed as the CLI composes it, and the trusted local caller):
 * the preview answers as the member does, and the trusted local caller keeps the whole view.
 *
 * Seam: a team source the member reads, whose local path is a real git checkout two commits ahead of the indexed one.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { asCliCall, asText } from './helpers/as-cli.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const TEAM = 'team-example';

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

for (const kind of testBackends()) {
  describe(`--as sources_status checkout (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;
    const checkout = mkdtempSync(join(tmpdir(), 'gbrain-as-checkout-'));

    beforeAll(async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); close = () => engine.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      const git = (...args: string[]) => execFileSync('git', ['-C', checkout, '-c', 'user.name=Example', '-c', 'user.email=example@example.com', ...args], { encoding: 'utf8' }).trim();
      git('init', '-q');
      writeFileSync(join(checkout, 'one.md'), 'one\n');
      git('add', '.'); git('commit', '-q', '-m', 'first');
      const indexed = git('rev-parse', 'HEAD');
      writeFileSync(join(checkout, 'two.md'), 'two\n');
      git('add', '.'); git('commit', '-q', '-m', 'second');
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, last_commit, config) VALUES ($1, $1, $2, $3, '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`, [TEAM, checkout, indexed]);
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'checkout-bob-token', scopes: ['read'], sourceGrant: ['default', TEAM], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'checkout-bob-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default', TEAM], hasSourceGrant: true, scopes: ['read'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }, 120_000);
    afterAll(async () => { resetGateway(); await close?.(); rmSync(checkout, { recursive: true, force: true }); });

    const json = (text: string): Record<string, any> => {
      const lines = text.split('\n');
      for (let n = lines.length; n > 0; n--) {
        try { return JSON.parse(lines.slice(0, n).join('\n')) as Record<string, any>; } catch { /* a shorter prefix */ }
      }
      return {};
    };
    const remote = async () => asText(await dispatchToolCall(engine, 'sources_status', { id: TEAM }, { remote: true, transport: 'http', auth: bob, sourceId: 'default', takesHoldersAllowList: ['world'] }));
    const local = async () => asText(await dispatchToolCall(engine, 'sources_status', { id: TEAM }, { remote: false, sourceId: 'default' }));
    const asBob = async () => asText(await asCliCall(engine, MEMBER, 'sources_status', { id: TEAM }));

    test('sources_status: a --as preview reads no checkout, so reports no commits or files behind, as the member\'s key does', async () => {
      // The watermark must be there with its pending block, and the checkout counts must be present as explicit nulls (or counts):
      // a reply that omits the watermark, or a failed reply, never reads as "no checkout".
      const view = (text: string) => {
        const watermark = json(text).watermark;
        expect(watermark?.source_id).toBe(TEAM);
        expect(typeof watermark.indexed_through?.commit).toBe('string');
        const pending = watermark.pending;
        expect(typeof pending).toBe('object');
        expect(pending).not.toBeNull();
        expect('commits_behind' in pending).toBe(true);
        expect('files_behind' in pending).toBe(true);
        return { commits: pending.commits_behind, files: pending.files_behind, indexed: watermark.indexed_through.commit };
      };
      const seen = { remote: view(await remote()), as: view(await asBob()), local: view(await local()) };
      expect(seen.remote).toEqual({ commits: null, files: null, indexed: seen.local.indexed });
      expect(seen.as).toEqual(seen.remote);
      expect(seen.local.commits).toMatchObject({ count: 1 });
      expect(seen.local.files).toBe(1);
    });
  });
}
