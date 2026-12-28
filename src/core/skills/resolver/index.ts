/**
 * gbrain's general-purpose skill resolver (library entry; also published
 * as `gbrain/skill-resolver` and as a prebuilt, dependency-free Node bundle).
 *
 * Thin wrapper over @gskills/core/resolver binding gbrain's runtime identity,
 * GBRAIN_VERSION, bundled skills source, and dormancy activation hook.
 */
import {
  gcSkillSessions as coreGcSkillSessions,
  resetSkillSession as coreResetSkillSession,
} from '@gskills/core/resolver';
import { gbrainRuntimeOrThrow } from './errors.ts';

export { buildSkillIndex, catalogStatus, listCatalogs, removeSkillIndex, sessionStatus, type BuildInput, type BuildReceipt, type CatalogStatus } from './build.ts';
export { resolveSkills, normalizeTurnInput, errorTurnOutput, SCHEMA_VERSION, EXCLUDE_MAX, MATCH_STRENGTHS, type Explain, type MatchStrength, type ResolveOptions, type ResolveResult, type Suggestion, type TurnInput, type TurnOutput } from './resolve.ts';
export { commitSessionAsync, HARNESSES, BLOCK_TOKEN_CAP, RESOLVER_FEATURES, type TurnDelta } from '@gskills/core/resolver';
export { noteActivated } from '@gskills/core/dormancy';
export { openCatalog, type CatalogHandle, type CatalogHandleOptions, type CatalogTurnOptions } from './handle.ts';
export { buildSkillIndexOffThread } from './build-thread.ts';
export { readDeclaredJobs, type DeclaredJob } from './declared-jobs.ts';
export { VERSION as GBRAIN_VERSION } from '../../../version.ts';
export { ResolverError, type ResolverErrorCode } from './errors.ts';
export { resolverHome } from './paths.ts';

export async function gcSkillSessions(opts: { home?: string; now?: number } = {}): Promise<number> {
  return coreGcSkillSessions({ runtime: gbrainRuntimeOrThrow({ home: opts.home }), now: opts.now });
}

export async function resetSkillSession(sessionId: string, opts: { home?: string; harness?: string; shadow?: boolean } = {}): Promise<void> {
  await coreResetSkillSession(sessionId, {
    runtime: gbrainRuntimeOrThrow({ home: opts.home }),
    harness: opts.harness,
    shadow: opts.shadow,
  });
}
