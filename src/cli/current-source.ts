/**
 * The source a host-local command acts on when it names none: the chain in docs/guides/multi-source-brains.md
 * (GBRAIN_SOURCE, .gbrain-source, the folder, `sources default`, then `default`). Operations never look it up; without a
 * source they act on `default`. So a command that calls one passes this as the options of `handleToolCall`.
 *
 * Pass `op` for a write: like `gbrain call`, it is refused from a second clone of a source's checkout.
 */
import type { BrainEngine } from '../core/engine.ts';
import { opError } from '../core/ops/contract.ts';
import { ALL_SOURCES } from '../core/source-id.ts';
import { assertCanonicalCheckoutForWrite, localFederatedSourceIds, resolveSourceWithTier } from '../core/source-resolver.ts';

export interface CurrentSource {
  sourceId: string;
  localFederatedSourceIds?: string[];
  localSourceImplicit?: true;
  localSourceFromCheckout?: true;
}

export async function currentSource(engine: BrainEngine, op?: Parameters<typeof assertCanonicalCheckoutForWrite>[1],
  opts: { explicit?: string | null; params?: Record<string, unknown> } = {}): Promise<CurrentSource> {
  const resolved = await resolveSourceWithTier(engine, opts.explicit ?? null);
  const enforced = process.env.GBRAIN_ENFORCED_MEMBER !== undefined;
  const implicit = resolved.tier !== 'flag' && resolved.tier !== 'env' && resolved.tier !== 'dotfile';
  const fromCheckout = resolved.tier === 'local_path';
  const params = opts.params ?? {};
  if (!enforced && op?.mutating === true && implicit && !fromCheckout && params.source_id === undefined) {
    const { localWriterAllowedSourceIds } = await import('../core/persistence/unsourced-put-fork.ts');
    await assertCanonicalCheckoutForWrite(engine, op, params, implicit, fromCheckout, false, await localWriterAllowedSourceIds(engine));
  }
  const federated = await localFederatedSourceIds(engine, resolved.source_id, resolved.tier);
  return {
    sourceId: resolved.source_id,
    ...(federated ? { localFederatedSourceIds: federated } : {}),
    ...(!enforced && implicit ? { localSourceImplicit: true } : {}),
    ...(!enforced && fromCheckout ? { localSourceFromCheckout: true } : {}),
  };
}

/** `currentSource` for a command with a `--source` flag: a named source is already in the operation's parameters. A write needs one source. */
export async function unlessNamed(engine: BrainEngine, named: unknown, op?: Parameters<typeof currentSource>[1]): Promise<CurrentSource | undefined> {
  if (named) return undefined;
  const current = await currentSource(engine, op);
  if (op?.mutating === true && current.sourceId === ALL_SOURCES) {
    throw opError('invalid_params', 'A mutation must target exactly one source.', 'Name it with --source, for example --source default; writes never fan out across sources.');
  }
  return current;
}
