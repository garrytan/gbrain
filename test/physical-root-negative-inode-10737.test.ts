/**
 * #10737: WSL2 VirtioFS over NTFS can report a negative signed inode. The
 * reservation and stamp readers only accepted unsigned digits, so GBrain's own
 * freshly written record was refused `recovery_required`.
 */
import { describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PHYSICAL_ROOT_MARKER, physicalRootReservationPath, readPhysicalRootReservation, readPhysicalRootStamp, reservePhysicalRootRecord,
} from '../src/core/persistence/physical-root-record.ts';

const NEGATIVE_INODE = '-8074875493278981047';

describe('negative signed inode (#10737)', () => {
  test('reservation and stamp records with a negative inode read back', () => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gbrain-neg-ino-')));
    try {
      const root = join(base, 'brain');
      mkdirSync(root);
      reservePhysicalRootRecord(root, { brainId: randomUUID(), worktreeId: randomUUID(), hostId: randomUUID(), coordinationPath: join(base, 'coord') });
      const path = physicalRootReservationPath(root);
      const record = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...record, initialInode: NEGATIVE_INODE }), { mode: 0o600 });
      let reservation: ReturnType<typeof readPhysicalRootReservation> | undefined;
      let reservationError = '';
      try { reservation = readPhysicalRootReservation(root); } catch (error) { reservationError = (error as Error).message; }
      expect(reservationError).toBe('');
      expect(reservation?.initialInode).toBe(NEGATIVE_INODE);

      const marker = join(root, PHYSICAL_ROOT_MARKER);
      writeFileSync(marker, JSON.stringify({
        version: 1, token: record.token, brainId: record.brainId, worktreeId: record.worktreeId, root,
        device: '1', inode: NEGATIVE_INODE, birth: '1',
      }), { mode: 0o600 });
      let stampInode = '';
      let stampError = '';
      try { stampInode = readPhysicalRootStamp(root)?.inode ?? ''; } catch (error) { stampError = (error as Error).message; }
      expect(stampError).toBe('');
      expect(stampInode).toBe(NEGATIVE_INODE);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});
