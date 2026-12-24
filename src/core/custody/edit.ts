/**
 * `gbrain custody edit`: a credential opens in an editor as text and is encrypted again when it is saved. The text is only
 * ever in memory: see `edit-session.ts`. The stored version stays as it is until a save is complete.
 *
 * A credential with a native file has its value there, so only its description opens. gbrain never writes that file.
 */
import type { CustodyDirs } from './change.ts';
import { checkContent } from './content.ts';
import { ownerAcceptsLoss, type Cover } from './cover.ts';
import { DocumentError, newDocumentText, readDocument, textToEdit, type CredentialDocument } from './document.ts';
import type { Edited } from './edit-session.ts';
import { openVersion, requireId, safetyNotices, storeVersion, summaryOf, type EntrySummary, type HeldElsewhere, type Notice } from './entries.ts';
import { custodyError, invalid, isCustodyError } from './errors.ts';
import { mayGo } from './seal.ts';
import { shellPath } from './shown.ts';
import { currentPath, keptOut, openStore, stopsBackup, withStore, type Session } from './state.ts';
import { StoppedError } from './stop.ts';
import { FILE_TYPES, type CredentialType, type CustodyState, type IndexEntry } from './types.ts';

export interface EditInput {
  id: string; /** Makes a new credential of this type. */ type: CredentialType | null;
  open: (name: string, text: Buffer) => Promise<Edited>;
  /** Shows one line to the owner. */
  tell: (line: string) => void;
  agrees: (question: string) => Promise<boolean>;
  storage: string | null;
  heldElsewhere: HeldElsewhere;
}
/** What the edit left on this computer, over all the times that the text was opened. */
export interface EditLeft { folders: string[]; kept: string[]; processes: number[] }
export interface EditResult { id: string; changed: boolean; entry: EntrySummary | null; notices: Notice[]; left: EditLeft | null }

const REASONS: Partial<Record<DocumentError['reason'], string>> = {
  bad_yaml: 'This is not readable YAML', unknown_field: 'There is no such field', unsupported_version: 'version has to stay 1', id_mismatch: 'The id can\'t be changed here',
  contains_secret: 'A secret belongs only in the value', too_large: 'This is too long', backup_not_supported: 'This type can\'t be in a backup', wrong_content: 'This isn\'t right',
};
const saysWhy = ({ reason, line, field }: DocumentError): string => `${REASONS[reason] ?? 'This can\'t be stored'}${field ? ` (${field})` : ''}${line === null ? '' : `, line ${line}`}.`;

const entryIn = (state: CustodyState, id: string): IndexEntry | null => state.credentials.find(entry => entry.id === id) ?? null;
/** What opens, and what the saved text is compared with. */
async function opened(session: Session, { id, type }: EditInput): Promise<{ entry: IndexEntry | null; base: CredentialDocument | null; text: string }> {
  const entry = entryIn(session.state, id);
  if (session.state.unverified.some(record => record.id === id)) throw custodyError('custody_exists', 'A restored credential with this name is waiting to be accepted.', { next: `Preview it with gbrain custody accept ${id}.`, detail: { id } });
  if (entry && type) throw custodyError('custody_exists', 'A credential with this name already exists.', { next: 'Leave out --type to edit it.', detail: { id } });
  if (!entry && !type) throw custodyError('custody_not_found', 'There is no credential with that name.', { next: 'Run gbrain custody list. To make a new one, add --type.', detail: { id } });
  if (!entry) return { entry, base: null, text: `${newDocumentText({ id, type: type!, remote: null, path: null })}${type === 'rclone_config' ? 'source:\n  remote: \n' : ''}value: |\n  \n` };
  const base = (await openVersion(session, session.machine.identity, entry.current, currentPath(session.dirs, id))).document;
  return { entry, base, text: textToEdit(base, entry.current.excluded) };
}

/** `backup:` is the owner's own word here, so only another credential for the same file can still speak against it. */
const withoutThis = (state: CustodyState, id: string): CustodyState => ({ ...state, credentials: state.credentials.filter(entry => entry.id !== id) });

/** The saved text as a credential, or the reason why it isn't one. Never repeats any of it. */
function checked(text: Buffer, input: EditInput, base: CredentialDocument | null): CredentialDocument & { value: Buffer | null } {
  const string = text.toString('utf8');
  if (!Buffer.from(string).equals(text)) throw new DocumentError('bad_yaml');
  const document = readDocument(string.endsWith('\n') ? string : `${string}\n`, input.id), { descriptor } = document;
  if (descriptor.type !== (base?.descriptor.type ?? input.type)) throw invalid('The type can\'t be changed here.');
  if (base ? (['path', 'remote', 'vault', 'harness', 'grant'] as const).some(name => descriptor[name] !== base.descriptor[name]) : descriptor.path !== null) throw invalid('The source can\'t be changed here. Store the credential under a new name with gbrain custody put --source.');
  if (base && base.descriptor.path !== null) {
    if (document.value) throw invalid(`The value belongs in ${shellPath(base.descriptor.path)}, which programs read. Take it out here, change that file, and run gbrain custody reload.`);
    return { ...document, value: base.value };
  }
  if (FILE_TYPES.has(descriptor.type) && !document.value) throw invalid('The value is missing.');
  if (document.value) checkContent(descriptor.type, document.value, descriptor.remote);
  return document;
}

export const leftText = ({ folders, kept, processes }: EditLeft): string => [
  ...(kept.length ? [`Somebody saved more files in the private folder of the edit, and gbrain did not delete them: ${kept.map(shellPath).join(' ')}. They are only in memory and can hold readable text. Copy what you need.`] : []),
  ...(folders.length ? [`Delete the folder when you don't need it: ${folders.map(shellPath).join(' ')}. ${kept.length ? '' : 'It can hold readable text.'}`.trim()] : []),
  ...(processes.length ? [`These processes still run or use it: ${processes.join(' ')}.`] : []),
].join(' ');

/** Edits one credential, or makes a new one. Asks before an older version goes that no proven backup holds. */
export async function editCredential(dirs: CustodyDirs, input: EditInput): Promise<EditResult> {
  requireId(input.id);
  if (input.type && !FILE_TYPES.has(input.type)) throw invalid('Use --type ssh_private_key, secret_file or rclone_config.', { detail: { field: 'type' } });
  let before = await opened(await openStore(dirs), input), text = Buffer.from(before.text);
  if (before.base && before.base.descriptor.path !== null) input.tell(`Programs read this credential from ${shellPath(before.base.descriptor.path)}, so only its description opens here. To change the value, change that file. gbrain stores it again by itself, or at once with gbrain custody reload.`);
  /** The versions whose loss the owner agreed to. */
  let agreed: string | null = null;
  const older = (entry: IndexEntry | null): string => (entry?.previous ?? []).map(old => old.version_id).join();
  const agreeTo = async (entry: IndexEntry): Promise<void> => {
    const going = entry.previous.map(old => `${old.version_id} from ${old.updated_at.slice(0, 10)}`), many = going.length > 1;
    if (!await input.agrees(`Saving an edit deletes ${many ? `all ${going.length} older versions` : 'the older version'} of ${input.id}: ${going.join(', ')}. ${many ? 'Not each of them is in a proven backup.' : 'No backup of it is proven.'} Only the version in use now is kept beside the new one. Continue?`)) throw custodyError('custody_unprotected_loss', `The older version${many ? 's were' : ' was'} kept, so nothing was edited.`, { detail: { id: input.id, versions: entry.previous.map(old => old.version_id) } });
    agreed = older(entry);
  };
  if (before.entry && !mayGo((await openStore(dirs)).state, before.entry, input.storage)) await agreeTo(before.entry);
  const left: EditLeft = { folders: [], kept: [], processes: [] }, ended = (result: Omit<EditResult, 'id' | 'left'>): EditResult => ({ id: input.id, ...result, left: left.folders.length + left.kept.length + left.processes.length > 0 ? left : null });
  for (;;) {
    const done = await input.open(`${input.id}.yaml`, text);
    if (done.end === 'unsafe') throw custodyError('custody_edit_unsafe', done.why === 'no_memory_folder' ? 'There is no private place in memory for the open text.' : 'The editor could not be started safely.', { reason: done.why ?? 'no_supervisor', next: `Pipe the new value in: gbrain custody put ${input.id} --type ${before.entry?.current.type ?? input.type} --stdin${before.entry ? ' --replace, when the owner agrees to replace it' : ''}.` });
    const just: EditLeft = { folders: done.left.folder ? [done.left.folder] : [], kept: done.left.kept ?? [], processes: done.left.processes };
    if (just.folders.length + just.processes.length > 0) input.tell(`The edit left something behind. ${leftText(just)}`);
    left.folders.push(...just.folders); left.kept.push(...just.kept); left.processes.push(...just.processes);
    if (done.end === 'stopped') throw new StoppedError('Nothing was stored');
    const isSame = done.text !== null && (done.text.equals(text) && text.equals(Buffer.from(before.text)) || done.text.equals(Buffer.from(before.text)));
    if (done.end === 'failed' && (isSame || done.text !== null && !await input.agrees('The editor ended with an error after it had saved. Use what it saved?'))) throw custodyError('custody_edit_invalid', 'The editor ended with an error, so nothing was stored.', { reason: 'editor_failed', next: `Run gbrain custody edit ${input.id} again.`, detail: { id: input.id } });
    if (isSame) return ended({ changed: false, entry: null, notices: [] });
    const again = async (why: string): Promise<boolean> => { input.tell(why); return input.agrees('Nothing was stored yet. Open the text again?'); };
    if (done.text === null) throw custodyError('custody_edit_invalid', 'The editor left no text that gbrain can read.');
    text = Buffer.from(done.text);
    let document: CredentialDocument;
    try { document = checked(text, input, before.base); }
    catch (error) {
      const why = error instanceof DocumentError ? saysWhy(error) : isCustodyError(error, 'custody_input_invalid') ? error.message : null;
      if (why === null) throw error;
      if (await again(why)) continue;
      throw custodyError('custody_edit_invalid', why, { detail: { id: input.id, ...(error instanceof DocumentError ? { line: error.line } : {}) } });
    }
    const now = await openStore(dirs), others = withoutThis(now.state, input.id), { backup, path } = document.descriptor;
    if (backup && before.entry?.current.excluded && keptOut(others, input.id, path)) {
      const names = others.credentials.filter(({ current }) => current.excluded && current.described_path === path).map(item => item.id), why = `This file stays out of backups, because another credential for it is kept out too: ${names.join(', ')}. Remove that one first with gbrain custody remove, or leave backup: false here.`;
      if (await again(why)) continue;
      throw custodyError('custody_edit_invalid', why, { detail: { id: input.id } });
    }
    const stops = backup || entryIn(now.state, input.id)?.current.excluded ? [] : stopsBackup(others, input.id, path);
    if (stops.length > 0 && !await input.agrees(`Programs read ${stops.join(', ')} from the same file, so ${stops.length === 1 ? 'it stays' : 'they stay'} out of backups too. Continue?`)) throw custodyError('custody_edit_invalid', 'Nothing was stored.', { detail: { id: input.id } });
    const entry = entryIn(now.state, input.id), isStill = (there: IndexEntry | null): boolean => there?.current.version_id === before.entry?.current.version_id && older(there) === older(entry);
    let cover: Cover | null = null;
    if (isStill(entry) && entry && entry.previous.length > 0) {
      if (mayGo(now.state, entry, input.storage)) cover = await input.heldElsewhere(now.state, entry.previous);
      if (!cover && agreed !== older(entry)) await agreeTo(entry);
      cover ??= ownerAcceptsLoss();
    }
    const stored = await withStore(dirs, async session => {
      const { state } = session, there = entryIn(state, input.id);
      if (!isStill(there) || state.unverified.some(record => record.id === input.id)) return null;
      const { value, descriptor } = document, facts = value ? checkContent(descriptor.type, value, descriptor.remote) : null;
      const { state: next, record } = await storeVersion(session, {
        id: input.id, type: descriptor.type, bytes: value ?? Buffer.alloc(0), text: document.text, filename: before.base?.meta?.filename ?? null, mode: null, facts, existing: there, from: null, excluded: !descriptor.backup || keptOut(withoutThis(state, input.id), input.id, descriptor.path),
        seen: before.base && before.base.descriptor.path !== null ? [] : [{ path: null, stat: null }],
      }, 'edit', cover);
      return { entry: summaryOf(next, record, input.storage), notices: await safetyNotices(next, record, input.storage) };
    });
    if (stored) return ended({ changed: true, ...stored });
    // The text stays, and the next save is compared with what is stored now.
    before = await opened(await openStore(dirs), { ...input, type: entryIn((await openStore(dirs)).state, input.id) ? null : input.type });
    if (!await again('Another command changed this credential meanwhile. Your text would replace that change.')) throw custodyError('custody_edit_conflict', 'Another command changed this credential during the edit, and that change was kept.', { detail: { id: input.id } });
  }
}
