import { isSyncMetafile, matchesAnyGlob } from "../sync.ts";

/**
 * #7613: whether sync never imports the file at `rel` (source-relative, `/`-separated): it is under sync.exclude, or it is a
 * sync metafile at the source root, which is scaffolding in every `sync.metafile_pages` mode. A nested metafile can be a page.
 */
export function unimportedBySync(rel: string, exclude: string[]): boolean {
  return (
    (!rel.includes("/") && isSyncMetafile(rel)) || matchesAnyGlob(rel, exclude)
  );
}
