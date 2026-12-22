/**
 * `gbrain repair import-originals --source <id> [--out <new-folder>] [--json]` (#13398): the text of notes that an older
 * gbrain rewrote when it imported them. The write journal keeps what each import read, for `persistence.receipt_retention_days`
 * (30 by default) or 7 days while the journal is over its size target; an import's own bytes are proven by their hash.
 *
 * Without --out it lists every earlier text whose note is different now, and writes nothing. With --out it writes them to a
 * folder it creates, 0700 with 0600 files, and refuses one that exists or sits inside a source, where a sync would import it.
 * It never writes to a source or to the database, and it cannot tell gbrain's rewrite from an edit the owner made.
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { listImportedNoteTexts, listSourceRefs, readImportedNoteText } from '../core/engine-sql/import-originals.ts';
import { opError } from '../core/ops/contract.ts';
import { readFix } from '../core/ops/op-fix.ts';
import { relativeEscapesRoot } from '../core/path-confine.ts';
import { sha256 } from '../core/persistence/digest.ts';
import { DEFAULT_RECEIPT_RETENTION_DAYS, HOUSEKEEPING_FLOOR_DAYS, RECEIPT_RETENTION_KEY } from '../core/persistence/limits.ts';

export const IMPORT_ORIGINALS_LANE = 'import-originals';
export const REPAIR_IMPORT_ORIGINALS_HELP = '       gbrain repair import-originals --source <id> [--out <new-folder>] [--json]';
export const REPAIR_IMPORT_ORIGINALS_SUMMARY = `  import-originals
               Get back the text of notes that an older gbrain rewrote when it imported them (#13398). Lists every
               earlier text whose note is different now; --out <new-folder> also writes them there. Never writes to a
               source or the database. gbrain keeps these texts for ${DEFAULT_RECEIPT_RETENTION_DAYS} days after the import, or ${HOUSEKEEPING_FLOOR_DAYS} when its write journal is
               large. To keep them longer: gbrain config set ${RECEIPT_RETENTION_KEY} 365`;

export interface ImportOriginal { path: string; imported_at: string; note: 'differs' | 'missing'; exact?: boolean; written?: string }
export interface ImportOriginals { kind: 'import-originals'; source_id: string; originals: ImportOriginal[]; out: string | null }

export async function runRepairImportOriginals(engine: BrainEngine, opts: { source: string; out?: string }): Promise<ImportOriginals> {
  if (process.env.GBRAIN_ENFORCED_MEMBER !== undefined) {
    throw opError('permission_denied', 'gbrain repair import-originals is refused under GBRAIN_ENFORCED_MEMBER: it reads the stored text of every note of a source, private ones included.',
      'Run it as the brain host\'s operator, without GBRAIN_ENFORCED_MEMBER set.', { reason: 'member_mode_refused' });
  }
  const sources = await listSourceRefs(engine);
  const source = sources.find(({ id }) => id === opts.source);
  if (!source) throw opError('not_found', `No source ${opts.source} in this brain.`, 'gbrain sources list --json lists them.', { fix: readFix('Lists the sources.', { argv: ['gbrain', 'sources', 'list', '--json'] }) });
  const root = source.local_path;
  const out = opts.out === undefined ? null : resolve(opts.out);
  if (out !== null) assertNewFolder(out, opts.source, sources.flatMap(source => source.local_path ? [source.local_path] : []));
  const originals: ImportOriginal[] = [];
  for (const text of await listImportedNoteTexts(engine, source)) {
    const file = root === null ? null : join(root, text.path);
    const exists = file !== null && existsSync(file);
    if (exists && sha256(readFileSync(file)) === text.hash) continue;
    const found: ImportOriginal = { path: text.path, imported_at: text.at, note: exists ? 'differs' : 'missing' };
    if (out !== null) {
      const content = await readImportedNoteText(engine, source, text.id);
      const target = resolve(out, text.path.replace(/(\.mdx?)$/i, `.${text.at.replace(/[-:]/g, '')}-${text.hash.slice(0, 8)}$1`));
      if (content === null || !target.startsWith(out + sep)) continue;
      const exact = importedBytes(content, text.hash);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      writeFileSync(target, exact ?? content, { flag: 'wx', mode: 0o600 });
      Object.assign(found, { exact: exact !== null, written: target });
    }
    originals.push(found);
  }
  return { kind: IMPORT_ORIGINALS_LANE, source_id: opts.source, originals, out: originals.length ? out : null };
}

/** The journaled text with what the import had already changed undone (a dropped byte order mark, a header added above the note); null when no form of it has the hash of the file's bytes. */
function importedBytes(content: string, hash: string): string | null {
  const body = content.replace(/^---\n[\s\S]*?\n---\n/, '');
  return [content, body, body.replace(/^\n/, '')].flatMap(text => [text, `\uFEFF${text}`]).find(text => sha256(text) === hash) ?? null;
}

function assertNewFolder(out: string, source: string, roots: string[]): void {
  const fix = { fix: readFix('Lists the earlier texts; it writes nothing.', { argv: ['gbrain', 'repair', IMPORT_ORIGINALS_LANE, '--source', source] }) };
  if (existsSync(out)) throw opError('invalid_params', `--out ${out} already exists, so nothing was written.`, 'Name a folder that does not exist yet; gbrain creates it, so it can never overwrite a file.', fix);
  if (!existsSync(dirname(out))) throw opError('invalid_params', `--out ${out}: its parent folder does not exist, so nothing was written.`, `Create ${dirname(out)} first, or name a new folder inside one that exists.`, fix);
  const real = join(realpathSync(dirname(out)), basename(out));
  const inside = roots.find(root => existsSync(root) && !relativeEscapesRoot(relative(realpathSync(root), real)));
  if (inside) throw opError('invalid_params', `--out ${out} is inside the source folder ${inside}, so nothing was written.`, 'The next sync would import the recovered copies as notes. Name a new folder outside every source.', fix);
}

export function importOriginalsLines({ source_id, originals, out }: ImportOriginals): string[] {
  if (!originals.length) return [`import-originals: every text the journal still holds for source ${source_id} matches its note. Nothing to recover.`];
  return [
    ...originals.map(o => `  ${o.path}  imported ${o.imported_at}, the note ${o.note === 'missing' ? 'is gone' : 'is different now'}${o.written ? `\n    ${o.exact ? 'exact bytes' : 'text as gbrain read it, not byte for byte'}: ${o.written}` : ''}`),
    out ? `${originals.length} earlier text(s) written to ${out}. No note was changed. Compare each one with its note, copy back what you want, then run: gbrain sync --source ${source_id}`
      : `${originals.length} earlier text(s) differ from the note as it is now. gbrain cannot tell its own rewrite from your edit, so compare them. Write them to a new folder: gbrain repair ${IMPORT_ORIGINALS_LANE} --source ${source_id} --out <new-folder>`,
    `gbrain deletes these texts ${DEFAULT_RECEIPT_RETENTION_DAYS} days after the import, or ${HOUSEKEEPING_FLOOR_DAYS} when its write journal is large. To keep them longer: gbrain config set ${RECEIPT_RETENTION_KEY} 365`,
  ];
}
