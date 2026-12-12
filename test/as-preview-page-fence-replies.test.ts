/**
 * What a `put_page` reply says about text the writer's fence normalizer rewrote (`fences_normalized`), and what a refused
 * frontmatter names, for a local `--as <member>` preview. A remote caller is told no row numbers and nothing of the takes
 * fence it may not read, and an invalid-frontmatter refusal names no key. The preview was judged on the bare remote flag,
 * so it was told what the member's own key is not. Controls on every row: the member's remote key (the shape the preview
 * must equal) and the trusted local caller (which keeps the detail).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { FACTS_FENCE_BEGIN as FB, FACTS_FENCE_END as FE } from '../src/core/facts-fence.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';
import { asText } from './helpers/as-cli.ts';
import { asCliCallDetail } from './helpers/as-cli-detail.ts';

const OWNER = 'owner-example';
const MEMBER = 'bob-example';
const SOURCE = 'default';
const home = mkdtempSync(join(tmpdir(), 'gbrain-as-fences-'));

type Caller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };


const FH = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|---|---|---|---|---|---|---|---|---|';
const fact = (n: number, claim: string, kind = 'fact') => `| ${n} | ${claim} | ${kind} | 1.0 | world | medium | 2026-01-01 |  | chat |  |`;
// A facts row with an invented kind and a repeated number, which the normalizer rewrites.
const fixable = (title: string) => `---\ntitle: ${title}\n---\n# ${title}\n\nSynthetic prose.\n\n${FB}\n${FH}\n${fact(1, 'First claim', 'sentinelfactkind')}\n${fact(1, 'Second claim')}\n${FE}\n`;
const WHO = ['remote', 'as', 'local'] as const;

for (const kind of testBackends()) {
  describe(`--as put reply fence and frontmatter text (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let bob: Caller;

    const call = (who: typeof WHO[number], p: Record<string, unknown>): Promise<string> => withEnv({ GBRAIN_HOME: home }, async () => {
      __resetPrivateVisibilityCacheForTests();
      if (who === 'as') return asText(await asCliCallDetail(engine, MEMBER, 'put_page', p));
      const ctx = who === 'remote' ? { remote: true, transport: 'http' as const, auth: bob, sourceId: 'default' } : { remote: false, sourceId: 'default' };
      return asText(await dispatchToolCall(engine, 'put_page', p, ctx));
    });
    const params = (slug: string, content: string) => ({ slug, content, request_id: randomUUID(), wait_ms: 5_000 });

    beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
      configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig('embedding_disabled', 'true');
      await registerLocalWriter(engine, 'cli');
      for (const m of [OWNER, MEMBER]) await addMember(engine, m);
      await setOwner(engine, OWNER);
      const minted = await mintLegacyToken(engine, { name: 'fences-token', scopes: ['read', 'write'], sourceGrant: ['default'], takesHolders: ['world'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
      bob = { token: '', clientId: 'fences-token', principal: { kind: 'legacy_token', id: minted.id }, member: { id: MEMBER, groups: [] },
        sourceId: 'default', allowedSources: ['default'], hasSourceGrant: true, scopes: ['read', 'write'], readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as Caller;
    }), 180_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close?.(); });
    afterAll(() => { rmSync(home, { recursive: true, force: true }); });

    test('the reply to a fence rewrite does not carry the page\'s file path for --as, as for the member\'s key', async () => {
      const seen: Record<string, string> = {};
      for (const who of WHO) {
        const slug = `notes/zqfence-${who}`;
        await engine.putPage(slug, { type: 'note', title: `Fence ${who}`, compiled_truth: 'Seed.', timeline: '' }, { sourceId: 'default' });
        await engine.executeRaw('UPDATE pages SET source_path=$2 WHERE source_id=$1 AND slug=$3', ['default', `${slug}.md`, slug]);
        const revision = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
        seen[who] = await call(who, { ...params(slug, fixable(`Fence ${who}`)), expected_revision: revision });
        expect(seen[who]).toContain('fences_normalized');
      }
      const names = (t: string) => t.includes('sample_paths') || t.includes('zqfence-') && t.includes('.md');
      expect({ remote: names(seen.remote!), as: names(seen.as!), local: names(seen.local!) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);

    test('a refused frontmatter names no key for --as, as for the member\'s key', async () => {
      const bad = '---\ntitle: alice-example first line\nalice-example second line\ntype: note\n---\n\nBody.\n';
      const seen: Record<string, string> = {};
      for (const who of WHO) seen[who] = await call(who, params(`notes/zqfm-${who}`, bad));
      for (const who of WHO) expect(seen[who]).toContain('Invalid YAML frontmatter');
      const names = (t: string) => /key[ \\"]*title/.test(t);
      expect({ remote: names(seen.remote!), as: names(seen.as!), local: names(seen.local!) }).toEqual({ remote: false, as: false, local: true });
    }, 120_000);
  });
}
