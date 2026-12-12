import type { OperationContext } from '../ops/contract.ts';
import { enforceBoundClientOpAllowList } from '../ops/context.ts';
import { operationScopesAllowed } from '../scope.ts';
import { currentVerifiedLocalWriter } from '../persistence/identity.ts';
import { allowedOpNames, grantedCompatOpsForAuth } from '../../mcp/surface.ts';
import { appliesHiddenCitationPolicy } from '../search/private-visibility.ts';
import { previewOpCallable, previewReadsSkills, skillReadTransport } from './read-policy.ts';
import { disabledOpsForPublishGates } from '../../mcp/publish-gates.ts';

export async function sharedSkillToolAccess(ctx: OperationContext): Promise<string[]> {
  const { operations } = await import('../operations.ts');
  if (!appliesHiddenCitationPolicy(ctx)) return operations.map(op => op.name).sort();
  if (previewReadsSkills(ctx)) {
    // A --as preview holds no credential, so it lists what a read-scope key on the full surface with no operation grant can call.
    const gated = await disabledOpsForPublishGates(ctx.engine, ctx.config, { transport: skillReadTransport(ctx) });
    return operations.filter(op => previewOpCallable(op, gated)).map(op => op.name).sort();
  }
  const scopes = ctx.auth?.scopes ?? currentVerifiedLocalWriter()?.grant.scopes ?? [];
  const grant = ctx.auth?.allowedOperations ?? currentVerifiedLocalWriter()?.grant.operations;
  const effectiveSurface = ctx.auth?.effectiveSurface ?? ctx.stdioSurface?.surface ?? 'full';
  const ceiling = ctx.surfaceCeiling ?? (ctx.transport ? undefined : 'full');
  const extraOps = ctx.stdioSurface
    ? ctx.stdioSurface.enabledPackOps
    : grantedCompatOpsForAuth(ctx.auth, effectiveSurface, ceiling);
  const surface = allowedOpNames(operations, effectiveSurface, undefined, extraOps);
  const sessionAllowed = ctx.stdioSurface?.allowedOps;
  const disabled = await disabledOpsForPublishGates(ctx.engine, ctx.config, { transport: ctx.transport });
  return operations.filter(op => {
    if (op.localOnly || !surface.has(op.name) || (sessionAllowed && !sessionAllowed.has(op.name)) || disabled.has(op.name) || !operationScopesAllowed(scopes, op) || grant != null && !grant.includes(op.name)) return false;
    try { enforceBoundClientOpAllowList(ctx.auth, op); } catch { return false; }
    return true;
  }).map(op => op.name).sort();
}
