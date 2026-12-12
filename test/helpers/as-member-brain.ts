/**
 * A brain with an owner and one ordinary member (bob-example) holding a bound read/write token, plus the three ways one
 * op is called: as the member's own remote key, as the operator's `--as bob-example` preview, and as the trusted local
 * CLI. The same three callers every `as-preview-*` test compares (see test/helpers/as-cli.ts).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { addMember, bindCredential } from '../../src/core/access/members.ts';
import { setOwner } from '../../src/core/access/owner.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../../src/core/persistence/service.ts';
import { configureGateway, resetGateway } from '../../src/core/ai/gateway.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { LEGACY_EMBEDDING_CONFIG } from './legacy-embedding-config.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import type { TestBackend } from './test-backends.ts';
import { withEnv } from './with-env.ts';
import { asCliCall, asText } from './as-cli.ts';

export const OWNER = 'owner-example';
export const MEMBER = 'bob-example';

export type MemberCaller = AuthInfo & { principal: { kind: 'legacy_token'; id: string } };

export interface MemberBrain {
  engine: BrainEngine;
  home: string;
  bob: MemberCaller;
  /** The member's own key over HTTP: the answer the preview must match. */
  remote(op: string, params: Record<string, unknown>, auth?: MemberCaller): Promise<string>;
  /** `gbrain <op> --as bob-example`. */
  as(op: string, params: Record<string, unknown>): Promise<string>;
  /** The trusted local CLI. */
  local(op: string, params: Record<string, unknown>): Promise<string>;
  /** The raw replies (no stringify), for a test that compares shapes. */
  rawAs(op: string, params: Record<string, unknown>): Promise<unknown>;
  rawRemote(op: string, params: Record<string, unknown>, auth?: MemberCaller): Promise<unknown>;
  rawLocal(op: string, params: Record<string, unknown>): Promise<unknown>;
  /** A second token bound to `member`, granted `sources` (no grant: a remote key with no source grant). */
  mint(name: string, opts?: { member?: string; sources?: string[]; scopes?: string[] }): Promise<MemberCaller>;
  close(): Promise<void>;
}

export async function openMemberBrain(kind: TestBackend, label: string): Promise<MemberBrain> {
  const home = mkdtempSync(join(tmpdir(), `gbrain-${label}-`));
  let engine!: BrainEngine;
  let close!: () => Promise<void>;
  const run = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home }, async () => { __resetPrivateVisibilityCacheForTests(); return fn(); });
  await withEnv({ GBRAIN_HOME: home }, async () => {
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, env: {} });
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const lite = new PGLiteEngine(); await lite.connect({}); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
    __resetPrivateVisibilityCacheForTests();
    await engine.setConfig('embedding_disabled', 'true');
    await registerLocalWriter(engine, 'cli');
    for (const m of [OWNER, MEMBER]) await addMember(engine, m);
    await setOwner(engine, OWNER);
  });
  const mint = async (name: string, opts: { member?: string; sources?: string[]; scopes?: string[] } = {}): Promise<MemberCaller> => withEnv({ GBRAIN_HOME: home }, async () => {
    const scopes = opts.scopes ?? ['read', 'write'];
    const member = opts.member ?? MEMBER;
    const sources = opts.sources ?? ['default'];
    const minted = await mintLegacyToken(engine, { name, scopes, sourceGrant: sources, takesHolders: ['world'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
    return { token: '', clientId: name, principal: { kind: 'legacy_token', id: minted.id }, member: { id: member, groups: [] },
      sourceId: sources[0] ?? 'default', allowedSources: sources, hasSourceGrant: sources.length > 0, scopes, readsUnscoped: false, createdAt: Math.floor(Date.now() / 1000) + 60 } as unknown as MemberCaller;
  });
  const bob = await mint('as-member-brain-token');
  const rawRemote = (op: string, params: Record<string, unknown>, auth: MemberCaller = bob) => run(() =>
    dispatchToolCall(engine, op, { ...params }, { remote: true, transport: 'http', auth, sourceId: auth.sourceId ?? 'default', takesHoldersAllowList: ['world'] }));
  const rawAs = (op: string, params: Record<string, unknown>) => run(() => asCliCall(engine, MEMBER, op, params));
  const rawLocal = (op: string, params: Record<string, unknown>) => run(() => dispatchToolCall(engine, op, { ...params }, { remote: false, sourceId: 'default' }));
  return {
    engine, home, bob, mint, rawAs, rawRemote, rawLocal,
    remote: async (op, params, auth) => asText(await rawRemote(op, params, auth)),
    as: async (op, params) => asText(await rawAs(op, params)),
    local: async (op, params) => asText(await rawLocal(op, params)),
    close: async () => { resetGateway(); await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); },
  };
}
