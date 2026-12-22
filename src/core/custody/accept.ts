/**
 * Accepting a restored credential. The proof says where it came from. Only the owner's yes at a terminal, for exactly the
 * versions shown, publishes it to `creds/`: no hash, receipt or key counts as that yes.
 *
 * One commit records the proof for every id. Each id is then published on its own, never over anything, and the next
 * writing command finishes what a crash left. An id whose surroundings changed since the preview stays inactive.
 */
import { lstatSync } from 'node:fs';
import { holdsExactly, type AskOwner } from './bundle.ts';
import { applyChange, writeState, type CustodyDirs, type PlannedFile } from './change.ts';
import { inspectSshKey } from './content.ts';
import { nativePath } from './destination.ts';
import type { CredentialDocument } from './document.ts';
import { openVersion, previewHash, recordKeyFile, requireId, requireRecoveryKey, type GivenKey } from './entries.ts';
import { custodyError, invalid } from './errors.ts';
import { currentPath, openStore, versionPath, withStore, type Session } from './state.ts';
import type { CustodyState, Origin, SourceStat, VersionRecord } from './types.ts';

export type Proof = { kind: 'bundle_hash'; sha256: string } | { kind: 'fingerprint'; fingerprint: string } | { kind: 'owner_checked' } | null;
export interface AcceptInput { ids: readonly string[]; version: string | null; previous: boolean; proof: Proof; given: GivenKey | null }

/** An accepted version is the one in use when none is, and joins the older ones otherwise. */
export type Place = 'current' | 'previous';
export interface AcceptRow {
  id: string; version_id: string; type: string; size: number; described_path: string | null; remote: string | null; target: string | null; backup: boolean;
  description: string | null; created_at: string; origin_id: string | null; bundle_id: string | null; /** Older versions from the same backup, accepted with it. */ with_versions: string[]; becomes: Place; newer_waiting: string | null; stops_backup: string[]; conflict: string | null; existing_grant: null;
}
export interface AcceptPlan { hash: string; credentials: AcceptRow[]; left_unverified: Array<{ id: string; version_id: string }> }

/** Until the policy file exists there is nothing that could already grant an id. */
const POLICY_MODE = 'not_in_use';

const statOf = (path: string | null): SourceStat | null => {
  if (path === null) return null;
  try {
    const stat = lstatSync(nativePath(path), { bigint: true });
    return { ino: String(stat.ino), size: Number(stat.size), mtime_ns: String(stat.mtimeNs), ctime_ns: String(stat.ctimeNs) };
  } catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null; throw error; }
};
const sameStat = (a: SourceStat | null, b: SourceStat | null): boolean => JSON.stringify(a) === JSON.stringify(b);

interface Chosen { shown: VersionRecord; document: CredentialDocument; covered: VersionRecord[]; proof: Origin['status']; becomes: Place; newer: string | null; stops: string[]; conflict: string | null }

/** `backup: false` holds for a file and for a name, so accepting such a copy also stops the backup of what shares either. */
const shares = (record: VersionRecord, id: string, path: string | null): boolean => record.id === id || path !== null && record.described_path === path;
const stopsBackup = (state: CustodyState, id: string, path: string | null): string[] => state.credentials.filter(entry => !entry.current.excluded && shares(entry.current, id, path)).map(entry => entry.id);

/** Restored versions can only wait beside an accepted one of the same credential. A different kind under that name is something else. */
function idConflict(state: CustodyState, record: VersionRecord): string | null {
  const entry = state.credentials.find(item => item.id === record.id);
  return entry && entry.current.type !== record.type ? 'name_in_use' : null;
}

async function choose(session: Session, input: AcceptInput, id: string, applying: boolean): Promise<Chosen> {
  const { state, dirs } = session;
  const waiting = state.unverified.filter(record => record.id === requireId(id));
  if (waiting.length === 0) throw custodyError('custody_not_found', 'No restored credential with that name is waiting to be accepted.', { detail: { id } });
  const older = waiting.filter(record => record.role === 'previous');
  const listed = waiting.map(record => ({ version_id: record.version_id, created_at: record.updated_at }));
  let shown: VersionRecord | undefined;
  if (input.version !== null) shown = waiting.find(record => record.version_id === input.version);
  else if (input.previous) {
    if (older.length > 1) throw invalid('There is more than one older version. Choose one with --version.', { detail: { field: 'previous', id, versions: older.map(record => record.version_id) } });
    shown = older[0];
  } else {
    shown = waiting.find(record => record.role === 'current') ?? (waiting.length === 1 ? waiting[0] : undefined);
    if (!shown) throw invalid(`${id} has ${waiting.length} restored versions, and gbrain cannot tell which one was in use.`, { next: `Preview each one that could be right with gbrain custody accept ${id} --version <version_id>.`, detail: { field: 'version', id, versions: listed } });
  }
  if (!shown) throw custodyError('custody_not_found', 'That version is not waiting to be accepted.', { detail: { id, versions: waiting.map(record => record.version_id) } });
  const { document } = await openVersion(session, session.machine.identity, shown, versionPath(dirs, shown.version_id));

  const receipt = (record: VersionRecord) => record.origin.bundle_sha256 !== null && state.receipts.some(item => item.bundle_sha256 === record.origin.bundle_sha256 && item.bundle_id === record.origin.bundle_id);
  const sameBundle = (test: (record: VersionRecord) => boolean) => input.version === null && !input.previous ? [shown!, ...waiting.filter(record => record !== shown && test(record))] : [shown!];
  let proof: Origin['status'] = 'unverified';
  let covered: VersionRecord[] = [shown];
  if (input.proof?.kind === 'bundle_hash') {
    const { sha256 } = input.proof;
    if (shown.origin.bundle_sha256 !== sha256) throw invalid('That hash does not prove this credential.', { reason: 'origin_mismatch', next: 'Use the hash that was saved when its original backup was made, or prove it with --fingerprint or --owner-checked.', detail: { field: 'bundle-sha256', id } });
    proof = 'bundle_hash'; covered = sameBundle(record => record.origin.bundle_sha256 === sha256);
  } else if (input.proof?.kind === 'fingerprint') {
    const facts = shown.type === 'ssh_private_key' ? inspectSshKey(document.value!) : null;
    if (facts && !facts.derived) {
      throw invalid(facts.passphrase ? 'This key has a passphrase, so gbrain cannot open it to work out its fingerprint. The public part stored beside it proves nothing.' : 'gbrain cannot work out a fingerprint from this kind of private key.', {
        reason: 'fingerprint_not_provable', next: 'Use --bundle-sha256 with the hash saved when the backup was made, or --owner-checked after using the key.', detail: { field: 'fingerprint', id },
      });
    }
    if (!facts?.fingerprint || facts.fingerprint !== input.proof.fingerprint) throw invalid('That fingerprint does not match this credential.', { reason: 'origin_mismatch', next: 'Get the fingerprint from the server or service that uses the key.', detail: { field: 'fingerprint', id } });
    proof = 'fingerprint';
  } else if (input.proof?.kind === 'owner_checked') proof = 'owner_checked';
  else if (receipt(shown)) { proof = 'own_receipt'; covered = sameBundle(receipt); }
  else if (applying) throw invalid('Say how the origin was checked: --bundle-sha256, --fingerprint or --owner-checked.', { detail: { field: 'proof', id } });

  let conflict = idConflict(state, shown);
  const becomes: Place = state.credentials.some(entry => entry.id === id) ? 'previous' : 'current';
  // Within one backup the order is part of what it proves. Across sources only the dates inside can be compared.
  const isNewer = (record: VersionRecord): boolean => record.origin.bundle_id !== null && record.origin.bundle_id === shown!.origin.bundle_id ? waiting.indexOf(record) < waiting.indexOf(shown!) : record.updated_at > shown!.updated_at;
  const newer = becomes === 'current' ? waiting.find(record => !covered.includes(record) && isNewer(record))?.version_id ?? null : null;
  const taken = becomes === 'current' ? statOf(document.descriptor.path) : null;
  if (!conflict && taken) {
    if (!input.given) throw custodyError('custody_recovery_key_required', 'A file is already at the path that this credential describes, and comparing them needs the recovery key.', { detail: { id, described_path: document.descriptor.path } });
    if (!document.value || !holdsExactly(nativePath(document.descriptor.path!), document.value)) conflict = 'described_path_in_use';
  }
  return { shown, document, covered, proof, becomes, newer, stops: shown.excluded ? stopsBackup(state, id, shown.described_path) : [], conflict };
}

const rowOf = ({ shown, covered, document: { descriptor }, becomes, newer, stops, conflict }: Chosen): AcceptRow => ({
  id: shown.id, version_id: shown.version_id, type: shown.type, size: shown.size, described_path: descriptor.path, remote: descriptor.remote,
  target: descriptor.vault ?? (descriptor.harness ? `${descriptor.harness}:${descriptor.grant}` : null), backup: !shown.excluded, description: descriptor.description,
  created_at: shown.created_at, origin_id: shown.origin.source_origin_id, bundle_id: shown.origin.bundle_id, with_versions: covered.filter(record => record !== shown).map(record => record.version_id), becomes, newer_waiting: newer, stops_backup: stops, conflict, existing_grant: null,
});

async function plan(session: Session, input: AcceptInput, applying: boolean): Promise<{ chosen: Chosen[]; plan: AcceptPlan }> {
  if (input.ids.length === 0 || new Set(input.ids).size !== input.ids.length) throw invalid('Name each restored credential once.', { detail: { field: 'name' } });
  if (input.given) requireRecoveryKey(session.state, input.given.key);
  const chosen: Chosen[] = [];
  for (const id of input.ids) chosen.push(await choose(session, input, id, applying));
  const covered = new Set(chosen.flatMap(item => item.covered.map(record => record.version_id)));
  const left = session.state.unverified.filter(record => input.ids.includes(record.id) && !covered.has(record.version_id)).map(record => ({ id: record.id, version_id: record.version_id }));
  return {
    chosen,
    plan: {
      hash: previewHash({ accept: chosen.map(item => [rowOf(item), item.shown.sealed_sha256, item.covered.map(record => record.version_id), item.proof, statOf(item.document.descriptor.path)]), policy: POLICY_MODE, recovery: session.state.recovery.recovery_id }),
      credentials: chosen.map(rowOf), left_unverified: left,
    },
  };
}

export async function previewAccept(dirs: CustodyDirs, input: AcceptInput): Promise<AcceptPlan> {
  return (await plan(await openStore(dirs), input, false)).plan;
}

export interface Accepted { id: string; proof: Origin['status']; version_id: string; described_path: string | null; becomes: Place }
export async function applyAccept(dirs: CustodyDirs, input: AcceptInput, expect: string, askOwner: AskOwner<AcceptRow[]>): Promise<{ accepted: Accepted[]; left_unverified: AcceptPlan['left_unverified'] }> {
  const asPreviewed = async (session: Session) => {
    const made = await plan(session, input, true);
    if (made.plan.hash !== expect) throw custodyError('custody_preview_changed', 'The restored credentials, the proof or the files around them are not what the preview showed.');
    const conflicts = made.chosen.filter(item => item.conflict);
    if (conflicts.length > 0) throw custodyError('custody_restore_conflict', 'A different credential or file is already here.', { next: 'Compare the two, and move or rename one of them before accepting.', detail: { conflicts: conflicts.map(item => ({ id: item.shown.id, reason: item.conflict })) } });
    return made;
  };
  await askOwner((await asPreviewed(await openStore(dirs))).plan.credentials);
  return withStore(dirs, async session => {
    const { chosen, plan: shown } = await asPreviewed(session);
    const at = new Date().toISOString();
    const accepting: CustodyState['accepting'] = chosen.flatMap(item => item.covered.map(record => ({
      id: record.id, version_id: record.version_id, origin: { ...record.origin, status: item.proof, at }, policy_mode: POLICY_MODE, reviewed_grants: [],
      ...(item.becomes === 'current' ? { described_path: item.document.descriptor.path, precheck_stat: statOf(item.document.descriptor.path) } : { described_path: null, precheck_stat: null }),
    })));
    session.state = { ...recordKeyFile(session.state, input.given), accepting };
    writeState(dirs, session.state);
    const { published, held } = await publishAccepted(session);
    const accepted = published.map(record => ({ id: record.id, proof: record.origin.status, version_id: record.version_id, described_path: record.described_path, becomes: record.role }));
    if (held.length > 0) throwHeld(accepted.map(item => item.id), held);
    return { accepted, left_unverified: shown.left_unverified };
  });
}

function throwHeld(accepted: string[], held: Array<{ id: string; reason: string }>): never {
  const detail = { accepted: [...new Set(accepted)], waiting: held };
  if (accepted.length > 0) throw custodyError('custody_accept_partial', 'Some credentials were accepted. The others stay inactive, because something changed since they were checked.', { changed: 'partial', detail });
  throw custodyError('custody_restore_conflict', 'Something changed since these credentials were checked, so they stay inactive.', { next: 'Preview gbrain custody accept again for the ids shown.', detail });
}

/** Publishes each recorded id on its own. What cannot be published is taken off the list, stays inactive and needs a new preview. */
async function publishAccepted(session: Session): Promise<{ published: VersionRecord[]; held: Array<{ id: string; reason: string }> }> {
  const { dirs } = session;
  const published: VersionRecord[] = [];
  const held: Array<{ id: string; reason: string }> = [];
  for (const id of [...new Set(session.state.accepting.map(item => item.id))]) {
    const state = session.state;
    const rows = state.accepting.filter(item => item.id === id);
    const rest = state.accepting.filter(item => item.id !== id);
    const records = rows.flatMap(row => state.unverified.filter(record => record.version_id === row.version_id).map(record => ({ row, record })));
    const reason = records.length !== rows.length ? 'changed' : idConflict(state, records[0]!.record)
      ?? (rows.some(row => row.policy_mode !== POLICY_MODE) ? 'policy_changed' : rows.some(row => !sameStat(statOf(row.described_path), row.precheck_stat)) ? 'described_path_in_use' : null);
    if (reason) { held.push({ id, reason }); session.state = { ...state, accepting: rest }; writeState(dirs, session.state); continue; }
    const entry = state.credentials.find(item => item.id === id) ?? null;
    const made: VersionRecord[] = [];
    const files: PlannedFile[] = [];
    for (const { row, record } of records) {
      const { document, sealed } = await openVersion(session, session.machine.identity, record, versionPath(dirs, record.version_id));
      const facts = record.type === 'ssh_private_key' && document.value ? inspectSshKey(document.value) : null;
      const current = entry === null && made.length === 0;
      made.push({ ...record, origin: row.origin, role: current ? 'current' : 'previous', public_fingerprint: facts?.fingerprint ?? null });
      if (current) files.push({ target: currentPath(dirs, id), bytes: sealed, old: null }, { target: versionPath(dirs, record.version_id), bytes: null, old: record.sealed_sha256 });
    }
    const gone = new Set(made.map(record => record.version_id));
    const mark = (record: VersionRecord): VersionRecord => made.some(item => item.excluded && shares(record, id, item.described_path)) ? { ...record, excluded: true } : record;
    session.state = applyChange(dirs, 'accept', {
      ...state, accepting: rest, unverified: state.unverified.filter(record => !gone.has(record.version_id)),
      credentials: [...state.credentials.filter(item => item.id !== id), entry ? { ...entry, previous: records[0]!.record.role === 'current' ? [...made, ...entry.previous] : [...entry.previous, ...made] } : { id, current: made[0]!, previous: made.slice(1) }].map(item => ({ ...item, current: mark(item.current), previous: item.previous.map(mark) })).sort((a, b) => a.id < b.id ? -1 : 1),
    }, files);
    published.push(...made);
  }
  return { published, held };
}

/** Finishes what a crash left between the proof and the last publication, before another command does its own work. */
export async function finishAccepting(session: Session): Promise<void> {
  const { published, held } = await publishAccepted(session);
  if (held.length > 0) throwHeld(published.map(record => record.id), held);
}
