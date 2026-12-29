/**
 * The conversation archive follows a source's place in search: a session run in the checkout of a source with
 * `federated: false`, or of a private one (archived sources included), is not copied into an archive source that default search reads.
 */
import { isAbsolute, resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { canonicalizePathWithAncestors } from '../path-confine.ts';
import { newSourceJoinsDefaultSearch } from '../source-default-search.ts';
import { isSourceFederated } from '../sources-load.ts';
import { isWithinRoot } from '../sync-git.ts';
import type { ArchiveDayOutcome } from './archive.ts';

export async function archiveSourceChoice(engine: BrainEngine, sourceId: string) {
  // A dry run may ask before the archive source exists: then what creating it would choose decides.
  const archive = await engine.getSource(sourceId);
  const searched = archive ? sourceId === 'default' || isSourceFederated(archive.config) : await newSourceJoinsDefaultSearch(engine);
  const checkouts = !searched ? [] : (await engine.listAllSources({ localPathOnly: true, includeArchived: true }))
    .filter(s => isAbsolute(s.local_path!))
    .map(s => ({ id: s.id, root: canonicalizePathWithAncestors(s.local_path!), spelled: resolve(s.local_path!),
      out: s.config.federated === false || !isSourceFederated({ ...s.config, federated: true }) }));
  // The innermost checkout decides, as the disk resolves the paths; as spelled when a link is gone since. Of two sources on one folder, a searched one.
  const ownerOf = (path: string, key: 'root' | 'spelled') => checkouts.filter(c => isWithinRoot(path, c[key]))
    .sort((a, b) => b[key].length - a[key].length || Number(a.out) - Number(b.out))[0];
  const sources = new Set<string>();
  const earlier = new Set<string>();
  return {
    /** True when the session is left out: each day becomes `kept` and names a live page an earlier run wrote for it. */
    async leavesOut(cwd: string | undefined, days: ArchiveDayOutcome[], writtenSlug: (day: string) => string | undefined): Promise<boolean> {
      if (!cwd) return false;
      const owner = ownerOf(canonicalizePathWithAncestors(cwd), 'root') ?? ownerOf(resolve(cwd), 'spelled');
      if (!owner?.out) return false;
      sources.add(owner.id);
      for (const day of days) {
        const slug = writtenSlug(day.day);
        const live = slug !== undefined && await engine.getPage(slug, { sourceId }) !== null;
        if (live) earlier.add(slug);
        Object.assign(day, { status: 'kept', code: 'archive_source_not_searched', ...(live ? { slug } : {}),
          message: `the session ran in the checkout of source ${owner.id}, which is out of default search, so it is not copied into ${sourceId}` });
      }
      return true;
    },
    info: (): string[] => sources.size === 0 ? [] : [
      `sessions run in the checkout of ${[...sources].sort().join(', ')} (out of default search) are not archived into ${sourceId}, which default search reads. Your agent may delete its own copy of them (Claude Code does after 30 days); to keep them, archive into a source that is out of default search too: gbrain config set transcripts.archive.source <id>`,
      ...(earlier.size ? [`earlier runs archived ${earlier.size} of those day(s) into ${sourceId}, searchable until you delete them: ${[...earlier].sort().join(', ')}`] : []),
    ],
  };
}
