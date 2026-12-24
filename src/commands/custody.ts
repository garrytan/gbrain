/**
 * gbrain custody: encrypted credentials, one file each, with a machine key and an independent recovery key.
 *
 * No secret or key is ever accepted as an argument or printed, and no refusal repeats what was typed: an argument in the
 * wrong place may be the secret itself. Options are parsed here, before any shared flag checker could print one.
 */
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { applyAccept, previewAccept, type AcceptInput, type AcceptRow, type Proof } from '../core/custody/accept.ts';
import {
  countedPlace, applyRestore, backupStore, keptBundles, listStorage, openBundle, previewRestore, readBundleFile, readStoredBundle,
  type BackupResult, type Older, type RestoreInput, type StoreTarget,
} from '../core/custody/bundle.ts';
import { writeState } from '../core/custody/change.ts';
import { contentsOf, discard, heldInStorage, ownerAcceptsLoss } from '../core/custody/cover.ts';
import { checkDestination, resolveReal } from '../core/custody/destination.ts';
import { modeText } from '../core/custody/document.ts';
import {
  EXPLAIN_UNPROTECTED, initStore, initWithExistingKey, previewHash, previewRemove, putCredential, readCredential, readInputFile, removeCredential, replaceMachineKey,
  requireId, rotateRecoveryKey, safetyNotices, summaryOf, type GivenKey, type HeldElsewhere, type Notice,
} from '../core/custody/entries.ts';
import { sealedDigest } from '../core/custody/envelope.ts';
import { custodyError, invalid, isCustodyError, type CustodyError } from '../core/custody/errors.ts';
import { custodyFailure } from '../core/custody/failure.ts';
import { examineStore, listCredentials, statusOf, storeSummary } from '../core/custody/inspect.ts';
import { parseRecoveryKey, readRecoveryKeyFile } from '../core/custody/keys.ts';
import { openFolder } from '../core/custody/folder.ts';
import { recordUse } from '../core/custody/log.ts';
import { leftovers, othersText, sayAnswered, settleOutputs, writeOutput } from '../core/custody/output.ts';
import { requireOwnerOnly } from '../core/custody/owner-only.ts';
import { forgetElsewhere, leftoverNotice, readableLeft, readableNotice } from '../core/custody/readable.ts';
import { stopAsked, StoppedError, watchStops } from '../core/custody/stop.ts';
import { configuredDestination, configuredTarget, destinationRules, inSourceFolder, knownSources, refuseKeyInGbrain, reservedIfKnown, reservedPlaces, storageConfigured, type OpenEngine } from '../core/custody/places.ts';
import { actionsOf, grantText, readPolicy } from '../core/custody/policy.ts';
import { checkProtected, confirmRecovery } from '../core/custody/recovery.ts';
import { resolveStored } from '../core/custody/resolver.ts';
import { blockedNotice, unusableNotice, type SealReport } from '../core/custody/seal.ts';
import { startOver } from '../core/custody/start-over.ts';
import { allOldStores, custodyDirs, isFolder, keysOfOldStore, openStore, readState, storeStatus, switchPath, withStore, withStoreLock } from '../core/custody/state.ts';
import { shellPath, visible } from '../core/custody/shown.ts';
import { refuseTypedKeys } from '../core/custody/typed-key.ts';
import { CREDENTIAL_TYPES, type CredentialType } from '../core/custody/types.ts';
import { requireUnnamed } from '../core/custody/unnamed.ts';
import { editCredential, leftText, type EditInput } from '../core/custody/edit.ts';
import { BESIDE_EDITOR, openInEditor, runBesideEditor } from '../core/custody/edit-session.ts';
import { pickEditor } from '../core/custody/editor.ts';
import { swapIsReadable } from '../core/custody/memory-folder.ts';
import { countSignIns, sealAll, sealAndUpload, uploadIfOn, type Upkeep } from '../core/custody/upkeep.ts';
import { selfInvocation } from './upgrade-restart.ts';
import { ownerWriteAgentMarker, promptLineStderr, readHidden, readStdinBounded } from '../core/interaction.ts';

export interface CustodyDeps {
  /** Opens the brain only to read its list of source folders. */
  openEngine?: OpenEngine | null;
  /** Replaces the configured storage in tests. Undefined reads the configuration. */
  target?: StoreTarget | null;
  /** True when a person is at this terminal. */
  person?: boolean;
  askHidden?: (prompt: string) => Promise<Buffer | null>;
  ask?: (prompt: string) => Promise<string | null>;
  /** Replaces the editor in tests. */
  open?: EditInput['open'];
  stdin?: () => Promise<Buffer>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

const USAGE = `gbrain custody: encrypted credentials for this machine

Look
  gbrain custody list
  gbrain custody status [<id>] [--require-protected]
  gbrain custody doctor [--grant <id> --principal <who>]   with both, prints a grant for the policy file

Set up
  gbrain custody init --recovery-out <file> [--machine-key <path>]
  gbrain custody init --use-existing <KEY> [--machine-key <path>]
  gbrain custody init --start-over (--recovery-out <file> | --use-existing <KEY>) [--machine-key <path>]
  gbrain custody recovery confirm <KEY>
  gbrain custody recovery rotate [<KEY>] --recovery-out <file>
  gbrain custody machine-key new <KEY> [--machine-key <path>]

Store and use
  gbrain custody put <name> --type ssh_private_key|secret_file|rclone_config
    (--from-file <path> | --stdin) [--remote <name>] [--source <path>] [--filename <n>] [--mode <octal>] [--replace [--accept-loss]]
    --source is the file that programs read. gbrain never changes it, and stores its new bytes when it changes.
  gbrain custody edit <name> [--type ssh_private_key|secret_file|rclone_config]   opens it in vim, nano or emacs, in memory only
    --type makes a new one. When programs read a file of their own, only the description opens here.
  gbrain custody get <name> [<KEY>] --out <path> [--previous | --version <id>] [--exact-mode]
  gbrain custody remove (<name> [--version <id>] | --pending <bundle_id> | --old-set <name>) [--accept-loss] [--apply --expect <hash>]
  gbrain custody remove --leftover-notices  stop naming what a killed command left

Back up and restore
  gbrain custody reload  store the files that programs read again, when they changed
  gbrain custody backup [--out <file> | --to-storage]
  gbrain custody backup --list
  gbrain custody restore (<file> | <copied .gbrain folder> | --from-storage <object>) <KEY> [--bundle-sha256 <hash>] [--only a,b]
    [--write-files <new-folder>] [--machine-key <path>] [--apply --expect <hash>]
  gbrain custody accept <id>... [--previous | --version <id>] [--bundle-sha256 <hash> | --fingerprint <fp> | --owner-checked]
    [--allow-existing-grant] [<KEY>] [--apply --expect <hash>]
  gbrain custody auto-backup on|off

<KEY> is --recovery-key-file <file> or --recovery-key-stdin. At a terminal, leave it out to be asked for it.
--bundle-sha256 proves something only when you saved that hash when the backup was made, away from the backup.
Restored credentials stay inactive until you run accept --apply at a terminal and type yes, for each version. No key or hash
replaces that. The yes is an authorization by the local operating-system user. It doesn't show that a human was there: a
program that runs as you can open a terminal and do the same.
Every command takes --json. Secrets and keys are never accepted as arguments and never printed.
Guide: docs/guides/credential-custody.md`;

type Kind = 'flag' | 'value';
const KEY = { 'recovery-key-file': 'value', 'recovery-key-stdin': 'flag' } as const;
const OUTPUT = { 'allow-git-destination': 'flag', 'allow-unchecked-destination': 'flag' } as const;
const PREVIEW = { apply: 'flag', expect: 'value' } as const;
export const CUSTODY_COMMANDS: Record<string, { options: Record<string, Kind>; positionals: [number, number] }> = {
  list: { options: {}, positionals: [0, 0] },
  status: { options: { 'require-protected': 'flag' }, positionals: [0, 1] },
  doctor: { options: { grant: 'value', principal: 'value' }, positionals: [0, 0] },
  init: { options: { ...KEY, ...OUTPUT, 'recovery-out': 'value', 'machine-key': 'value', 'start-over': 'flag', 'use-existing': 'flag' }, positionals: [0, 0] },
  'recovery confirm': { options: { ...KEY }, positionals: [0, 0] },
  'recovery rotate': { options: { ...KEY, ...OUTPUT, 'recovery-out': 'value' }, positionals: [0, 0] },
  'machine-key new': { options: { ...KEY, ...OUTPUT, 'machine-key': 'value' }, positionals: [0, 0] },
  put: { options: { type: 'value', 'from-file': 'value', stdin: 'flag', remote: 'value', source: 'value', filename: 'value', mode: 'value', replace: 'flag', 'accept-loss': 'flag' }, positionals: [1, 1] },
  edit: { options: { type: 'value' }, positionals: [1, 1] },
  get: { options: { ...KEY, ...OUTPUT, out: 'value', previous: 'flag', version: 'value', 'exact-mode': 'flag' }, positionals: [1, 1] },
  remove: { options: { ...PREVIEW, version: 'value', pending: 'value', 'old-set': 'value', 'leftover-notices': 'flag', 'accept-loss': 'flag' }, positionals: [0, 1] },
  reload: { options: {}, positionals: [0, 0] },
  backup: { options: { out: 'value', 'to-storage': 'flag', list: 'flag' }, positionals: [0, 0] },
  restore: { options: { ...KEY, ...OUTPUT, ...PREVIEW, 'from-storage': 'value', 'bundle-sha256': 'value', only: 'value', 'write-files': 'value', 'machine-key': 'value' }, positionals: [0, 1] },
  accept: { options: { ...KEY, ...PREVIEW, previous: 'flag', version: 'value', 'bundle-sha256': 'value', fingerprint: 'value', 'owner-checked': 'flag', 'allow-existing-grant': 'flag' }, positionals: [1, 1000] },
  'auto-backup': { options: {}, positionals: [1, 1] },
};

export interface Parsed { command: string; positionals: string[]; json: boolean; help: boolean; has: (name: string) => boolean; value: (name: string) => string | null }

/** Refuses anything it does not know, naming only options that exist. */
export function parseCustodyArgs(args: readonly string[]): Parsed {
  const json = args.some(arg => arg === '--json');
  const refuse = (message: string, field: string): never => { throw invalid(message, { next: 'Run gbrain custody --help. Secrets are only read from a file or from standard input.', detail: { field } }); };
  refuseTypedKeys(args);
  const words = [...args];
  let command = '';
  if (words[0] !== undefined && Object.keys(CUSTODY_COMMANDS).some(name => name.split(' ')[0] === words[0])) {
    command = words.shift()!;
    if (command === 'recovery' || command === 'machine-key') {
      const full = `${command} ${words[0]}`;
      if (!(full in CUSTODY_COMMANDS)) { if (words.some(word => word === '--help' || word === '-h')) return { command: '', positionals: [], json, help: true, has: () => false, value: () => null }; refuse(command === 'recovery' ? 'Use recovery confirm or recovery rotate.' : 'Use machine-key new.', 'command'); }
      command = full; words.shift();
    }
  } else if (words.length === 0 || words.some(word => word === '--help' || word === '-h' || word === 'help')) return { command: '', positionals: [], json, help: true, has: () => false, value: () => null };
  else refuse('That is not a gbrain custody command.', 'command');
  const spec = CUSTODY_COMMANDS[command]!;
  const given = new Map<string, string | true>();
  const positionals: string[] = [];
  let help = false;
  for (let index = 0; index < words.length; index++) {
    const word = words[index]!;
    if (word === '--json') continue;
    if (word === '--help' || word === '-h') { help = true; continue; }
    if (!word.startsWith('-') || word === '-') { positionals.push(word); continue; }
    const equals = word.indexOf('=');
    const name = word.slice(2, equals < 0 ? undefined : equals);
    const kind = word.startsWith('--') && Object.hasOwn(spec.options, name) ? spec.options[name]! : null;
    if (kind === null) { refuse(`gbrain custody ${command} was given an option it does not have.`, 'option'); continue; }
    if (given.has(name)) refuse(`--${name} was given more than once.`, name);
    if (kind === 'flag') { if (equals >= 0) refuse(`--${name} takes no value.`, name); given.set(name, true); continue; }
    const value = equals >= 0 ? word.slice(equals + 1) : words[++index];
    if (value === undefined || value === '' || equals < 0 && value.startsWith('--')) refuse(`--${name} needs a value.`, name);
    given.set(name, value!);
  }
  if (!help && (positionals.length < spec.positionals[0] || positionals.length > spec.positionals[1])) {
    refuse(positionals.length < spec.positionals[0] ? `gbrain custody ${command} needs a name.` : `gbrain custody ${command} was given an argument it does not take.`, 'argument');
  }
  return { command, positionals, json, help, has: name => given.has(name), value: name => { const value = given.get(name); return typeof value === 'string' ? value : null; } };
}

/** Input, output and errors are all a terminal and nothing marks the session as an agent or CI. No option overrides the mark. */
function personAtTerminal(): boolean {
  const ci = process.env.CI;
  if (ownerWriteAgentMarker() !== null || (ci && ci !== '0' && ci.toLowerCase() !== 'false')) return false;
  return process.stdin.isTTY === true && process.stdout.isTTY === true && process.stderr.isTTY === true;
}

async function readStdin(limit: number): Promise<Buffer> {
  const read = await readStdinBounded({ raw: true, maxBytes: limit });
  if (read.kind === 'empty') return Buffer.alloc(0);
  if (read.kind !== 'data') throw invalid(`Standard input ended early, took too long or held more than ${limit} bytes.`, { detail: { field: 'stdin' } });
  return read.raw!;
}

/** The file behind a redirected standard input, where the system reveals it. A pipe or terminal gives null. */
function redirectedFile(): { isFile: boolean; path: string | null } {
  try {
    if (!fstatSync(0).isFile()) return { isFile: false, path: null };
    try { return { isFile: true, path: readlinkSync('/proc/self/fd/0') }; } catch { return { isFile: true, path: null }; }
  } catch { return { isFile: false, path: null }; }
}

interface Run {
  parsed: Parsed; deps: CustodyDeps; person: boolean; key: () => Promise<GivenKey | null>; requireKey: () => Promise<GivenKey>;
  target: () => Promise<StoreTarget | null>;
  /** Said at once and beside the answer, so it also stands when the command fails later. */
  warn: (text: string) => void;
}

async function givenKey(parsed: Parsed, deps: CustodyDeps): Promise<GivenKey | null> {
  const file = parsed.value('recovery-key-file');
  const stdin = parsed.has('recovery-key-stdin');
  if (file !== null && stdin) throw invalid('Give the recovery key once, by file or by standard input.', { detail: { field: 'recovery_key' } });
  if (file !== null) { refuseKeyInGbrain(custodyDirs(), file); return { key: await readRecoveryKeyFile(resolve(file)), source: 'file', path: resolveReal(file) }; }
  if (!stdin) return null;
  if (!deps.stdin && process.stdin.isTTY) throw custodyError('custody_stdin_tty', 'The recovery key would be read from this terminal, where it would show.');
  const from = deps.stdin ? { isFile: false, path: null } : redirectedFile();
  return { key: await parseRecoveryKey(await (deps.stdin ?? (() => readStdin(4096)))()), source: from.isFile ? 'file' : 'pipe', path: from.path };
}

const keyRequired = (): never => { throw custodyError('custody_recovery_key_required', 'This command needs the recovery key.'); };

type Result = Record<string, unknown> & { ok: boolean; notices?: Notice[] };
interface Reply { result: Result; text: string[]; exit?: number }

/** Uploads after a change when storage is set up. A failure never undoes the change; it leaves the credential unprotected. */
async function autoUpload(run: Run, tries?: Upkeep['tries']): Promise<Notice[]> {
  const dirs = custodyDirs();
  if (stopAsked() || !readState(dirs).auto_backup) return [];
  try { const how = await upkeepOf(run); if (!how.target) return []; const done = await uploadIfOn({ ...how, automatic: true, tries }); if (!done) return []; return [...(done.note ? [{ code: 'custody_backup_location_unknown', message: done.note }] : []), ...(done.omitted.length ? [{ code: 'custody_backup_incomplete', message: 'The backup was uploaded, but something was left out.', ids: done.omitted.map(item => item.id) }] : [])]; }
  catch (error) { return [{ code: 'custody_backup_failed', message: `The change is saved here, but the backup did not complete (${isCustodyError(error) ? error.custodyCode : 'custody_storage_error'}).` }]; }
}

const say = (notices: readonly Notice[]): string[] => notices.map(notice => `! ${notice.message}`);
const unsafePlaces = (path: string): Notice[] => /^\/(?:run\/user|dev\/shm)\//.test(path) ? [] : [{ code: 'custody_key_in_home', message: 'A machine backup may copy this key file before you move it. Move it off this machine now.' }];
const KEEP_KEY = 'Save the recovery key in two places away from this machine, and never inside a backup that also holds this folder.';
const notFound = (from: { unreadable: Array<{ file: string; reason: string }>; unreadable_total: number; missing: Array<{ kind: string; id: string; version_id: string | null }> }): string[] => [
  ...from.unreadable.map(item => `  did not open: ${visible(item.file)} (${item.reason})`), ...(from.unreadable_total > from.unreadable.length ? [`  and ${from.unreadable_total - from.unreadable.length} more that did not open`] : []), ...from.missing.map(item => `  missing: ${item.id}${item.version_id ? ` ${item.version_id}` : ''} (${item.kind.replace('_', ' ')})`),
];
const movedTo = (done: object): string[] => 'previous_folders' in done ? [`The old store was moved, unchanged, to ${(done.previous_folders as string[]).map(shellPath).join(' and ')}. Automatic backup is ${(done as { auto_backup?: boolean }).auto_backup ? 'on' : 'off'}. To bring back what it holds, run gbrain custody doctor.`] : [];
const LOSS_HINT = ['Back up first, and keep this until you no longer need anything in it. If the owner agrees to lose it, preview again with --accept-loss.'];
/** The storage that the settings name now, without asking it anything. */
const placeNow = async ({ deps }: Pick<Run, 'deps'>): Promise<{ storage: string | null; notices: Notice[] }> => {
  if (deps.target !== undefined) return { storage: countedPlace(deps.target), notices: [] };
  const { destination, note } = await configuredDestination();
  return { storage: destination, notices: note ? [{ code: 'custody_backup_location_unknown', message: note }] : [] };
};
const storageOf = async (run: Pick<Run, 'deps'>): Promise<string | null> => (await placeNow(run)).storage;
/** Reads a backup back from the storage in use, right before the copies here go. */
const heldElsewhere = (run: Run): HeldElsewhere => async (state, records) => heldInStorage(await run.target().catch(() => null), state, records);
const olderVersions = (older: readonly Older[], source: string, written = false): string[] => older.length === 0 ? [] : [
  written ? 'Only the newest version of each was written. These also have older ones. Add your key option to a line, such as --recovery-key-file <file>:' : `This ${source} also has older versions of these. After the restore, --write-files gives only the newest of each. To get an older one, run its line with your key option added, such as --recovery-key-file <file>:`,
  ...older.flatMap(item => item.option === '--previous' ? [`  gbrain custody get ${item.id} --previous --out <new-file>`] : item.version_ids.map(version => `  gbrain custody get ${item.id} --version ${version} --out <new-file>`)),
];
const HOME_COPY = 'A copy of .gbrain alone opens nothing. A copy of your whole home folder also holds the machine key, so it can open the credentials.';

/** The folders that hold pages. A file for programs may not be in one, and `source` is one that is about to be recorded. */
async function brainFolders({ deps }: Pick<Run, 'deps'>, source: string | null = null): Promise<{ known: string[]; notices: Notice[] }> {
  const { credentials } = storeStatus(custodyDirs()) === 'present' ? readState(custodyDirs()) : { credentials: [] };
  if (source === null && !credentials.some(entry => entry.current.described_path !== null)) return { known: [], notices: [] };
  const known = await knownSources(deps.openEngine ?? null);
  return known ? { known, notices: [] } : { known: [], notices: [{ code: 'custody_sources_unknown', message: 'gbrain could not read the list of brain folders just now, so it did not check whether a native file is inside one.' }] };
}

const upkeepOf = async (run: Run, target?: StoreTarget | null): Promise<Upkeep> => {
  const dirs = custodyDirs(), { known } = await brainFolders(run);
  return { dirs, target: target === undefined ? await run.target() : target, reserved: state => reservedIfKnown(dirs, state, known), signIns: await countSignIns(), automatic: false };
};
/** What was stored, and what the owner still has to do for the rest. */
const sealNotices = (report: SealReport, storage: string | null): Notice[] => [
  ...(report.blocked.some(item => item.reason === 'older_version_unprotected') ? [blockedNotice(readState(custodyDirs()), report.blocked.filter(item => item.reason === 'older_version_unprotected').map(item => item.id), storage)] : []),
  ...(report.blocked.some(item => item.reason === 'store_full') ? [{ code: 'custody_store_full', message: `The new bytes of these would pass a limit of the store: ${report.blocked.filter(item => item.reason === 'store_full').map(item => item.id).join(', ')}. Preview gbrain custody remove for a credential that the owner no longer needs, then run gbrain custody reload.` }] : []),
  ...report.unusable.map(unusableNotice),
  ...(report.damaged.length ? [{ code: 'custody_entry_damaged', message: `The encrypted copies of these are missing or altered, so they are not compared with their files: ${report.damaged.join(', ')}. Keep the files and every backup, and run gbrain custody doctor.`, ids: report.damaged }] : []),
];
const saysSealed = ({ sealed }: SealReport): string[] => sealed.length ? [`Stored the new bytes of ${sealed.join(', ')}. The version before stays as the older one.`] : [];

/** Prints what the owner can paste into the policy file. gbrain never writes that file. */
async function printGrant(grant: string | null, principal: string | null): Promise<Reply> {
  if (grant === null || principal === null) throw invalid('--grant and --principal go together.', { detail: { field: grant === null ? 'grant' : 'principal' } });
  const id = requireId(grant), dirs = custodyDirs(), actions = actionsOf(principal);
  if (!actions) throw invalid('--principal has to be mcp:oauth_client:<id>, mcp:legacy_token:<id>, mcp-stdio, sdk:<name>, harness:openclaw or harness:hermes.', { detail: { field: 'principal' } });
  readState(dirs);
  const found = (await resolveStored(dirs, [])).find(item => item.id === id);
  if (!found) throw custodyError('custody_not_found', 'No credential with that name is in use here, or its encrypted file cannot be trusted.', { detail: { id } });
  if (!found.descriptor) throw custodyError('custody_machine_key_missing', 'The machine key is needed to read what this credential describes.');
  if ((found.descriptor.path ?? found.descriptor.vault ?? found.descriptor.harness) === null) throw invalid('This credential has no native file, so no program can use it and a grant would do nothing.', { reason: 'no_source', next: 'Store it under another name with --source and the path of the file that programs read, then grant that one.', detail: { field: 'grant', id } });
  const { path, mode } = readPolicy(dirs.creds), snippet = grantText(principal, found.descriptor);
  return {
    result: { ok: true, id, principal, policy_mode: mode, policy_path: path, snippet },
    text: [snippet, '', `Add this under grants: in ${shellPath(path)}. A new file starts with version: 1 and grants:. ${mode === 'owner-managed' ? 'Only you decide what goes in, and gbrain never writes that file.' : 'Only an administrator can change it.'}`,
      ...(principal.startsWith('mcp:') ? ['The token also has to name credentials_list and credentials_status among its operations. The guide shows how to add them.'] : []), `It allows: ${actions.join(', ')}. Take out what the program does not need.`],
  };
}

const HANDLERS: Record<string, (run: Run) => Promise<Reply>> = {
  async list(run) {
    const { storage, notices } = await placeNow(run), folders = await brainFolders(run), credentials = await listCredentials(custodyDirs(), storage, folders.known);
    notices.push(...folders.notices);
    return { result: { ok: true, credentials, notices }, text: credentials.length === 0 ? ['No credentials are stored here.'] : credentials.map(row => `${row.id}  ${row.type ?? 'unknown'}  ${row.state}${row.reason ? ` (${row.reason})` : ''}  backup: ${row.backup}  protected: ${row.protected ? 'yes' : 'no'}${row.live === 'plaintext' ? '  live: plaintext' : ''}`).concat(say(notices)) };
  },

  async status(run) {
    const dirs = custodyDirs();
    const id = run.parsed.positionals[0];
    const scope = { scope: 'credentials_only', memory: 'not_checked' } as const;
    if (run.parsed.has('require-protected')) {
      if (id !== undefined) throw invalid('--require-protected checks every credential, so it takes no name.', { detail: { field: 'require-protected' } });
      const left = storeStatus(dirs) === 'absent' ? await leftovers(dirs, true) : [];
      if (left.length > 0) throw custodyError('custody_not_protected', 'A command was stopped before this gbrain home had an encrypted credential store, so nothing is protected.', { detail: { ...scope, ok: false, leftovers: left } });
      const { known } = await brainFolders(run), check = await checkProtected(dirs, await run.target().catch(() => null), state => reservedIfKnown(dirs, state, known));
      if (!check.ok) throw custodyError('custody_not_protected', 'At least one credential is not protected. This checks credentials only, and not memory.', { detail: { ...scope, ...check, ok: false } });
      return { result: { ...scope, ...check, ok: true }, text: ['Every credential is protected.', 'This checked credentials only. It did not check memory, and it does not say that this machine is safe to retire.'] };
    }
    const { storage, notices } = await placeNow(run), folders = await brainFolders(run);
    notices.push(...folders.notices);
    if (id !== undefined) {
      const row = await statusOf(dirs, requireId(id), storage, folders.known);
      return { result: { ok: true, ...row, notices }, text: [`${row.id}: ${row.type ?? 'unknown'}, ${row.state}${row.reason ? ` (${row.reason})` : ''}`, ...row.versions.map(item => `  ${item.version_id}  ${item.role}  ${item.created_at}  origin: ${item.origin}  protected: ${item.protected ? 'yes' : 'no'}`), ...say(notices)] };
    }
    const summary = await storeSummary(dirs, storage, storageConfigured(), folders.known);
    summary.notices.push(...notices);
    if (!summary.initialized) return { result: { ok: true, ...scope, ...summary }, text: ['Encrypted credentials are not set up here. Run gbrain custody init --recovery-out <file>.'] };
    return {
      result: { ok: true, ...scope, ...summary },
      text: [
        `Recovery key: ${summary.recovery_id}, ${summary.confirmed ? 'confirmed' : 'not confirmed'}${summary.recovery_key_on_machine ? ', and a copy is still on this machine' : ''}`, `Machine key: ${summary.machine_key?.id} (${summary.machine_key?.state}) at ${summary.machine_key?.path}`,
        ...(summary.unverified > 0 ? [`Restored and not in use yet: ${summary.unverified}. gbrain custody list names them.`] : []),
        `Credentials in use: ${summary.credentials}, not protected: ${summary.unprotected}, not usable: ${summary.invalid}`, `Access for programs: the policy is ${summary.policy_mode}.`, `Last backup: ${summary.last_backup?.at ?? 'none'}`,
        ...(summary.storage_configured ? [] : ['No storage is set up. Use gbrain custody backup --out <file>, then move that file off this machine.']), ...say(summary.notices), 'This covers credentials only. Memory was not checked.',
      ],
    };
  },

  async doctor(run) {
    const { grant, principal } = { grant: run.parsed.value('grant'), principal: run.parsed.value('principal') };
    if (grant !== null || principal !== null) return printGrant(grant, principal);
    const { storage, notices } = await placeNow(run), { mode: policy_mode } = readPolicy(custodyDirs().creds), findings = await examineStore(custodyDirs(), storage, (await brainFolders(run)).known);
    for (const { code, message } of notices) findings.push({ code, id: null, path: null, line: null, fix: message, snippet: null });
    return { result: { ok: findings.length === 0, policy_mode, findings }, text: findings.length === 0 ? ['No problems found.'] : findings.flatMap(item => [`${item.code}${item.id ? ` (${item.id})` : ''}${item.line === null ? '' : `, ${item.path} line ${item.line}`}`, `  fix: ${item.fix}`, ...(item.snippet ? [item.snippet] : [])]), exit: findings.length === 0 ? 0 : 1 };
  },

  async init(run) {
    const { parsed } = run;
    const dirs = custodyDirs();
    const out = parsed.value('recovery-out');
    const machineKeyPath = parsed.value('machine-key');
    const rules = await rulesFor(run);
    if (parsed.has('use-existing')) {
      if (out !== null) throw invalid('--use-existing makes no recovery key, so it takes no --recovery-out.', { detail: { field: 'use-existing' } });
      const again = { given: await run.requireKey(), machineKeyPath, rules };
      const done = parsed.has('start-over') ? await startOver(dirs, again) : await initWithExistingKey(dirs, again);
      return { result: { ok: true, ...done }, text: [`Encrypted credentials are set up with recovery key ${done.recovery_id}.`, ...movedTo(done), `Machine key: ${done.machine_key.path}`, HOME_COPY, ...(done.confirmed ? [] : ['The recovery key is not confirmed yet. Pipe it from the saved copy into gbrain custody recovery confirm --recovery-key-stdin.'])] };
    }
    if (out === null) throw invalid('init needs --recovery-out with a new file for the recovery key.', { detail: { field: 'recovery-out' } });
    if (parsed.has('recovery-key-file') || parsed.has('recovery-key-stdin')) throw invalid('init makes a new recovery key. To use one you already have, add --use-existing.', { detail: { field: 'recovery_key' } });
    if (parsed.has('start-over') && await stillOpens(dirs)) {
      if (run.person) await requireYes(run, `${ROTATE_INSTEAD} It keeps every credential in use. Starting over moves them all aside and begins with an empty store. Start over?`);
      else run.warn(ROTATE_INSTEAD);
    }
    const done = parsed.has('start-over') ? await startOver(dirs, { recoveryOut: out, machineKeyPath, rules }) : await initStore(dirs, { recoveryOut: out, machineKeyPath, rules });
    const notices = unsafePlaces(done.recovery_out!);
    return {
      result: { ok: true, ...done, notices },
      text: [
        `Encrypted credentials are set up. Recovery key ${done.recovery_id} was written to ${done.recovery_out}.`, `Machine key: ${done.machine_key.path}`, ...movedTo(done),
        KEEP_KEY, HOME_COPY, 'If your machine backup copies more than .gbrain, keep the machine key outside what it copies.', ...say(notices), 'Next: save the key, then run gbrain custody recovery confirm --recovery-key-stdin once for each saved copy.',
      ],
    };
  },

  async 'recovery confirm'(run) {
    const given = await run.requireKey();
    const done = await confirmRecovery(custodyDirs(), given, await run.target(), await rulesFor(run, false));
    recordUse('recovery_confirm', []);
    if (done.restore_failed) throw custodyError('custody_restore_unproven', 'The key is right, but the newest backup in storage did not restore with it.', { changed: 'partial', detail: { ...done } });
    return { result: { ok: true, ...done }, text: [`The key matches ${done.recovery_id} and opened ${done.entries_opened} stored versions.`, done.confirmed ? 'The saved copy is confirmed.' : 'The saved copy is not confirmed yet.', ...(done.restore_proven ? ['A complete restore from storage succeeded with this key.'] : []), ...done.known_key_files.map(file => `  key file still here: ${file}`), ...say(done.notices), `To restore on a new machine you need this key, its id ${done.recovery_id}, the storage location and its login.`] };
  },

  async 'recovery rotate'(run) {
    const out = run.parsed.value('recovery-out');
    if (out === null) throw invalid('rotate needs --recovery-out with a new file for the new key.', { detail: { field: 'recovery-out' } });
    const given = await run.key();
    if (!given) await requireOwnerOrKey(run, 'Seal every credential to a new recovery key? Older backups will still need the old one.');
    const done = await rotateRecoveryKey(custodyDirs(), { given, recoveryOut: out, rules: await rulesFor(run) });
    recordUse('recovery_rotate', []);
    const notices = [...await autoUpload(run), ...unsafePlaces(resolve(out)), ...(done.damaged.length ? [{ code: 'custody_entry_damaged', message: 'Some stored versions are damaged and were left as they are.', ids: done.damaged }] : [])];
    return { result: { ok: true, ...done, notices }, text: [`${done.entries} stored versions are sealed to the new recovery key ${done.recovery_id}. It was written to ${done.recovery_out}.`, `Keep the old key ${done.previous_recovery_id}. Older backups still need it, and it still opens them.`, KEEP_KEY, ...say(notices)] };
  },

  async 'machine-key new'(run) {
    const done = await replaceMachineKey(custodyDirs(), { given: await run.requireKey(), machineKeyPath: run.parsed.value('machine-key'), rules: await rulesFor(run) });
    recordUse('machine_key_new', []);
    return { result: { ok: true, ...done }, text: [`New machine key ${done.machine_key.id} at ${done.machine_key.path}. ${done.resealed} stored versions are sealed to it.`, ...(done.damaged.length ? [`Damaged and left as they are: ${done.damaged.join(', ')}. Keep the old key file for them.`] : []), 'If the old machine key leaked, run gbrain custody recovery rotate too, and replace the secrets themselves. Old copies of the files still open with the old key.'] };
  },

  async put(run) {
    const { parsed } = run;
    const id = requireId(parsed.positionals[0]!);
    const type = parsed.value('type') as CredentialType | null;
    if (type === null || !CREDENTIAL_TYPES.includes(type)) throw invalid('--type has to be ssh_private_key, secret_file or rclone_config.', { detail: { field: 'type' } });
    const from = parsed.value('from-file');
    if ((from === null) === !parsed.has('stdin')) throw invalid('Give the value once, with --from-file or --stdin.', { detail: { field: 'from-file' } });
    if (parsed.has('accept-loss') && !parsed.has('replace')) throw invalid('--accept-loss only applies with --replace.', { detail: { field: 'accept-loss' } });
    const modeGiven = parsed.value('mode');
    if (modeGiven !== null && !/^0?[0-7]{3}$/.test(modeGiven)) throw invalid('--mode takes three octal digits, such as 0600.', { detail: { field: 'mode' } });
    if (from === null && !run.deps.stdin && process.stdin.isTTY) throw custodyError('custody_stdin_tty', 'The value would be read from this terminal, where it would show.');
    readState(custodyDirs());
    const file = from === null ? null : readInputFile(resolve(from), type);
    const bytes = file ? file.bytes : await (run.deps.stdin ?? (() => readStdin(1_048_577)))();
    const dirs = custodyDirs(), source = parsed.value('source'), folders = await brainFolders(run, source);
    const done = await putCredential(dirs, {
      source, reserved: state => reservedPlaces(dirs, state, folders.known),
      id, type, bytes, file, remote: parsed.value('remote'), filename: parsed.value('filename') ?? (file ? file.path.split('/').at(-1)! : null),
      mode: modeGiven === null ? file?.mode ?? null : parseInt(modeGiven, 8), replace: parsed.has('replace'), acceptLoss: parsed.has('accept-loss'), storage: await storageOf(run), heldElsewhere: heldElsewhere(run),
    });
    const imported = file !== null && await inSourceFolder(file.path, run.deps.openEngine ?? null);
    const uploaded = await autoUpload(run);
    const state = readState(dirs);
    const record = state.credentials.find(entry => entry.id === id)?.current;
    const entry = record ? summaryOf(state, record, await storageOf(run)) : done.entry;
    const notices = [...(source === null ? [] : folders.notices), ...uploaded, ...(record ? await safetyNotices(state, record, await storageOf(run)) : done.notices), ...(imported ? [{ code: 'custody_file_in_source', message: 'That file is inside a folder that gbrain imports as pages, so its text may already be a page in the brain, in the folder\'s Git history and in earlier backups. Encrypting this copy does not change those. Move the file out of the folder, then look for the page with gbrain find.' }] : [])];
    return { result: { ok: true, entry, replaced: done.replaced, recovery_id: done.recovery_id, notices }, text: [`${done.replaced ? 'Replaced' : 'Stored'} ${id} (${entry.size} bytes), encrypted. Recovery key: ${done.recovery_id}.`, ...(file ? ['The source file was not changed. It is still readable as it is.'] : []), ...say(notices)] };
  },

  async edit(run) {
    const { parsed, deps } = run, id = requireId(parsed.positionals[0]!), type = parsed.value('type') as CredentialType | null;
    if (type !== null && !CREDENTIAL_TYPES.includes(type)) throw invalid('--type has to be ssh_private_key, secret_file or rclone_config.', { detail: { field: 'type' } });
    if (!run.person) throw custodyError('custody_edit_needs_terminal', 'Editing a credential needs a person at a terminal.');
    const tell = (line: string): void => { (deps.stderr ?? (text => { process.stderr.write(text); }))(`${shown(line)}\n`); };
    const editor = deps.open ? null : pickEditor(process.env);
    if (!deps.open && !editor) throw custodyError('custody_edit_unsafe', 'None of the editors that keep no copies is installed.', { reason: 'no_editor', next: 'Install vim, nano or emacs. Or pipe the new value into gbrain custody put.' });
    if (editor?.instead) tell(`gbrain can't tell where ${editor.instead} keeps copies, so this opens in ${editor.name}.`);
    if (swapIsReadable()) await requireYes(run, 'This computer can write memory to an unencrypted disk (swap), and the open text could end up there. Open it anyway?');
    const self = selfInvocation();
    const done = await editCredential(custodyDirs(), {
      id, type, tell, open: deps.open ?? ((name, text) => openInEditor(self, editor!, name, text)), storage: await storageOf(run), heldElsewhere: heldElsewhere(run),
      agrees: async question => ['y', 'yes'].includes((await (deps.ask ?? (prompt => promptLineStderr(prompt)))(`${shown(question)} (yes/no) `))?.trim().toLowerCase() ?? ''),
    });
    const { left, ...result } = done, notices = [...(done.changed ? await autoUpload(run) : []), ...done.notices];
    if (left) throw custodyError('custody_edit_incomplete', `${done.changed ? `Stored ${id}, encrypted.` : 'Nothing changed.'} But the edit left something behind.`, { changed: done.changed ? 'partial' : 'nothing', next: leftText(left), detail: { ...result, notices, left } });
    return { result: { ok: true, ...result, notices }, text: [done.changed ? type ? `Stored ${id}, encrypted.` : `Stored ${id}, encrypted. The version before stays as the older one.` : 'Nothing changed.', ...say(notices)] };
  },

  async get(run) {
    const { parsed } = run;
    const id = requireId(parsed.positionals[0]!);
    const out = parsed.value('out');
    if (out === null) throw invalid('get needs --out with a file path. A secret is never printed.', { detail: { field: 'out' } });
    if (parsed.has('previous') && parsed.has('version')) throw invalid('Use --previous or --version, not both.', { detail: { field: 'version' } });
    const dirs = custodyDirs();
    const given = await run.key();
    if (!given) await requireOwnerOrKey(run, `Write the secret ${id} to a file?`);
    const target = checkDestination(resolve(out), 'secret', await rulesFor(run));
    if (target.existing) throw custodyError('custody_destination_exists', 'A file already exists at the output path. gbrain never replaces one.', { next: 'Name a new path. To put it in place of the old file, close the programs that use that file, and move it to another folder. If it is a database, move the files beside it whose names begin with its name too. Then run the same command again.' });
    requireOwnerOnly(target.path, 'out');
    requireUnnamed(dirname(target.path), 1);
    const read = await readCredential(dirs, id, { version: parsed.value('version'), previous: parsed.has('previous') }, given?.key ?? null);
    const mode = parsed.has('exact-mode') ? read.mode : read.mode & 0o700;
    recordUse('get', [id]);
    await writeOutput(target.path, read.value, mode);
    const notices: Notice[] = read.unverified ? [{ code: 'custody_unverified', message: 'This copy was restored and is not accepted yet. Check it before you use it.', ids: [id] }] : [];
    return { result: { ok: true, id, version_id: read.record.version_id, out: target.path, bytes: read.value.length, mode: modeText(mode), ...(read.unverified ? { origin: 'unverified' } : {}), notices }, text: [`Wrote ${read.value.length} bytes to ${target.path} (mode ${modeText(mode)}).`, ...say(notices)] };
  },

  async remove(run) {
    const { parsed } = run;
    const dirs = custodyDirs();
    if (parsed.has('leftover-notices')) return endNotices(run);
    const pending = parsed.value('pending');
    const oldSet = parsed.value('old-set');
    const id = parsed.positionals[0];
    if ([pending, oldSet, id ?? null].filter(item => item !== null).length !== 1) throw invalid('Name one credential, one kept backup with --pending, or one store that was moved aside with --old-set.', { detail: { field: 'name' } });
    const acceptLoss = parsed.has('accept-loss');
    const expect = expected(parsed);
    if (pending !== null) {
      const look = () => {
        const kept = keptBundles(dirs).find(item => item.bundle_id === pending);
        if (!kept) throw custodyError('custody_not_found', 'No kept backup has that id.', { next: 'Run gbrain custody status to see the kept backups.' });
        const digest = sealedDigest(readFileSync(kept.path));
        return { path: kept.path, digest, hash: previewHash({ pending, acceptLoss, digest }) };
      };
      const { hash } = look();
      if (expect === null) return { result: { ok: true, preview: true, hash, protected: false }, text: [`This would delete the kept backup ${pending}, which may be the only copy.`, ...(acceptLoss ? applyHint(`remove --pending ${pending} --accept-loss`, hash) : LOSS_HINT)] };
      if (!acceptLoss) throw custodyError('custody_unprotected_loss', 'This kept backup may be the only copy.', { detail: { bundle_id: pending } });
      await withStoreLock(dirs, async () => {
        const now = look();
        if (now.hash !== expect) throw custodyError('custody_preview_changed', 'The kept backup is not what the preview showed.');
        discard(now.path, ownerAcceptsLoss(), now.digest);
      });
      return { result: { ok: true, removed: [pending] }, text: [`Removed the kept backup ${pending}.`] };
    }
    if (oldSet !== null) {
      const find = () => allOldStores(dirs).find(item => item.name === oldSet) ?? (() => { throw custodyError('custody_not_found', 'No store that was moved aside has that name.', { next: 'Run gbrain custody status to see their names.' }); })();
      const set = find();
      const hash = previewHash({ oldSet: set, acceptLoss, contents: contentsOf(set.folders) });
      if (expect === null) return { result: { ok: true, preview: true, hash, protected: false, ...set }, text: [`This would delete ${set.folders.map(shellPath).join(' and ')} for good.`, set.credentials ? `It holds: ${set.credentials.join(', ') || 'no credentials'}.` : 'Its record cannot be read, so gbrain cannot say what it holds.', ...(set.not_here?.length ? [`${set.not_here.length} of its stored versions are not in the store in use, and may exist nowhere else.`] : []), ...(acceptLoss ? applyHint(`remove --old-set ${set.name} --accept-loss`, hash) : LOSS_HINT)] };
      if (!acceptLoss) throw custodyError('custody_unprotected_loss', 'This older store may hold the only copy of something.', { detail: { name: set.name } });
      await withStoreLock(dirs, async () => {
        const now = find(), contents = contentsOf(now.folders);
        if (previewHash({ oldSet: now, acceptLoss, contents }) !== expect) throw custodyError('custody_preview_changed', 'The older store is not what the preview showed.');
        for (const [index, folder] of now.folders.entries()) discard(folder, ownerAcceptsLoss(), contents[index]);
      });
      return { result: { ok: true, removed: [set.name] }, text: [`Removed ${set.name}.`] };
    }
    const version = parsed.value('version');
    if (expect === null) {
      const plan = previewRemove(dirs, id!, version, acceptLoss, await storageOf(run));
      return { result: { ok: true, preview: true, ...plan }, text: [`This would remove ${plan.versions.length} stored version${plan.versions.length === 1 ? '' : 's'} of ${id}. It never touches the program's own file.`, ...plan.versions.map(item => `  ${item.version_id}  ${item.role}  ${item.protected ? 'protected' : `not protected: ${EXPLAIN_UNPROTECTED[item.reason!]}`}`), ...(plan.protected ? applyHint(`remove ${id}${version ? ` --version ${version}` : ''}`, plan.hash) : ['Back up first. If the owner agrees to lose it, preview again with --accept-loss.'])] };
    }
    const removed = await removeCredential(dirs, id!, version, { acceptLoss, expect, storage: await storageOf(run), heldElsewhere: heldElsewhere(run) });
    const notices = await autoUpload(run);
    return { result: { ok: true, removed, notices }, text: [`Removed ${removed.length} stored version${removed.length === 1 ? '' : 's'} of ${id}. Backups that already hold it were not changed.`, ...say(notices)] };
  },

  async backup(run) {
    const { parsed } = run;
    const out = parsed.value('out');
    if ([out !== null, parsed.has('to-storage'), parsed.has('list')].filter(Boolean).length > 1) throw invalid('Use one of --out, --to-storage or --list.', { detail: { field: 'out' } });
    if (parsed.has('list')) {
      const target = await run.target();
      if (!target) throw noStorage();
      const { bundles, ignored } = await listStorage(target);
      return { result: { ok: true, bundles, ignored_objects: ignored }, text: [...(bundles.length === 0 ? ['No backups are in storage.'] : bundles.map(item => `${item.created_at}  ${item.origin_id}  ${item.recovery_id}  ${item.object}`)), ...(ignored ? [`${ignored} other object${ignored === 1 ? '' : 's'} there ${ignored === 1 ? 'does' : 'do'} not have the name of a gbrain backup, and ${ignored === 1 ? 'was' : 'were'} ignored.`] : [])] };
    }
    const target = out === null ? await run.target() : null;
    if (out === null && !target) throw noStorage();
    const dirs = custodyDirs();
    if (out === null) { const { sealed, done } = await sealAndUpload(await upkeepOf(run, target)); return backupReply(done, sealed, countedPlace(target)); }
    const to = { out: resolve(out), rules: await rulesFor(run, false), storage: await storageOf(run) };
    if (checkDestination(to.out, 'backup', { ...to.rules, keyFiles: readState(dirs).recovery.known_key_files.map(file => file.path) }).existing) throw custodyError('custody_destination_exists', 'A file already exists where the backup would go.');
    const how = await upkeepOf(run, await run.target().catch(() => null)), sealed = await sealAll(how, () => false);
    return backupReply(await backupStore(dirs, to, how.signIns, how.reserved), sealed, to.storage);
  },

  async reload(run) {
    const how = { ...await upkeepOf(run, await run.target().catch(() => null)), automatic: true, tries: { left: 3 } }, storage = countedPlace(how.target);
    const { uploaded: _, ...report } = await sealAll(how, () => true);
    const uploaded = report.sealed.length > 0 ? await autoUpload(run, how.tries) : [], notices = [...sealNotices(report, storage), ...uploaded];
    const result = { ...report, notices };
    if (report.unusable.length > 0) throw custodyError('custody_descriptor_invalid', `gbrain could not read the native file of ${report.unusable.map(item => item.id).join(', ')}, so what is stored may be older.`, { changed: report.sealed.length > 0 ? 'partial' : 'nothing', next: notices.map(notice => notice.message).join(' '), detail: result });
    if (report.blocked.length > 0) throw custodyError('custody_unprotected_loss', 'The newest bytes of a file could not be stored yet.', { reason: 'seal_blocked', changed: report.sealed.length > 0 ? 'partial' : 'nothing', next: notices.map(notice => notice.message).join(' '), detail: result });
    if (report.damaged.length > 0) throw custodyError('custody_entry_damaged', `The encrypted copy of ${report.damaged.join(', ')} is missing or altered, so gbrain can't tell whether its file changed and stored nothing new for it.`, { changed: report.sealed.length > 0 ? 'partial' : 'nothing', next: notices.map(notice => notice.message).join(' '), detail: result });
    return { result: { ok: true, ...result }, text: [...(report.sealed.length > 0 ? saysSealed(report) : ['Every native file is stored as it is.']), ...say(notices)] };
  },

  async restore(run) {
    const { parsed } = run;
    const object = parsed.value('from-storage');
    const file = parsed.positionals[0];
    if ((object === null) === (file === undefined)) throw invalid('Name one backup file, one copied folder (.gbrain), or one stored backup with --from-storage.', { detail: { field: 'file' } });
    const expect = expected(parsed);
    const dirs = custodyDirs();
    const folder = object === null && isFolder(resolve(file!)) ? resolve(file!) : null;
    if (folder && [dirs.home, dirs.custody, dirs.creds].some(own => isFolder(own) && realpathSync(own) === realpathSync(folder))) {
      throw invalid('That is the store in use here, and a store is never restored onto itself.', { next: 'To recover it, run gbrain custody init --start-over --use-existing. That moves it aside, unchanged, and prints the folder to restore from.', detail: { field: 'file' } });
    }
    let bytes: Buffer | null = null, wanted: string | null = null;
    if (object === null) bytes = folder ? null : readBundleFile(resolve(file!));
    else {
      const target = await run.target();
      if (!target) throw noStorage();
      ({ bytes, recoveryId: wanted } = await readStoredBundle(target, object));
    }
    const asked = await run.key(), old = asked || !folder ? null : await keysOfOldStore(dirs, folder);
    const given: GivenKey = old ? { key: old.key, source: 'machine', path: null } : asked ?? await run.requireKey();
    const only = parsed.value('only')?.split(',').map(item => requireId(item.trim())) ?? null;
    const input: RestoreInput = {
      bundle: folder ? await openFolder(folder, given.key, old?.authKey) : await openBundle(bytes!, given.key, wanted), object, given, only, bundleSha256: parsed.value('bundle-sha256'),
      writeFiles: parsed.value('write-files') === null ? null : resolve(parsed.value('write-files')!), machineKeyPath: parsed.value('machine-key'), rules: await rulesFor(run),
    };
    if (expect === null) {
      const plan = await previewRestore(dirs, input);
      return {
        result: { ok: true, preview: true, ...plan },
        text: [
          `${plan.source === 'folder' ? 'This folder' : `Backup ${plan.bundle_id} from ${plan.created_at}`} holds ${plan.entry_count} stored version${plan.entry_count === 1 ? '' : 's'}.`, ...rows('new', plan.new), ...rows('already here', plan.existing), ...notFound(plan), ...olderVersions(plan.older, plan.source),
          ...plan.conflicts.map(item => `  conflict: ${item.id} (${item.reason})`), ...(plan.origin_proof ? [plan.origin_proof === 'bundle_hash' ? 'The hash matches. That proves something only if you saved it when the backup was made, away from the backup. A hash worked out from this file, or found beside it, proves nothing.' : 'This machine made this backup itself.'] : []), ...(plan.unverified.length ? [`These stay inactive until you accept them at a terminal: ${plan.unverified.join(', ')}`] : []), ...say(plan.notices),
          ...(plan.conflicts.length ? ['Nothing can be applied while a conflict is listed.'] : ['Nothing was written. To apply it, run the same command again with these added:', `  --apply --expect ${plan.hash}`]),
        ],
      };
    }
    const done = await applyRestore(dirs, input, expect);
    recordUse('restore', done.restored);
    const shown = done;
    const notices: Notice[] = [
      ...(done.unverified.length ? [{ code: 'custody_unverified', message: `These credentials are restored but inactive.${done.origin_proof ? ' This is the backup it should be, but that alone never puts a credential to use.' : ''} The owner puts each one to use: preview gbrain custody accept${done.origin_proof === 'bundle_hash' ? ' with the same --bundle-sha256' : ''}, then apply it at a terminal and type yes there. The recovery key does not replace that yes.`, ids: done.unverified }] : []),
      ...(done.bundle_recovery_id !== done.recovery_id ? [{ code: 'custody_other_recovery_key', message: `This machine kept its own recovery key ${done.recovery_id}. The backup used ${done.bundle_recovery_id}.` }] : []),
    ];
    if (done.readable_export === 'failed') throw custodyError('custody_restore_partial', `Encrypted recovery: ${done.encrypted_recovery}. The encrypted copies are in ${shellPath(dirs.home)}, in folders that only you can open. The names of the encrypted files show the names of the credentials.\nReadable files: failed. ${done.readable_left ? `What this command had written could not all be deleted.${othersText(done.readable_others) || ` Look at ${shellPath(done.readable_left)}.`} To delete the folder: rm -r -- ${shellPath(done.readable_left)}` : 'The ones that this command had written were deleted.'}${done.readable_gone.length ? ` Something else moved or deleted ${done.readable_gone.map(shellPath).join(' ')} before that. If it was moved, any program that runs as you can still read it where it is now.` : ''}${done.encrypted_recovery === 'partial' ? `\nNot in this ${done.source}:\n${[...notFound(done), ...done.omitted.map(item => `  missing: ${item.id} (${item.reason})`)].join('\n')}` : ''}`, { changed: 'partial', reason: 'readable_files', next: done.outstanding.map(id => `Run gbrain custody get ${id} --out <new-file>.`).join(' ') || 'This backup holds no readable file.', detail: { ...shown, notices } });
    if (done.unreadable.length + done.missing.length > 0) {
      throw custodyError('custody_restore_partial', `What opens is restored${done.existing.length ? ' or was already here' : ''}. The rest of that folder is missing or did not open:\n${notFound(done).join('\n')}`, { changed: 'partial', reason: 'folder_incomplete', next: 'Keep that folder and every backup. Look for the missing ones in another backup, or run this again with an older recovery key if one of the files needs it. Then preview gbrain custody accept for each restored name.', detail: { ...shown, notices } });
    }
    if (done.omitted.length > 0) {
      throw custodyError('custody_restore_partial', `What this backup holds is restored${done.existing.length ? ' or was already here' : ''}. It was made without: ${done.omitted.map(item => `${item.id} (${item.reason})`).join(', ')}.`, { changed: 'partial', reason: 'source_incomplete', next: 'Keep every other backup, and look for the missing ones there. Then preview gbrain custody accept for each restored name.', detail: { ...shown, notices } });
    }
    return {
      result: { ok: true, ...shown, notices },
      text: [`Restored ${done.restored.length} credential${done.restored.length === 1 ? '' : 's'}${done.existing.length ? `, ${done.existing.length} already here` : ''}.`, `Machine key: ${done.machine_key.path}`, ...rows('left out of this backup on purpose', done.excluded.filter(item => item.reason === 'backup_false').map(item => item.id)), ...done.written.map(item => `  wrote ${item.path}${item.described_path ? ` (its program reads ${item.described_path}, mode ${item.mode})` : ''}`), ...say(notices), ...olderVersions(done.older, done.source, done.written.length > 0), ...(done.written.length ? [`Delete that folder when you have copied what you need: rm -r -- ${shellPath(dirname(dirname(done.written[0]!.path)))}`] : [])],
    };
  },

  async accept(run) {
    const { parsed } = run;
    const chosen = ['bundle-sha256', 'fingerprint', 'owner-checked'].filter(name => parsed.has(name));
    if (chosen.length > 1) throw invalid('Give one proof: --bundle-sha256, --fingerprint or --owner-checked.', { detail: { field: 'proof' } });
    if (parsed.has('previous') && parsed.has('version')) throw invalid('Use --previous or --version, not both.', { detail: { field: 'version' } });
    const hash = parsed.value('bundle-sha256');
    if (hash !== null && !/^[0-9a-f]{64}$/.test(hash)) throw invalid('--bundle-sha256 takes the 64 characters that the backup command printed.', { detail: { field: 'bundle-sha256' } });
    const fingerprint = parsed.value('fingerprint');
    if (fingerprint !== null && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw invalid('--fingerprint takes SHA256: and 43 more characters.', { detail: { field: 'fingerprint' } });
    const proof: Proof = hash !== null ? { kind: 'bundle_hash', sha256: hash } : fingerprint !== null ? { kind: 'fingerprint', fingerprint } : parsed.has('owner-checked') ? { kind: 'owner_checked' } : null;
    const expect = expected(parsed);
    const input: AcceptInput = { ids: parsed.positionals.map(requireId), version: parsed.value('version'), previous: parsed.has('previous'), proof, given: await run.key(), allowExistingGrant: parsed.has('allow-existing-grant') };
    const dirs = custodyDirs();
    if (expect === null) {
      const plan = await withKeyWhenNeeded(run, input, () => previewAccept(dirs, input));
      return {
        result: { ok: true, preview: true, ...plan },
        text: [
          ...plan.credentials.flatMap(row => [`${row.id}  ${row.type}, ${row.size} bytes, version ${row.version_id}`, `  its program reads: ${row.described_path ?? 'no file is named'}`, `  goes into backups: ${row.backup ? 'yes' : 'no'}`, ...(row.stops_backup.length ? [`  accepting it also stops the backup of: ${row.stops_backup.join(', ')}`] : []), ...(row.remote ? [`  rclone remote: ${row.remote}`] : []), ...(row.target ? [`  points at: ${row.target}`] : []), ...(row.description ? [`  description: ${row.description}`] : []), `  made ${row.created_at}${row.bundle_id ? ` on ${row.origin_id}, from backup ${row.bundle_id}` : ', read from a folder'}`, row.becomes === 'current' ? '  after accepting: this is the version in use' : '  after accepting: an older version, and the one in use stays', ...(row.newer_waiting ? [`  a newer version is waiting too: ${row.newer_waiting}`] : []), ...(row.conflict ? [`  conflict: ${row.conflict}`] : []), ...(row.existing_grant ? [`  the policy already grants it, so accepting opens it at once to: ${row.existing_grant.join('; ')}`, ...(input.allowExistingGrant ? [] : ['  If that is right, preview again with --allow-existing-grant.'])] : [])]),
          ...plan.left_unverified.map(item => `Another version stays unverified: ${item.id} ${item.version_id}. Accept it by itself with --version ${item.version_id}, or remove it with gbrain custody remove ${item.id} --version ${item.version_id} --accept-loss.`),
          'Nothing was changed. To accept, the owner runs this again at a terminal, with one proof and these added, and types yes there:', `  --apply --expect ${plan.hash}`,
          ...(proof ? [] : ['Adding a proof changes the hash, so preview once more with it first.']),
        ],
      };
    }
    if (!run.person) throw ownerAtTerminal();
    const done = await withKeyWhenNeeded(run, input, () => applyAccept(dirs, input, expect, async rows => activationYes(run, ['Put exactly these to use from now on?', ...rows.flatMap(row => rowLines(row))])));
    recordUse('accept', done.accepted.map(item => item.id));
    const notices = [...await autoUpload(run), ...(done.accepted.some(item => item.proof === 'owner_checked') ? [{ code: 'custody_owner_checked', message: 'Accepted because the owner said it was checked. gbrain could not confirm that.' }] : [])];
    return { result: { ok: true, accepted: done.accepted.map(({ id, proof: how, version_id, becomes }) => ({ id, version_id, proof: how, becomes })), left_unverified: done.left_unverified, notices }, text: [...done.accepted.map(item => `Accepted ${item.id} (${item.proof}).${item.becomes === 'current' && item.described_path ? ` To put it in place: gbrain custody get ${item.id} --out ${shellPath(item.described_path)}` : ''}`), ...(done.accepted.some(item => item.becomes === 'current' && item.described_path) ? ['Programs read a file as soon as it is in place.'] : []), ...say(notices)] };
  },

  async 'auto-backup'(run) {
    const choice = run.parsed.positionals[0];
    if (choice !== 'on' && choice !== 'off') throw invalid('Use auto-backup on or auto-backup off.', { detail: { field: 'auto-backup' } });
    const dirs = custodyDirs();
    await withStore(dirs, async session => { writeState(dirs, { ...session.state, auto_backup: choice === 'on' }); });
    return { result: { ok: true, auto_backup: choice === 'on' }, text: [choice === 'on' ? 'Automatic backup is on. It uploads only when storage is set up.' : 'Automatic backup is off. gbrain custody backup still works.'] };
  },
};

const rows = (label: string, ids: readonly string[]): string[] => ids.length ? [`  ${label}: ${ids.join(', ')}`] : [];
/** Names, paths and descriptions can come from a backup, so nothing hidden in them reaches a terminal. */
const shown = (text: string): string => text.split('\n').map(visible).join('\n');
const applyHint = (command: string, hash: string): string[] => ['Nothing was changed. To apply it:', `  gbrain custody ${command} --apply --expect ${hash}`];
const noStorage = (): Error => invalid('No storage is set up in the gbrain configuration.', { next: 'Use gbrain custody backup --out <file>, then move that file off this machine.', detail: { field: 'storage' } });

function backupReply(done: BackupResult, sealed: SealReport, storage: string | null): Reply {
  const notices = sealNotices(sealed, storage), result: Result = { ok: true, ...done, sealed: sealed.sealed, notices };
  if (!done.discoverable && done.state === 'exported' && done.object) throw custodyError('custody_backup_unverified', 'The backup was uploaded and reads back exactly, but listing the storage does not find it.', { changed: 'partial', next: 'Save the object name shown here with the recovery key. Then let this storage login list objects, and back up again once.', detail: { ...done, ok: false } });
  if (done.old_stores.length > 0) throw custodyError('custody_backup_incomplete', 'The backup is good, but a store that was moved aside is not part of it.', { changed: 'partial', next: 'Run gbrain custody doctor. It names the folder, how to bring back what is in it, and how to remove it.', detail: { ...done, ok: false } });
  if (done.omitted.length > 0 || done.pending_bundles.length > 0) throw custodyError('custody_backup_incomplete', done.omitted.length > 0 ? `The backup is good, but something was left out: ${done.omitted.map(item => `${item.id} (${item.reason})`).join(', ')}.` : 'The backup is good, but a kept backup that could not be opened here is not part of it.', { changed: 'partial', ...(done.unusable.length > 0 ? { next: done.unusable.map(item => unusableNotice(item).message).join(' ') } : {}), detail: { ...done, ok: false } });
  return {
    result,
    text: [...saysSealed(sealed), `Backed up ${done.entries} stored version${done.entries === 1 ? '' : 's'} as ${done.bundle_id} to ${done.object ?? done.destination.replace(/^file:/, '')}.`, `SHA-256: ${done.bundle_sha256}`, `Save that hash with the recovery key ${done.recovery_id}. It proves later that a restored copy is this one.`, ...rows('left out on purpose', done.excluded.map(item => `${item.id} (${item.reason})`)),
      ...(done.all_protected ? ['Every credential is protected.'] : [`Not protected yet: ${done.not_protected.map(item => `${item.id} (${item.reason})`).join(', ')}`]), ...(done.note ? [`! ${done.note}`] : done.state === 'exported' ? ['Move this file off the machine. gbrain cannot see where it goes, so it never counts it as protection.'] : []), 'This worked as a backup of credentials. It does not mean that this machine can be destroyed.', ...say(notices)],
  };
}

/** Deletes nothing. It ends the notices that would otherwise stay although the owner has decided, and says which ones only a deleted file ends. */
async function endNotices(run: Run): Promise<Reply> {
  const { parsed } = run;
  if (parsed.positionals.length > 0 || ['version', 'pending', 'old-set', 'accept-loss', 'apply', 'expect'].some(name => parsed.has(name))) throw invalid('--leftover-notices goes alone.', { detail: { field: 'leftover-notices' } });
  await finishStartOver(run);
  const dirs = custodyDirs(), before = await leftovers(dirs);
  // What needs no record of the store goes first, so a damaged store never keeps a notice.
  await settleOutputs(dirs, true);
  if (before.length > 0) await withStoreLock(dirs, async () => {});
  await settleOutputs(dirs, true);
  const ended = readableLeft(dirs)?.away ? await withStoreLock(dirs, async () => forgetElsewhere(dirs, readState(dirs))) : [];
  const left = await leftovers(dirs), readable = readableLeft(dirs), still = [...left.map(item => item.path), ...(readable?.files ?? [])];
  ended.push(...before.filter(item => item.kind !== 'restore' && !still.includes(item.path)).map(item => item.path));
  const restore = before.some(item => item.kind === 'restore');
  const text = [...(restore ? ['gbrain no longer names the restore that was stopped. What it had restored stays.'] : []), ...(ended.length > 0 ? [`gbrain no longer names this, and did not delete it: ${ended.map(shellPath).join(' ')}.`] : [])];
  if (still.length > 0) throw custodyError('custody_destination_exists', [...text, `This is named until it is gone: ${still.map(shellPath).join(' ')}. gbrain deleted nothing.`].join(' '), { reason: 'leftovers_stay', next: 'The notices say what each one is and how to delete it.', changed: text.length > 0 ? 'partial' : 'nothing', detail: { ended, kept: still } });
  return { result: { ok: true, ended, kept: [] }, text: text.length > 0 ? text : ['No command left anything that gbrain knows of. Nothing was deleted.'] };
}

function expected(parsed: Parsed): string | null {
  const hash = parsed.value('expect');
  if (parsed.has('apply') !== (hash !== null)) throw invalid('--apply and --expect go together. Preview first to get the hash.', { detail: { field: 'expect' } });
  return hash;
}

const rulesFor = (run: Run, needSources = true) => destinationRules(custodyDirs(), needSources ? run.deps.openEngine ?? null : null, { git: run.parsed.has('allow-git-destination'), unchecked: !needSources || run.parsed.has('allow-unchecked-destination') });

const ROTATE_INSTEAD = 'Lost the recovery key, but this computer still opens your credentials? Run gbrain custody recovery rotate, not init --start-over.';
const stillOpens = async (dirs: ReturnType<typeof custodyDirs>): Promise<boolean> => { try { return (await openStore(dirs)).state.credentials.length > 0; } catch { return false; } }; // silent-read-ok: a store that does not open is what starting over is for

async function requireYes(run: Run, question: string): Promise<void> {
  const answer = await (run.deps.ask ?? (prompt => promptLineStderr(prompt)))(`${shown(question)} Type yes: `);
  if (answer?.trim().toLowerCase() !== 'yes') throw custodyError('custody_owner_needed', 'The owner did not say yes.');
}
async function requireOwnerOrKey(run: Run, question: string): Promise<void> {
  if (!run.person) throw custodyError('custody_owner_needed', 'This needs the owner at a terminal, or the recovery key.');
  await requireYes(run, question);
}

/** Putting a restored credential to use has one way: this question, at the terminal, about exactly the versions it names. */
const ownerAtTerminal = (): Error => custodyError('custody_owner_needed', 'Putting a restored credential to use needs the owner to type yes at a terminal. No key, hash or option replaces that.', { next: 'The owner opens a terminal on this machine and runs the same command there.' });
async function activationYes(run: Run, lines: string[]): Promise<void> {
  if (!run.person) throw ownerAtTerminal();
  await requireYes(run, `${lines.join('\n')}\n`);
}
const rowLines = (row: AcceptRow): string[] => [`  ${row.id}: version ${row.version_id}, ${row.type}, ${row.size} bytes, ${row.described_path ? `for ${row.described_path}` : 'no file named'}, ${row.backup ? 'goes into backups' : 'stays out of backups'}, ${row.becomes === 'current' ? 'becomes the version in use' : 'joins as an older version'}`, ...(row.existing_grant ? [`  This opens it at once to: ${row.existing_grant.join('; ')}`] : []), ...(row.stops_backup.length ? [`  This also stops the backup of: ${row.stops_backup.join(', ')}`] : [])];

/** Comparing with a file that is already in place needs the recovery key. At a terminal it is asked for only then. */
async function withKeyWhenNeeded<T>(run: Run, input: AcceptInput, work: () => Promise<T>): Promise<T> {
  try { return await work(); }
  catch (error) {
    if (input.given || !run.person || !isCustodyError(error, 'custody_recovery_key_required')) throw error;
    input.given = await run.requireKey();
    return work();
  }
}

/** These change nothing at all, a preview included, so they leave the records of what a killed command left as they are. Every other command first drops those of things that are gone. */
const onlyLooks = ({ command, has }: Parsed): boolean => ['list', 'status', 'doctor'].includes(command) || command === 'backup' && has('list') || ['restore', 'accept', 'remove'].includes(command) && !has('apply');
/** Every command that may write first finishes a start-over that was stopped, so none meets a store that is half moved. */
async function finishStartOver(run: Run): Promise<void> {
  const dirs = custodyDirs();
  if (!existsSync(switchPath(dirs))) return;
  await withStoreLock(dirs, async () => {}, run.parsed.has('start-over'));
  if (existsSync(switchPath(dirs))) return;
  run.warn('A start-over that was stopped is finished now, and the store in use is the new, empty one. No credential is gone. gbrain custody doctor says how to bring the old ones back.');
}
/** Every command names what stopped commands left, unless its own answer already does. */
async function leftNotices(said: readonly Notice[] = []): Promise<Notice[]> {
  const dirs = custodyDirs(), left = readableLeft(dirs);
  return [
    ...(await leftovers(dirs)).map(leftoverNotice),
    ...(left && !said.some(notice => (notice.detail as { folder?: unknown } | undefined)?.folder === left.folder) ? [readableNotice(left)] : []),
  ];
}

export async function runCustody(args: string[], deps: CustodyDeps = {}): Promise<number> {
  if (args.length === 1 && args[0] === BESIDE_EDITOR) return runBesideEditor(process.env);
  let taken: Promise<string | null> = Promise.resolve(null);
  const out = deps.stdout ?? (text => { taken = new Promise(resume => process.stdout.write(text, error => resume(error ? (error as NodeJS.ErrnoException).code ?? 'unknown error' : null))); });
  const err = deps.stderr ?? (text => { process.stderr.write(text); });
  let json = args.includes('--json');
  let exit = 0, isReply = false;
  const stopped = watchStops();
  try {
    const parsed = parseCustodyArgs(args);
    ({ json } = parsed);
    if (parsed.help) out(`${USAGE}\n`);
    else {
      const person = deps.person ?? personAtTerminal();
      const key = async () => givenKey(parsed, deps);
      const run: Run = {
        parsed, deps, person, key, warn: text => err(`! ${shown(text)}\n`), target: async () => deps.target !== undefined ? deps.target : configuredTarget(),
        requireKey: async () => {
          const given = await key();
          if (given) return given;
          if (!person) return keyRequired();
          const typed = await (deps.askHidden ?? readHidden)('Recovery key (hidden): ');
          return typed ? { key: await parseRecoveryKey(typed), source: 'prompt', path: null } : keyRequired();
        },
      };
      if (!onlyLooks(parsed)) { await finishStartOver(run); await settleOutputs(custodyDirs()); }
      const reply = await HANDLERS[parsed.command]!(run);
      exit = reply.exit ?? 0;
      const left = await leftNotices(reply.result.notices);
      if (left.length > 0) reply.result.notices = [...(reply.result.notices ?? []), ...left];
      out(json ? `${JSON.stringify(reply.result, null, 2)}\n` : `${shown([...reply.text, ...say(left)].join('\n'))}\n`);
      isReply = true;
    }
  } catch (caught) {
    if (caught instanceof StoppedError) {
      const left = await leftNotices();
      exit = 1;
      err(`${shown([caught.early || left.length > 0 ? caught.message : `Stopped. ${caught.outcome}, and nothing readable of it is left.`, ...say(left)].join('\n'))}\n`);
    }
    else {
      const failure = custodyFailure(caught);
      exit = failure.exit;
      const left = await leftNotices(failure.json.notices as Notice[] | undefined);
      if (json) out(`${JSON.stringify({ ...failure.json, ...(left.length > 0 ? { notices: [...(failure.json.notices as Notice[] | undefined ?? []), ...left] } : {}) }, null, 2)}\n`); else err(`${shown([failure.text, ...say(left)].join('\n'))}\n`);
    }
  }
  const { failed, folders } = await sayAnswered(taken, isReply);
  if (failed && failed !== 'EPIPE' || folders.length > 0) {
    exit ||= 1;
    err(`${shown([...(failed ? [`The answer could not be written to the output (${failed}).`] : []), ...(folders.length > 0 ? [`The restore is done. Its readable files are in ${folders.map(folder => shellPath(folder)).join(', ')}. Any program that runs as you can read them, so delete that folder when you have what you need. gbrain custody status names it until then.`] : ['gbrain custody status says how things are now.'])].join(' '))}\n`);
  }
  exit = stopped() ?? exit;
  setCliExitVerdict(exit);
  return exit;
}
