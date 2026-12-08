/**
 * The files statements `gbrain files` and the file operations run (src/core/engine-sql/files-ops.ts), served from the
 * store's `files` records (rust/crates/gbrain-store/src/raw_files/ops.rs, rust/docs/store/raw_files.md). The two source
 * reads of the same module, `sourceIdExists` and `readSourceLocalPathForVerify`, are in files-sources.ts.
 *
 * Export only BrainEngine members from this file (index.ts spreads the whole module into STORE_MEMBERS).
 *
 * A write's metadata crosses as the `JSON.stringify` text of an object. The SQL binds it through `executeRawJsonb`,
 * which refuses a top-level array and a non-scalar bind value, and merges only object into object; metadata that is
 * not an object, or a bind value of another kind (undefined, an object, a symbol), refuses by name rather than guess.
 * A text with a NUL byte refuses too, as files-sources.ts does.
 *
 * The readable reads send the caller's page policy when `excludePrivate` is true (`storePagePolicy`); PGLite renders
 * `privatePagesFilterForCaller` over the file's page, and the store applies it to the page by id and to every page
 * at the file's slug. A caller whose policy the store cannot read refuses with `engine_capability_missing`.
 */
import type { BrainEngine } from '../../engine.ts';
import { withDates } from '../store-codec.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import type { StoreBrain } from '../store.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

type Row = Record<string, unknown>;

function text(member: string, name: string, value: string): string {
  if (value.includes('\0')) refuseMember(member, `${name} with a NUL byte`);
  return value;
}

function listRows(brain: StoreBrain, member: string, kind: 'verify'): Promise<Row[]> {
  return storeCall({ member }, async () => ((await brain.listFileRows(kind)) as Row[]).map(row => withDates(row, ['created_at'])));
}

export const listFileRowsForVerify: Member<'listFileRowsForVerify'> = brain => listRows(brain, 'listFileRowsForVerify', 'verify');

export const readPageIdInSource: Member<'readPageIdInSource'> = (brain, slug, sourceId) =>
  storeCall({ member: 'readPageIdInSource' }, () => brain.readPageIdInSource(text('readPageIdInSource', 'slug', slug), text('readPageIdInSource', 'source id', sourceId)));
