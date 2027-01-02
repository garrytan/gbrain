/**
 * The way back for a source whose pages are files too, in a folder that gbrain made itself. A page that is saved again gets its file with it. This is about
 * the others: one that is only marked private, one that comes from another source or goes to one, and a file that somebody has changed in the meantime.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { sha256 } from '../persistence/digest.ts';
import { liveFileDrift } from '../persistence/drift-conflicts.ts';
import { admitWriteInTransaction } from '../persistence/journal.ts';
import { TERMINAL_STATES, type WriteRequest } from '../persistence/model.ts';
import { getWorktreeBinding } from '../persistence/ownership.ts';
import { cleanupIntent, PAGE_MOVE_CLEANUP_INTENT } from '../persistence/page-move.ts';
import { publishesDatabaseOnly } from '../persistence/page-prepare.ts';
import { awaitExistingMaintenanceRequest, maintenancePreflight } from '../persistence/prepared-maintenance.ts';
import { writeRows } from './bring-close.ts';

interface Place { source: string; slug: string }
/** Puts a text beside the brain and says where. */
export type Keep = (name: string, bytes: Uint8Array) => string;

export class Folders {
  readonly notes: Array<{ name: string; how: string }> = [];
  private constructor(private readonly engine: BrainEngine, private readonly roots: ReadonlyMap<string, string>, private readonly keep: Keep, private readonly saveAgain: (page: Place) => Promise<void>, private readonly isCommitted: (source: string, path: string) => boolean) {}

  static async of(engine: BrainEngine, keep: Keep, saveAgain: (page: Place) => Promise<void>, isCommitted: (source: string, path: string) => boolean): Promise<Folders> {
    const roots = new Map<string, string>();
    for (const { id } of await engine.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id')) {
      const at = await getWorktreeBinding(engine, id);
      if (at?.local_path) roots.set(id, join(at.local_path, at.relative_path));
    }
    return new Folders(engine, roots, keep, saveAgain, isCommitted);
  }

  hashOf(page: Place): string | undefined {
    const root = this.roots.get(page.source), path = root === undefined ? undefined : join(root, `${page.slug}.md`);
    return path === undefined || !existsSync(path) ? undefined : sha256(readFileSync(path));
  }

  /** The hash of the file in a page's place, once a copy of it is kept. Somebody has changed it, and the page's own text gets its place. */
  async keepChanged(page: Place): Promise<string | undefined> {
    const root = this.roots.get(page.source);
    if (root === undefined) return undefined;
    const file = await liveFileDrift(this.engine, page.source, page.slug), path = join(root, file.path ?? `${page.slug}.md`);
    if (file.still_present === false || !existsSync(path)) return undefined;
    const bytes = readFileSync(path), hash = sha256(bytes);
    const kept = this.keep(`${page.source}/${page.slug}.${hash.slice(0, 8)}`, bytes);
    this.notes.push({ name: `${page.source}/${page.slug}`, how: `its file was changed in the folder while the brain was on the Rust engine, and that text is in ${kept} now` });
    return hash;
  }

  /** The file of a page that goes to another source, or gets another name, leaves the folder, unless its owner's repository has it now. Asked for in the same transaction, so one that was stopped still does it. */
  async leaving(page: Place, to: string): Promise<(tx: BrainEngine) => Promise<void>> {
    if (!this.roots.has(page.source)) return async () => undefined;
    const look = () => liveFileDrift(this.engine, page.source, page.slug);
    let file = await look();
    if (file.path !== undefined && this.isCommitted(page.source, file.path)) return async () => undefined;
    if (file.still_present) { await this.saveAgain(page); file = await look(); }
    // A field that somebody wrote into the file by hand stays in it when the page is saved, and would go with it.
    const hash = file.still_present ? await this.keepChanged(page) : file.file_hash;
    const writer = file.path === undefined || hash === undefined ? null : await maintenancePreflight(this.engine, page.source, undefined, { requireOwner: true });
    if (!writer?.binding) return async () => undefined;
    const { writer: authority, binding } = writer, intent = cleanupIntent({ path: file.path!, hash: hash! }, to);
    return async tx => {
      await admitWriteInTransaction(tx, { principal: authority.principal, requestId: randomUUID(), operation: 'submit_job', sourceId: page.source, sourceIncarnation: binding.source_incarnation, slug: page.slug, pageId: null,
        authority, callerIntent: intent, intent, worktreeId: binding.worktree_id, topologyGeneration: String(binding.topology_generation) });
    };
  }
  async left(): Promise<void> {
    for (const source of this.roots.keys()) {
      const asked = await this.engine.executeRaw<WriteRequest>(`SELECT * FROM persistence_requests WHERE source_id = $1 AND intent->>'kind' = $2 AND NOT state = ANY($3::text[]) ORDER BY sequence`, [source, PAGE_MOVE_CLEANUP_INTENT, [...TERMINAL_STATES]]);
      if (!asked.length) continue;
      const writer = await maintenancePreflight(this.engine, source, undefined, { requireOwner: true });
      for (const row of asked) await awaitExistingMaintenanceRequest(this.engine, writer!, row);
    }
  }

  /** Notes on the page's row that its file is still to be written. In the transaction that moves it, so that one that was stopped does it when it's run again. */
  async arrive(tx: BrainEngine, page: Place): Promise<void> {
    const root = this.roots.get(page.source);
    if (root === undefined || this.isCommitted(page.source, `${page.slug}.md`) || publishesDatabaseOnly(root, page.slug, { page: { deleted_at: null, source_path: null, source_uri: null } })) return;
    await tx.executeRaw('UPDATE pages SET withheld_source_path = $3 WHERE (source_id, slug) = ($1, $2) AND source_path IS NULL AND deleted_at IS NULL', [page.source, page.slug, `${page.slug}.md`]);
  }

  /** The files of pages that came from another source, and of those that were only marked private. */
  async finish(isChanged: (page: Place) => boolean): Promise<void> {
    await this.left();
    for (const source of this.roots.keys()) {
      for (let after = 0; ;) {
        const some = await this.engine.executeRaw<{ id: number; slug: string; came: boolean }>(`SELECT id, slug, withheld_source_path IS NOT NULL AS came FROM pages
          WHERE source_id = $1 AND deleted_at IS NULL AND id > $2 AND database_only_reason IS NULL AND (withheld_source_path IS NOT NULL OR frontmatter->>'visibility' = 'private') ORDER BY id LIMIT 500`, [source, after]);
        if (!some.length) break;
        for (const { slug, came } of some) if (came || isChanged({ source, slug }) && (await liveFileDrift(this.engine, source, slug)).still_present) await this.saveAgain({ source, slug });
        const came = some.filter(p => p.came).map(p => p.id);
        if (came.length) await writeRows(this.engine, tx => tx.executeRaw('UPDATE pages SET withheld_source_path = NULL WHERE id = ANY($1::int[]) AND source_path IS NOT NULL', [came]));
        after = Number(some.at(-1)!.id);
      }
    }
  }
}
