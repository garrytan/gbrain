/**
 * `gbrain repair import-originals --source <id> [--out <new-folder>] [--json]` (#13398): the text of notes that an older
 * gbrain rewrote when it imported them. The write journal keeps what each import read, for `persistence.receipt_retention_days`
 * (30 by default) or 7 days while the journal is over its size target; an import's own bytes are proven by their hash.
 *
 * Without --out it lists every earlier text whose note is different now, and writes nothing. With --out it writes them to a
 * folder it creates, 0700 with 0600 files, and refuses one that exists or sits inside a source or its Git checkout, where a
 * sync would import it or a commit would share it. It asks again where the folder is once it is there, and before each file
 * whether a link leads out of it. Each note gets a folder of its own name, which holds its texts by date.
 * It never writes to a source or to the database, and it cannot tell gbrain's rewrite from an edit the owner made.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { listImportedNoteTexts, listSourceRefs, readImportedNoteText, type SourceRef } from '../core/engine-sql/import-originals.ts';
import { opError } from '../core/ops/contract.ts';
import { readFix } from '../core/ops/op-fix.ts';
import { canonicalizePathWithAncestors, isHostAbsolutePath, relativeEscapesRoot } from '../core/path-confine.ts';
import { sha256 } from '../core/persistence/digest.ts';
import { existingHostIdFor } from '../core/persistence/identity.ts';
import { DEFAULT_RECEIPT_RETENTION_DAYS, HOUSEKEEPING_FLOOR_DAYS, RECEIPT_RETENTION_KEY } from '../core/persistence/limits.ts';
import { gitRootAbove } from './access-serves.ts';

export const IMPORT_ORIGINALS_LANE = 'import-originals';
export const REPAIR_IMPORT_ORIGINALS_HELP = '       gbrain repair import-originals --source <id> [--out <new-folder>] [--json]';
export const REPAIR_IMPORT_ORIGINALS_SUMMARY = `  import-originals
               Get back the text of notes that an older gbrain rewrote when it imported them (#13398). Lists every
               earlier text whose note is different now; --out <new-folder> also writes them there. Never writes to a
               source or the database. gbrain keeps these texts for ${DEFAULT_RECEIPT_RETENTION_DAYS} days after the import, or ${HOUSEKEEPING_FLOOR_DAYS} when its write journal is
               large. To keep them longer: gbrain config set ${RECEIPT_RETENTION_KEY} 365`;

/** `note`: `unknown` when this machine has no folder for the source. `deleted`: the journal gave the text up before --out could write it. */
export interface ImportOriginal { path: string; imported_at: string; note: 'differs' | 'missing' | 'unknown'; exact?: boolean; written?: string; deleted?: true }
export interface ImportOriginals { kind: 'import-originals'; source_id: string; originals: ImportOriginal[]; out: string | null }

export async function runRepairImportOriginals(engine: BrainEngine, opts: { source: string; out?: string }): Promise<ImportOriginals> {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) {
    throw opError('permission_denied', 'gbrain repair import-originals is refused under GBRAIN_ENFORCED_MEMBER: it reads the stored text of every note of a source, private ones included.',
      'Run it as the brain host\'s operator, without GBRAIN_ENFORCED_MEMBER set.', { reason: 'member_mode_refused' });
  }
  const sources = await listSourceRefs(engine, existingHostIdFor(engine));
  const source = sources.find(({ id }) => id === opts.source);
  if (!source) throw opError('not_found', `No source ${opts.source} in this brain.`, 'gbrain sources list --json lists them.', { fix: readFix('Lists the sources.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  const checkout = await engine.getConfig('sync.repo_path');
  const configured = checkout && isHostAbsolutePath(checkout) ? checkout : null;
  const [root = null] = foldersOf(source, configured);
  const out = opts.out === undefined ? null : resolve(opts.out);
  const roots = [...sources.flatMap(each => foldersOf(each, configured)), ...(configured ? [configured] : [])];
  if (out !== null) assertNewFolder(out, opts.source, roots);
  let folder: string | null = null;
  const originals: ImportOriginal[] = [];
  for (const text of await listImportedNoteTexts(engine, source)) {
    if (relativeEscapesRoot(join(text.path)) || !/^[0-9a-f]{64}$/.test(text.hash)) throw opError('storage_error', `The journal holds an import that names no note inside the source folder (${text.path}), so gbrain stopped there.`, 'Run gbrain doctor --json and report this.');
    const file = root === null ? null : join(root, text.path);
    const exists = file !== null && statSync(file, { throwIfNoEntry: false })?.isFile() === true;
    if (exists && sha256(readFileSync(file)) === text.hash) continue;
    const found: ImportOriginal = { path: text.path, imported_at: text.at, note: exists ? 'differs' : root === null ? 'unknown' : 'missing' };
    originals.push(found);
    const content = out === null ? null : await readImportedNoteText(engine, source, text.id);
    if (out === null) continue;
    if (content === null) { found.deleted = true; continue; }
    folder ??= createFolder(out, opts.source, roots);
    const target = resolve(folder, text.path, `${text.at.replace(/[-:]/g, '')}-${text.hash.slice(0, 8)}${extname(text.path)}`);
    const exact = importedBytes(content, text.hash);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    if (!target.startsWith(folder + sep) || realpathSync(dirname(target)) !== dirname(target)) throw opError('storage_error', `${dirname(target)} is a link now, so gbrain stopped writing.`, `Something changed ${out} while gbrain wrote to it. Remove that folder and name a new one.`);
    writeFileSync(target, exact ?? content, { flag: 'wx', mode: 0o600 });
    Object.assign(found, { exact: exact !== null, written: join(out, relative(folder, target)) });
  }
  return { kind: IMPORT_ORIGINALS_LANE, source_id: opts.source, originals, out: originals.some(({ written }) => written) ? out : null };
}

/** A source's folders on this machine, the one its imports write to first; the default source can have only the configured checkout. */
function foldersOf(source: SourceRef, configured: string | null): string[] {
  const own = [source.bound_root !== null ? join(source.bound_root, source.relative_path ?? '') : null, source.local_path].filter(folder => folder !== null);
  return own.length || source.id !== 'default' || !configured ? own : [configured];
}

/** The journaled text with what the import had already changed undone (Windows line endings, a dropped byte order mark, a header added above the note); null when no form of it has the hash of the file's bytes. */
function importedBytes(content: string, hash: string): string | null {
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, '');
  return [content, body, body.replace(/^\n/, '')].flatMap(text => [text, text.replace(/\r?\n/g, '\r\n')]).flatMap(text => [text, `\uFEFF${text}`]).find(text => sha256(text) === hash) ?? null;
}

const listFix = (source: string) => ({ fix: readFix('Lists the earlier texts; it writes nothing.', { argv: ['gbrain', 'repair', IMPORT_ORIGINALS_LANE, '--source', source] }) });
const outExists = (out: string, source: string) => opError('invalid_params', `--out ${out} already exists, so nothing was written.`, 'Name a folder that does not exist yet; gbrain creates it, so it can never overwrite a file.', listFix(source));

function assertNewFolder(out: string, source: string, roots: string[]): void {
  if (existsSync(out)) throw outExists(out, source);
  if (!existsSync(dirname(out))) throw opError('invalid_params', `--out ${out}: its parent folder does not exist, so nothing was written.`, `Create ${dirname(out)} first, or name a new folder inside one that exists.`, listFix(source));
  assertOutside(canonicalizePathWithAncestors(out), out, source, roots);
}

/** Creates `out` and returns where it really is. A folder or link somebody put there since the first check is refused, and so is a place a changed parent folder leads to. */
function createFolder(out: string, source: string, roots: string[]): string {
  try { mkdirSync(out, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw outExists(out, source);
    throw error;
  }
  const real = realpathSync(out);
  if (real !== join(realpathSync(dirname(out)), basename(out))) throw outExists(out, source);
  try { assertOutside(real, out, source, roots); } catch (error) { rmdirSync(real); throw error; }
  return real;
}

function assertOutside(real: string, out: string, source: string, roots: string[]): void {
  const inside = roots.map(canonicalizePathWithAncestors).flatMap(root => [root, gitRootAbove(root)]).find(root => root !== null && !relativeEscapesRoot(relative(root, real)));
  const around = roots.map(canonicalizePathWithAncestors).find(root => !relativeEscapesRoot(relative(real, root)));
  if (around && !inside) throw opError('invalid_params', `--out ${out} would hold the source folder ${around}, which is missing right now, so nothing was written.`, 'The next sync could import the recovered copies as notes. Name a new folder outside every source.', listFix(source));
  if (inside) throw opError('invalid_params', `--out ${out} is inside the source folder or Git checkout ${inside}, so nothing was written.`, 'The next sync could import the recovered copies as notes, and a commit could share them. Name a new folder outside every source.', listFix(source));
}

const NOTE_NOW = { differs: 'the note is different now', missing: 'the note is gone', unknown: 'not compared, because this machine has no folder for the source' } as const;

export function importOriginalsLines({ source_id, originals, out }: ImportOriginals): string[] {
  if (!originals.length) return [`import-originals: every text the journal still holds for source ${source_id} matches its note. Nothing to recover here. It does not list text that was committed to Git: that is in the Git history.`];
  const written = originals.filter(original => original.written).length;
  const gone = originals.filter(original => original.deleted).length;
  return [
    ...originals.map(o => `  ${o.path}  imported ${o.imported_at}, ${NOTE_NOW[o.note]}${o.written ? `\n    ${o.exact ? 'exact bytes' : 'text as gbrain read it, not byte for byte'}: ${o.written}` : ''}`),
    out ? `${written} earlier text(s) written to ${out}. No note was changed. Compare each one with its note and copy back what you want. In a Git checkout, commit it. Then run: gbrain sync --source ${source_id}`
      : gone ? 'Nothing was written.' : `${originals.length} earlier text(s) differ from the note as it is now. gbrain cannot tell its own rewrite from your edit, so compare them. Write them to a new folder: gbrain repair ${IMPORT_ORIGINALS_LANE} --source ${source_id} --out <new-folder>`,
    ...(gone ? [`${gone} text(s) were not written, because gbrain deleted them from its journal while this ran.`] : []),
    `gbrain deletes these texts ${DEFAULT_RECEIPT_RETENTION_DAYS} days after the import, or ${HOUSEKEEPING_FLOOR_DAYS} when its write journal is large. To keep them longer: gbrain config set ${RECEIPT_RETENTION_KEY} 365`,
  ];
}
