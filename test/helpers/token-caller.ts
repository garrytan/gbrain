/** Callers with tokens as the token service mints them, dispatched as serve --http does. */
import { bindCredential } from '../../src/core/access/members.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { GBrainOAuthProvider } from '../../src/core/oauth-provider.ts';
import type { AuthInfo } from '../../src/core/ops/contract.ts';
import { noGrantFederatedScope } from '../../src/core/source-resolver.ts';
import { sqlQueryForEngine } from '../../src/core/sql-query.ts';
import { mintLegacyToken } from '../../src/core/token-mint.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';

/** A read and write token of an existing member; the first source is the one it writes to. */
export async function mintMemberToken(engine: BrainEngine, name: string, member: string, sources: readonly string[]): Promise<string> {
  const minted = await mintLegacyToken(engine, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: [...sources] });
  await bindCredential(engine, { kind: 'token', id: minted.id }, { member });
  return minted.token;
}

export async function callWithToken(engine: BrainEngine, token: string, tool: string, params: Record<string, unknown>): Promise<{ isError: boolean; body: Record<string, any> }> {
  const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
  const auth = await provider.verifyAccessToken(token) as unknown as AuthInfo;
  const sourceId = auth.sourceId ?? 'default';
  const federated = await noGrantFederatedScope(engine, auth.hasSourceGrant, sourceId);
  const out = await dispatchToolCall(engine, tool, params, { remote: true, transport: 'http', auth, sourceId, takesHoldersAllowList: ['world'], ...(federated ? { localFederatedSourceIds: federated } : {}) });
  return { isError: out.isError === true, body: JSON.parse(out.content.map(part => part.text).join('\n')) as Record<string, any> };
}
