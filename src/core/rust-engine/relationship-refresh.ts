/** Per-store pack semantics and caller-free public classification, captured before a native write. */
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { BrainEngine } from '../engine.ts';
import { packRelationSemantics } from '../link-semantics-pack.ts';
import { loadActivePackForLocalEngine } from '../schema-pack/best-effort.ts';
import { privatePagesFilterFragment, withoutCallerAccess } from '../search/private-visibility.ts';
import { pagePolicyFlags, type StorePrivacyPolicy } from './store-members/private-provenance.ts';
import type { StoreBrain } from './store.ts';

export interface RelationshipRefreshContext {
  semantics: Record<string, 'state' | 'event'>;
  originPolicy: StorePrivacyPolicy;
}
const previous = new WeakMap<StoreBrain, RelationshipRefreshContext['semantics']>();
const roots = new WeakMap<StoreBrain, StoreBrain>();
/** Transaction handles read their own config but retain the root brain's fallback identity. */
export function bindRelationshipRefreshRoot(brain: StoreBrain, root: StoreBrain): void { roots.set(brain, root); }

export async function relationshipRefreshContext(brain: StoreBrain): Promise<RelationshipRefreshContext> {
  const identity = roots.get(brain) ?? brain;
  let semantics = previous.get(identity) ?? {};
  try {
    const engine = brain as unknown as Pick<BrainEngine, 'getConfig' | 'listConfigKeys'>;
    // silent-read-ok: match SQL pack discovery; unavailable source config retains active-pack defaults.
    const keys = await engine.listConfigKeys('schema_pack.source.').catch(err => { rethrowCapabilityRefusal(err); return [] as string[]; });
    const sources = [...new Set(keys.map(k => k.slice('schema_pack.source.'.length)).filter(Boolean))];
    const packs = await Promise.all([loadActivePackForLocalEngine(engine), ...sources.map(sourceId => loadActivePackForLocalEngine(engine, { sourceId }))]);
    if (packs.some(p => p !== null)) {
      semantics = Object.fromEntries(packRelationSemantics(packs.map(p => p?.manifest)));
      previous.set(identity, semantics);
    }
  // silent-read-ok: an unreadable pack retains only this store's prior successful semantics, matching SQL priming.
  } catch (err) { rethrowCapabilityRefusal(err); }
  const originPolicy = withoutCallerAccess(() => pagePolicyFlags('addLink', privatePagesFilterFragment('p')));
  return { semantics: { ...semantics }, originPolicy };
}
