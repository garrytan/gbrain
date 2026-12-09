/** Thin wrapper over @gskills/core/resolver error exports. */
import { ResolverError, type HostRuntimeData, type ResolverErrorCode } from '@gskills/core/resolver';
import { gbrainRuntime, type GbrainRuntimeOpts } from './host.ts';
export { ResolverError, type ResolverErrorCode };

export function gbrainRuntimeOrThrow(opts?: GbrainRuntimeOpts): HostRuntimeData {
  try {
    return gbrainRuntime(opts);
  } catch (e) {
    if (e instanceof ResolverError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new ResolverError('skill_resolver_config_invalid', msg, {
      suggestion: 'Set GBRAIN_HOME to an absolute directory path without .. segments (or unset it to use ~/.gbrain).',
    });
  }
}

export const USAGE_CODES: ReadonlySet<ResolverErrorCode> = new Set([
  'skill_catalog_unknown',
  'skill_resolve_no_input',
  'skill_resolve_invalid_input',
  'skill_source_invalid',
]);

export interface ResolverFix {
  suggestion: string;
  argv?: string[];
}

export function shellQuote(a: string): string {
  return /^[A-Za-z0-9_\-./:=@,+]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`;
}
