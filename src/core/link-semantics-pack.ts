/**
 * Temporal typed edges: pack-declared relation semantics.
 *
 * A schema pack declares `link_types[].temporal: state | event`; the built-in
 * table in link-validity.ts is the default. Semantics are brain-wide, keyed by
 * relation name: the union of the brain's active pack and every per-source
 * pack (`schema_pack.source.<id>`). When two packs disagree, `state` wins, so
 * a relation that can end is never treated as permanent. `mentions` is never
 * temporal.
 *
 * Write entry points (derived-link replacement, add_link / remove_link, the
 * extract sweep, the contradiction phase) call `primeRelationSemantics` before
 * they derive or refresh relationship state, so every writer in the process
 * agrees with the pack. Reads use the semantics stored on each relationship.
 */

import type { GBrainConfig } from './config.ts';
import type { BrainEngine } from './engine.ts';
import { RELATION_SEMANTICS, setPackRelationSemantics, type RelationSemantics } from './link-validity.ts';
import type { SchemaPackManifest } from './schema-pack/manifest-v1.ts';
import type { ResolvedPack } from './schema-pack/registry.ts';

const SOURCE_PACK_PREFIX = 'schema_pack.source.';

/** Typed error for schema-pack or config-file failures (distinct from transient DB errors). */
export class RelationSemanticsPackError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'RelationSemanticsPackError';
  }
}

export interface RequiredRelationSemantics {
  /** Merged brain-wide relation semantics map (caller-local, independent of process globals). */
  semantics: ReadonlyMap<string, 'state' | 'event'>;
  /** Resolved active schema pack for the requested sourceId (or brain-wide when omitted). */
  sourcePack: ResolvedPack;
  /** True when the active pack for sourceId fell back to default gbrain-base with no explicit config/env/db/home selection. */
  sourceFallback: boolean;
}

/** Pure: resolve relation semantics against a caller-local pack semantics map. */
export function resolveRelationSemantics(
  linkType: string | null | undefined,
  semantics: ReadonlyMap<string, 'state' | 'event'>,
): RelationSemantics {
  if (!linkType) return 'reference';
  return semantics.get(linkType) ?? RELATION_SEMANTICS[linkType] ?? 'reference';
}

/** Pure: merge pack declarations; `state` wins a disagreement; `mentions` is ignored. */
export function packRelationSemantics(manifests: ReadonlyArray<Pick<SchemaPackManifest, 'link_types'> | null | undefined>): Map<string, 'state' | 'event'> {
  const out = new Map<string, 'state' | 'event'>();
  for (const m of manifests) {
    for (const lt of m?.link_types ?? []) {
      if (!lt.temporal || lt.name === 'mentions') continue;
      if (out.get(lt.name) !== 'state') out.set(lt.name, lt.temporal);
    }
  }
  return out;
}

/**
 * Load the active packs for `engine` and install their semantics. Fail-soft:
 * an unreadable pack keeps the previous semantics (the built-in table on a
 * fresh process).
 */
export async function primeRelationSemantics(engine: Partial<Pick<BrainEngine, 'getConfig' | 'listConfigKeys'>>): Promise<void> {
  if (!engine.getConfig || !engine.listConfigKeys) return;
  const configured = engine as Pick<BrainEngine, 'getConfig' | 'listConfigKeys'>;
  try {
    // The key read is issued at once (not after the module load), so a caller pipelining this keeps its statement order.
    const [{ loadActivePackForLocalEngine }, sourceKeys] = await Promise.all([import('./schema-pack/best-effort.ts'),
      configured.listConfigKeys(SOURCE_PACK_PREFIX).catch(() => [] as string[])]);
    const sourceIds = [...new Set(sourceKeys.map(k => k.slice(SOURCE_PACK_PREFIX.length)).filter(Boolean))];
    const packs = await Promise.all([
      loadActivePackForLocalEngine(configured),
      ...sourceIds.map(sourceId => loadActivePackForLocalEngine(configured, { sourceId })),
    ]);
    if (packs.every(p => p === null)) return;
    setPackRelationSemantics(packRelationSemantics(packs.map(p => p?.manifest)));
  } catch {
    // keep the semantics already installed
  }
}

/**
 * Load the active packs for `engine`, install their semantics, and return the
 * caller-local semantics map and resolved pack for `sourceId`.
 *
 * Transient database failures from `getConfig` / `listConfigKeys` propagate
 * unwrapped so workers can retry them; config-file or schema-pack failures throw
 * `RelationSemanticsPackError` so manual-link mutations fail closed instead of
 * falling back to built-in defaults and merging away custom event dates as state.
 */
export async function requireRelationSemantics(
  engine: Partial<Pick<BrainEngine, 'getConfig' | 'listConfigKeys'>>,
  opts: { config?: Partial<GBrainConfig> | null; sourceId?: string } = {},
): Promise<RequiredRelationSemantics> {
  if (!engine.getConfig || !engine.listConfigKeys) {
    throw new RelationSemanticsPackError('Brain engine cannot read schema pack configuration.');
  }
  const configured = engine as Pick<BrainEngine, 'getConfig' | 'listConfigKeys'>;
  const [dbConfigRaw, sourceKeys] = await Promise.all([
    configured.getConfig('schema_pack'),
    configured.listConfigKeys(SOURCE_PACK_PREFIX),
  ]);
  const dbConfig = dbConfigRaw?.trim() || undefined;
  const sourceIds = [...new Set([
    ...sourceKeys.map(k => k.slice(SOURCE_PACK_PREFIX.length)).filter(Boolean),
    ...(opts.sourceId ? [opts.sourceId] : []),
  ])];
  const sourceValues = await Promise.all(
    sourceIds.map(async id => [id, (await configured.getConfig(`${SOURCE_PACK_PREFIX}${id}`))?.trim() || undefined] as const),
  );
  const perSourceDb = new Map<string, string>();
  for (const [id, val] of sourceValues) {
    if (val) perSourceDb.set(id, val);
  }
  const { loadActivePack, readHomeConfigForSchemaPackStrict, resolveActivePackNameOnly } = await import('./schema-pack/load-active.ts');
  try {
    const needsHomeConfig = resolveActivePackNameOnly({ cfg: null, remote: false, dbConfig, perSourceDb }).source === 'default';
    const cfg = needsHomeConfig ? readHomeConfigForSchemaPackStrict(opts.config) : null;
    const brainPack = await loadActivePack({ cfg, remote: false, dbConfig, perSourceDb });
    const perSourceEntries = await Promise.all(
      [...perSourceDb.keys()].map(async id => [id, await loadActivePack({ cfg, remote: false, dbConfig, perSourceDb, sourceId: id })] as const),
    );
    const perSourcePacks = new Map(perSourceEntries);
    const semantics = packRelationSemantics([brainPack, ...perSourcePacks.values()].map(p => p.manifest));
    setPackRelationSemantics(semantics);
    const sourcePack = opts.sourceId ? (perSourcePacks.get(opts.sourceId) ?? brainPack) : brainPack;
    const sourceFallback = resolveActivePackNameOnly({ cfg, remote: false, dbConfig, perSourceDb, sourceId: opts.sourceId }).source === 'default';
    return { semantics, sourcePack, sourceFallback };
  } catch (error) {
    if (error instanceof RelationSemanticsPackError) throw error;
    throw new RelationSemanticsPackError(error instanceof Error ? error.message : String(error), error);
  }
}
