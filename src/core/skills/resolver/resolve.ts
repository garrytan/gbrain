/** Thin wrapper over @gskills/core/resolver resolveSkills binding gbrain runtime & adapters. */
import {
  errorTurnOutput as coreErrorTurnOutput,
  resolveSkills as coreResolveSkills,
  type ResolveOptions as CoreResolveOptions,
  type ResolveResult,
  type ResolverError,
  type TurnInput,
  type TurnOutput,
} from '@gskills/core/resolver';
import { VERSION } from '../../../version.ts';
import { gbrainRuntimeOrThrow } from './errors.ts';
import { gbrainAdapters } from './host.ts';

export {
  normalizeTurnInput,
  SCHEMA_VERSION,
  EXCLUDE_MAX,
  MATCH_STRENGTHS,
  type Explain,
  type MatchStrength,
  type ResolveResult,
  type Suggestion,
  type TurnInput,
  type TurnOutput,
} from '@gskills/core/resolver';
export { TOP_K_DEFAULT, TOP_K_MAX } from '@gskills/core/resolver/limits';

export const MESSAGE_CAP_BYTES = 8192;
export const RESUGGEST_AFTER_TURNS = 10;
export const STAT_CHECK_INTERVAL_MS = 60_000;
export const STAT_CHECK_SLICE = 1024;

export type ResolveOptions = Omit<CoreResolveOptions, 'runtime' | 'adapters'> & {
  home?: string;
};

export function errorTurnOutput(err: ResolverError, opts: { shadow?: boolean; catalog?: string | null } = {}): TurnOutput {
  return coreErrorTurnOutput(err, { hostVersion: VERSION, ...opts });
}

export async function resolveSkills(rawInput: TurnInput | unknown, opts: ResolveOptions = {}): Promise<ResolveResult> {
  const { home, ...rest } = opts;
  return coreResolveSkills(rawInput, {
    ...rest,
    runtime: gbrainRuntimeOrThrow({ home, env: opts.env }),
    adapters: gbrainAdapters(),
  });
}
