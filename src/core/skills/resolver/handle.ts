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
  return coreOpenCatalog(catalogs, {
    ...rest,
    runtime: gbrainRuntimeOrThrow({ home, env: opts.env }),
    adapters: gbrainAdapters(),
  });
}
