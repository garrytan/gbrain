/** Thin wrapper over @gskills/core/resolver openCatalog binding gbrain runtime & adapters. */
import {
  openCatalog as coreOpenCatalog,
  type CatalogHandle,
  type CatalogHandleOptions as CoreCatalogHandleOptions,
  type CatalogTurnOptions,
} from '@gskills/core/resolver';
import { gbrainRuntimeOrThrow } from './errors.ts';
import { gbrainAdapters } from './host.ts';

export type { CatalogHandle, CatalogTurnOptions };
export type CatalogHandleOptions = Omit<CoreCatalogHandleOptions, 'runtime' | 'adapters'> & {
  home?: string;
};

export function openCatalog(catalogs: string[], opts: CatalogHandleOptions = {}): CatalogHandle {
  const { home, ...rest } = opts;
  const adapters = gbrainAdapters();
  const initialRuntime = gbrainRuntimeOrThrow({ home, env: opts.env });
  if (home !== undefined) {
    return coreOpenCatalog(catalogs, { ...rest, runtime: initialRuntime, adapters });
  }
  const byRoot = new Map<string, CatalogHandle>([
    [initialRuntime.paths.stateRoot, coreOpenCatalog(catalogs, { ...rest, runtime: initialRuntime, adapters })],
  ]);
  return {
    async resolve(input, turn) {
      const runtime = turn?.env ? gbrainRuntimeOrThrow({ env: turn.env }) : initialRuntime;
      let inner = byRoot.get(runtime.paths.stateRoot);
      if (!inner) {
        inner = coreOpenCatalog(catalogs, { ...rest, env: turn?.env ?? opts.env, runtime, adapters });
        byRoot.set(runtime.paths.stateRoot, inner);
      }
      return inner.resolve(input, turn);
    },
    close() {
      for (const inner of byRoot.values()) inner.close();
      byRoot.clear();
    },
  };
}
