import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { flushDirectory } from '../fs-durable.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { digest } from './digest.ts';
import { canonicalFilesystemPath } from './root-registry.ts';
import { ownershipReservationMissingError } from './owner-marker.ts';
import { adoptTransferredRootStamp, assertNoPhysicalRootOverlap, assertPhysicalRoot, describeForeignPhysicalRoot, foreignPhysicalRootError, lostReservationStamp, physicalRootError,
  physicalRootReservationPath, readPhysicalRootReservation, readPhysicalRootStamp, replacePhysicalRootReservation, restorePhysicalRootReservation,
  type PhysicalRootReservation, type PhysicalRootStamp } from './physical-root-record.ts';

type Identity = Pick<PhysicalRootReservation, 'brainId' | 'worktreeId' | 'hostId' | 'coordinationPath'>;
export interface PhysicalRootRecovery {
  hostId: string;
  before: { reservation: PhysicalRootReservation | null; stamp: PhysicalRootStamp | null };
  reservation: PhysicalRootReservation;
  stamp: PhysicalRootStamp;
  /** #5914: prepared with `--confirm-relocated-root`; the inode and birth comparisons were waived and accept must repeat the flag. */
  relocated?: true;
}

/**
 * `relocated` (#5914, `--confirm-relocated-root`) waives only the inode and
 * birth-time comparisons of a directory recreated at the same path. It needs
 * the outside-root reservation (a copied in-root stamp alone is never
 * authority) and every other field to agree; the returned reservation carries
 * the live directory identity so the repair re-stamps from it.
 */
export function inspectPhysicalRootRecovery(root: string, identity: Identity & { token?: string }, opts: { relocated?: boolean } = {}): PhysicalRootRecovery {
  if (realpathSync(root) !== root || lstatSync(root).isSymbolicLink()) throw physicalRootError();
  const rel = relative(root, identity.coordinationPath);
  if (canonicalFilesystemPath(identity.coordinationPath) !== identity.coordinationPath
    || !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) throw physicalRootError();
  const reservation = readPhysicalRootReservation(root), stamp = readPhysicalRootStamp(root), info = statSync(root, { bigint: true });
  if (!info.isDirectory()) throw physicalRootError();
  if (opts.relocated && !reservation) {
    // #10260: a stamp that still identifies this exact directory points at the plain self-transfer, which re-creates the reservation.
    if (lostReservationStamp(root, { brainId: identity.brainId, worktreeId: identity.worktreeId })) throw ownershipReservationMissingError(undefined, undefined,
      'No ownership reservation exists beside this checkout, so --confirm-relocated-root cannot confirm a relocation; the checkout\'s stamp still identifies this exact directory, so the self-transfer without --confirm-relocated-root re-creates the reservation.');
    throw physicalRootError('No ownership reservation exists beside this checkout, so the relocation cannot be confirmed; a copied stamp alone is not authority.');
  }
  if (reservation && (reservation.brainId !== identity.brainId || reservation.worktreeId !== identity.worktreeId
    || reservation.coordinationPath !== identity.coordinationPath)) throw physicalRootError();
  const sameDirectory = (inode: string, birth: string) => opts.relocated || inode === info.ino.toString() && birth === info.birthtimeNs.toString();
  if (stamp && (stamp.brainId !== identity.brainId || stamp.worktreeId !== identity.worktreeId || stamp.root !== root
    || reservation && stamp.token !== reservation.token || !sameDirectory(stamp.inode, stamp.birth))) throw physicalRootError();
  if (!stamp && reservation && !sameDirectory(reservation.initialInode ?? '', reservation.initialBirth ?? '')) throw physicalRootError();
  assertNoPhysicalRootOverlap(root);
  const live = { initialDevice: info.dev.toString(), initialInode: info.ino.toString(), initialBirth: info.birthtimeNs.toString() };
  const target: PhysicalRootReservation = reservation ? opts.relocated ? { ...reservation, ...live } : reservation
    : { version: 1, ...identity, root, token: stamp?.token ?? identity.token ?? randomUUID(), ...live };
  return { hostId: identity.hostId, before: { reservation, stamp }, reservation: target, stamp: { version: 1, token: target.token,
    brainId: target.brainId, worktreeId: target.worktreeId, root, device: info.dev.toString(), inode: info.ino.toString(), birth: info.birthtimeNs.toString() },
    ...(opts.relocated ? { relocated: true as const } : {}) };
}

export function repairPhysicalRoot(root: string, recovery: PhysicalRootRecovery,
  identity: Omit<Identity, 'brainId'>, dryRun = false): void {
  const target = recovery.reservation;
  if (target.root !== root || target.worktreeId !== identity.worktreeId || recovery.hostId !== identity.hostId
    || target.coordinationPath !== identity.coordinationPath) throw physicalRootError();
  const current = inspectPhysicalRootRecovery(root, { ...target, hostId: identity.hostId }, { relocated: recovery.relocated === true });
  const same = (a: unknown, b: unknown) => digest(a) === digest(b);
  if (!same(current.stamp, recovery.stamp)
    || !same(current.before.reservation, recovery.before.reservation) && !same(current.before.reservation, target)
    || !same(current.before.stamp, recovery.before.stamp) && !same(current.before.stamp, recovery.stamp)) throw physicalRootError('Physical identity changed after transfer preparation; inspect the retained recovery state.');
  if (dryRun) return;
  if (recovery.relocated && recovery.before.reservation) replacePhysicalRootReservation(root, recovery.before.reservation, target);
  else restorePhysicalRootReservation(target);
  if (!same(readPhysicalRootReservation(root), target)) throw physicalRootError();
  adoptTransferredRootStamp(root, target, target.token);
  assertPhysicalRoot(root, identity);
}

export interface LivePhysicalRootRebindSnapshot {
  root: string;
  live: { device: string; inode: string; birth: string };
  before: { reservation: PhysicalRootReservation | null; stamp: PhysicalRootStamp | null };
  target: PhysicalRootReservation;
}

/**
 * Inspects a live directory at its already-registered canonical path for local-only
 * checkout identity rebind. Refuses symlinks, foreign markers (on the root or any
 * ancestor), non-private ownership records, overlapping worktrees, moved stamps, or
 * conflicting ownership tokens.
 */
export function inspectLivePhysicalRootForRebind(root: string, identity: Identity): LivePhysicalRootRebindSnapshot {
  let real: string;
  let linkStat: ReturnType<typeof lstatSync>;
  let info: ReturnType<typeof statSync>;
  try {
    real = realpathSync(root);
    linkStat = lstatSync(root);
    info = statSync(root, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw physicalRootError(code === 'ENOENT' ? 'The registered checkout directory does not exist.' : 'The registered checkout directory could not be inspected.');
  }
  if (real !== root || linkStat.isSymbolicLink() || !info.isDirectory()) throw physicalRootError();
  const rel = relative(root, identity.coordinationPath);
  if (canonicalFilesystemPath(identity.coordinationPath) !== identity.coordinationPath
    || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))) throw physicalRootError();
  if (describeForeignPhysicalRoot(root, identity.brainId)) throw foreignPhysicalRootError();
  const reservation = readPhysicalRootReservation(root);
  const stamp = readPhysicalRootStamp(root);
  if (reservation && (reservation.brainId !== identity.brainId || reservation.worktreeId !== identity.worktreeId
    || reservation.root !== root || reservation.coordinationPath !== identity.coordinationPath)) throw physicalRootError();
  if (stamp && (stamp.brainId !== identity.brainId || stamp.worktreeId !== identity.worktreeId
    || stamp.root !== root || (reservation && stamp.token !== reservation.token))) throw physicalRootError();
  assertNoPhysicalRootOverlap(root);
  const live = { device: info.dev.toString(), inode: info.ino.toString(), birth: info.birthtimeNs.toString() };
  const target: PhysicalRootReservation = reservation
    ? { ...reservation, initialDevice: live.device, initialInode: live.inode, initialBirth: live.birth }
    : { version: 1, ...identity, root, token: stamp?.token ?? randomUUID(), initialDevice: live.device, initialInode: live.inode, initialBirth: live.birth };
  return { root, live, before: { reservation, stamp }, target };
}

/**
 * Crash-safely re-stamps a verified local checkout after DB ownership and git/file
 * integrity checks succeed. Re-checks exact (dev, ino, birthtimeNs) before writing
 * and updates the outside-root reservation via CAS before atomically adopting the stamp.
 */
export function applyLocalCheckoutRebind(snapshot: LivePhysicalRootRebindSnapshot): void {
  const { root, live, before, target } = snapshot;
  let real: string;
  let linkStat: ReturnType<typeof lstatSync>;
  let current: ReturnType<typeof statSync>;
  try {
    real = realpathSync(root);
    linkStat = lstatSync(root);
    current = statSync(root, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    throw physicalRootError(code === 'ENOENT' ? 'The checkout directory disappeared during checkout identity rebind.' : 'The checkout directory became unreadable during checkout identity rebind.');
  }
  if (real !== root || linkStat.isSymbolicLink() || !current.isDirectory()
    || current.dev.toString() !== live.device
    || current.ino.toString() !== live.inode
    || current.birthtimeNs.toString() !== live.birth) {
    throw physicalRootError('The checkout directory changed during local checkout identity rebind; inspect the directory and retry.');
  }
  if (before.reservation) {
    replacePhysicalRootReservation(root, before.reservation, target);
  } else {
    // Reserve-then-scan protocol when creating a new reservation: publish the
    // reservation first so another brain's concurrent scan sees it, then verify
    // zero overlap/foreign ownership and remove only our new reservation on failure.
    restorePhysicalRootReservation(target);
    // Verify THIS attempt actually created the reservation (restorePhysicalRootReservation
    // is O_EXCL no-op on EEXIST) so a losing race can never unlink another brain's record.
    const written = readPhysicalRootReservation(root);
    if (!written || digest(written) !== digest(target)) {
      throw physicalRootError('Another ownership reservation was created concurrently for this checkout.');
    }
    try {
      if (describeForeignPhysicalRoot(root, target.brainId)) throw foreignPhysicalRootError();
      assertNoPhysicalRootOverlap(root);
    } catch (error) {
      const reservationPath = physicalRootReservationPath(root);
      const currentRes = readPhysicalRootReservation(root);
      if (currentRes && digest(currentRes) === digest(target)) {
        try {
          unlinkSync(reservationPath);
          flushDirectory(dirname(reservationPath));
        } catch (cleanupError) {
          const code = (cleanupError as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ENOENT') throw cleanupError;
        }
      }
      throw error;
    }
  }
  if (digest(readPhysicalRootReservation(root)) !== digest(target)) throw physicalRootError('The rebound ownership reservation contains unexpected bytes.');
  adoptTransferredRootStamp(root, target);
  assertPhysicalRoot(root, { worktreeId: target.worktreeId, coordinationPath: target.coordinationPath });
}

const MAX_REBIND_FILE_VERIFY_BYTES = 64 * 1024 * 1024;
const HASH_CHUNK_BYTES = 64 * 1024;

/**
 * Verifies whether a checkout-relative file still matches an expected SHA-256 hash
 * (or is absent when `expectedHash` is null) using O_NOFOLLOW + bounded streaming
 * reads on the opened file descriptor (refusing symlinks and oversized files).
 */
export function matchesExpectedCheckoutFile(root: string, relativePath: string, expectedHash: string | null): boolean {
  const target = join(root, relativePath);
  if (!isWriteTargetContained(target, root)) return false;
  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(target, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT') return expectedHash === null;
    return false;
  }
  try {
    if (expectedHash === null) return false;
    const realTarget = realpathSync(target);
    if (!isWriteTargetContained(realTarget, root)) return false;
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_REBIND_FILE_VERIFY_BYTES) return false;
    const hash = createHash('sha256');
    const buf = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
    let total = 0;
    for (;;) {
      const bytes = readSync(fd, buf, 0, buf.length, null);
      if (bytes === 0) break;
      total += bytes;
      if (total > MAX_REBIND_FILE_VERIFY_BYTES) return false;
      hash.update(buf.subarray(0, bytes));
    }
    return hash.digest('hex') === expectedHash;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ELOOP' || code === 'EACCES' || code === 'EISDIR') return false;
    return false;
  } finally {
    closeSync(fd);
  }
}
