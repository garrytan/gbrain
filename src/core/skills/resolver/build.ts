/** Thin wrapper over @gskills/core/resolver/build binding gbrain runtime & adapters. */
import {
  buildSkillIndex as coreBuildSkillIndex,
  catalogStatus as coreCatalogStatus,
  removeSkillIndex as coreRemoveSkillIndex,
  sessionStatus as coreSessionStatus,
  type BuildInput,
  type BuildReceipt,
  type CatalogStatus,
} from '@gskills/core/resolver/build';
import { gbrainAdapters, gbrainRuntime } from './host.ts';

export {
  RECEIPT_SCHEMA_VERSION,
  T_SHARE_ON,
  T_SHARE_KEEP,
  RACY_MTIME_MS,
  catalogHash,
  chooseVariant,
  routingFromArgv,
  buildArgs,
  listCatalogs,
  readReceipt,
  type BuildInput,
  type BuildReceipt,
  type CatalogStatus,
} from '@gskills/core/resolver/build';

export function buildSkillIndex(
  input: BuildInput,
  opts: { home?: string; now?: () => number; env?: NodeJS.ProcessEnv } = {},
): Promise<BuildReceipt> {
  return coreBuildSkillIndex(input, {
    runtime: gbrainRuntime({ home: opts.home, env: opts.env }),
    adapters: gbrainAdapters(),
    now: opts.now,
    env: opts.env,
  });
}

export function removeSkillIndex(
  name: string,
  opts: { home?: string } = {},
): Promise<{ catalog: string; removed: boolean }> {
  return coreRemoveSkillIndex(name, { runtime: gbrainRuntime({ home: opts.home }) });
}

export function catalogStatus(
  name: string,
  opts: { home?: string } = {},
): Promise<CatalogStatus> {
  return coreCatalogStatus(name, {
    runtime: gbrainRuntime({ home: opts.home }),
    adapters: gbrainAdapters(),
  });
}

export function sessionStatus(
  sessionId: string,
  opts: { home?: string; harness?: string; shadow?: boolean } = {},
) {
  return coreSessionStatus(sessionId, {
    runtime: gbrainRuntime({ home: opts.home }),
    harness: opts.harness,
    shadow: opts.shadow,
  });
}
