/** Thin wrapper over @gskills/core/resolver/paths with gbrain's GBRAIN_HOME default. */
export {
  CATALOG_NAME_RE,
  CLAUDE_PLUGINS_CATALOG,
  assertCatalogName,
  catalogDir,
  catalogFile,
  logsDir,
  sessionsDir,
  skillIndexRoot,
  validCatalogName,
} from '@gskills/core/resolver/paths';
export { resolveGbrainHome as resolverHome } from './host.ts';
