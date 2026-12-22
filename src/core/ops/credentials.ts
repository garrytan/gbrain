/**
 * What a program may learn over MCP about the owner's encrypted credentials: that one it was granted exists, and whether it
 * can be used now. Never a value, a path or a reason. The policy file decides (custody/policy.ts), and every rule is checked
 * here, so stdio, both HTTP servers and `gbrain call` answer alike.
 */
import { namedApprovalError } from './context.ts';
import { opError, type Operation, type OperationContext, type OperationError } from './contract.ts';

export const CREDENTIALS_GATE_KEY = 'custody.policy' as const;

/** The same answer whether the name is unknown, not granted, or the request could not be checked or logged. */
const unavailable = (): OperationError => opError('credential_unavailable', 'No credential with that id is available to this connection.', 'Ask the owner. They can see their credentials and who may use them with gbrain custody doctor on the brain host.');

async function prepare(ctx: OperationContext, name: string, params: Record<string, unknown>, declared: readonly string[]) {
  if (ctx.auth && !ctx.auth.allowedOperations?.includes(name)) throw namedApprovalError(ctx.auth, name);
  if (Object.keys(params).some(key => key !== '_meta' && !declared.includes(key))) {
    throw opError('invalid_params', `${name} takes ${declared.length ? `only ${declared.join(', ')}` : 'no parameters'}. Nothing was returned.`, 'Call it again without the extra parameters. No parameter returns more about a credential.');
  }
  const { currentScopedGrant } = await import('../../mcp/scope-middleware.ts');
  const { mcpCaller } = await import('../custody/caller.ts');
  const caller = await mcpCaller(ctx.engine, { auth: ctx.auth, transport: ctx.transport, remote: ctx.remote, stdioMember: ctx.stdioMember, asMember: ctx.applyRemoteReadPolicy === true });
  return {
    ...await import('../custody/access.ts'),
    caller: currentScopedGrant() ? { principal: 'mcp-unidentified', allowed: false } : caller,
    sources: async () => (await import('../sources-load.ts')).loadSourcePaths(ctx.engine),
  };
}
const shown = ({ id, type, state }: { id: string; type: string; state: string }) => ({ id, type, state: state === 'ready' ? 'ready' : 'unavailable' });

const credentials_list: Operation = {
  name: 'credentials_list',
  description: 'List the owner\'s stored credentials (SSH keys, secret files) that this connection was granted, each with its id, type and whether it is ready. Never returns a value or where one is kept.',
  params: {},
  scope: 'read',
  mutating: false,
  publishGateKey: CREDENTIALS_GATE_KEY,
  area: 'secrets',
  outputRedaction: { exempt: 'returns only ids, types and a ready flag of credentials that the owner granted to this connection' },
  handler: async (ctx, params) => {
    const { caller, listFor, sources } = await prepare(ctx, 'credentials_list', params, []);
    try { return { credentials: (await listFor(caller, sources)).map(shown) }; }
    catch { return { credentials: [] }; } // silent-read-ok: without an audit line the caller gets what a caller with no grant gets
  },
};

const credentials_status: Operation = {
  name: 'credentials_status',
  description: 'Say whether one stored credential that this connection was granted is ready to use. Never returns its value or where it is kept.',
  params: { id: { type: 'string', required: true, description: 'Credential id, as credentials_list shows it.' } },
  scope: 'read',
  mutating: false,
  publishGateKey: CREDENTIALS_GATE_KEY,
  area: 'secrets',
  outputRedaction: { exempt: 'returns only the id, type and a ready flag of a credential that the owner granted to this connection' },
  handler: async (ctx, params) => {
    const { caller, oneFor, sources } = await prepare(ctx, 'credentials_status', params, ['id']);
    let found: Awaited<ReturnType<typeof oneFor>> = null;
    try { found = await oneFor(caller, 'metadata', String(params.id), sources); } catch { /* silent-read-ok: without an audit line nothing is shown */ }
    if (!found) throw unavailable();
    return shown(found);
  },
};

export const credentialsOperations: Operation[] = [credentials_list, credentials_status];
