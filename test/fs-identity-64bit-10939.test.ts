import { afterEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { companyBrainProfile } from '../src/core/company-brain/policy.ts';
import { refuseOutOverPage } from '../src/commands/publish.ts';
import { sameFile } from '../src/core/repair/slug-spelling.ts';
import {
  rebindContentReceipts, rootIdentity, sameFilesystemId, sameRootIdentity, serializeFilesystemId,
} from '../src/core/shared-skills/receipt-root.ts';
import type { ContentReceiptStore } from '../src/core/engine-sql/writer-admin.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('64-bit and signed filesystem device/inode handling (#10939)', () => {
  test('companyBrainProfile accepts signed negative 64-bit device and inode strings', () => {
    const valid = {
      strategy: 'markdown',
      federated: false,
      slug_root_mode: 'source-root',
      company_brain: {
        version: 1,
        profile: 'company-brain',
        brainId: 'company-example',
        databaseId: randomUUID(),
        receiptId: randomUUID(),
        planDigest: 'a'.repeat(64),
        repository: {
          root: '/tmp/example-repo',
          git_root: '/tmp/example-repo',
          git_dir: '/tmp/example-repo/.git',
          scope: '',
          root_device: '-42',
          root_inode: '-9223372036854775808',
          git_device: '-42',
          git_inode: '18446744073709551615',
          object_format: 'sha1',
        },
        selection: { include: ['people/alice-example.md'], exclude: [], defaults_version: 1 },
        limits: { maxEntries: 10, maxMetadataBytes: 4096, maxFileBytes: 4096 },
        schema: {
          name: 'company-brain',
          version: '1.0.0',
          identity: 'company-brain@1.0.0+deadbeef',
          resolved_digest: 'b'.repeat(64),
        },
        extractorVersion: 'v1',
        approvedRevision: 'c'.repeat(40),
        committedOnly: true,
        noPull: true,
        noEmbed: true,
        noBackfill: true,
        noWriteback: true,
      },
    };
    const parsed = companyBrainProfile(valid);
    expect(parsed?.repository.root_inode).toBe('-9223372036854775808');
    expect(parsed?.repository.root_device).toBe('-42');
    expect(parsed?.repository.git_inode).toBe('18446744073709551615');
  });

  test('companyBrainProfile rejects malformed device/inode strings', () => {
    const bad = {
      strategy: 'markdown',
      federated: false,
      slug_root_mode: 'source-root',
      company_brain: {
        version: 1,
        profile: 'company-brain',
        brainId: 'company-example',
        databaseId: randomUUID(),
        receiptId: randomUUID(),
        planDigest: 'a'.repeat(64),
        repository: {
          root: '/tmp/example-repo',
          git_root: '/tmp/example-repo',
          git_dir: '/tmp/example-repo/.git',
          scope: '',
          root_device: '1',
          root_inode: '--123',
          git_device: '1',
          git_inode: '2',
          object_format: 'sha1',
        },
        selection: { include: ['people/alice-example.md'], exclude: [], defaults_version: 1 },
        limits: { maxEntries: 10, maxMetadataBytes: 4096, maxFileBytes: 4096 },
        schema: {
          name: 'company-brain',
          version: '1.0.0',
          identity: 'company-brain@1.0.0+deadbeef',
          resolved_digest: 'b'.repeat(64),
        },
        extractorVersion: 'v1',
        approvedRevision: 'c'.repeat(40),
        committedOnly: true,
        noPull: true,
        noEmbed: true,
        noBackfill: true,
        noWriteback: true,
      },
    };
    expect(() => companyBrainProfile(bad)).toThrow();
  });

  test('refuseOutOverPage distinguishes 64-bit inodes past 2^53 and refuses exact 64-bit matches', () => {
    const dir = tempDir('gbrain-publish-64bit-');
    const page = join(dir, 'page.md');
    const out = join(dir, 'out.html');
    writeFileSync(page, '# Page\n');
    writeFileSync(out, '<html></html>');

    const distinctStat = (p: string) => ({
      dev: -42n,
      ino: p === page ? 9007199254740992n : 9007199254740993n,
    });
    expect(() => refuseOutOverPage(page, out, distinctStat)).not.toThrow();

    const matchingStat = () => ({ dev: -42n, ino: -9223372036854775808n });
    expect(() => refuseOutOverPage(page, out, matchingStat)).toThrow(/is the page itself/);
  });

  test('sameFile compares device and inode with bigint precision past 2^53', () => {
    const dir = tempDir('gbrain-samefile-64bit-');
    const a = join(dir, 'A.md');
    const b = join(dir, 'a.md');
    writeFileSync(a, '# A\n');
    writeFileSync(b, '# a\n');

    expect(sameFile(a, b, p => ({
      dev: 100n,
      ino: p === a ? 9007199254740992n : 9007199254740993n,
    }))).toBe(false);

    expect(sameFile(a, b, () => ({
      dev: -100n,
      ino: 9007199254740993n,
    }))).toBe(true);
  });

  test('rootIdentity and rebindContentReceipts preserve safe integers as numbers and out-of-range 64-bit IDs as exact strings', async () => {
    const dir = tempDir('gbrain-receipt-64bit-');
    expect(serializeFilesystemId(42n)).toBe(42);
    expect(serializeFilesystemId(-42n)).toBe(-42);
    expect(serializeFilesystemId(9007199254740993n)).toBe('9007199254740993');
    expect(serializeFilesystemId(-9223372036854775808n)).toBe('-9223372036854775808');

    expect(sameRootIdentity(
      { device: -42, inode: '9007199254740992' },
      { device: '-42', inode: '9007199254740993' },
    )).toBe(false);
    expect(sameRootIdentity(
      { device: -42, inode: '9007199254740993' },
      { device: '-42', inode: '9007199254740993' },
    )).toBe(true);

    const bigId = rootIdentity(dir, () => ({
      dev: -42n,
      ino: 9007199254740993n,
      isDirectory: () => true,
    }));
    expect(bigId?.root_identity).toEqual({ device: -42, inode: '9007199254740993' });

    const real = rootIdentity(dir);
    expect(real).not.toBeNull();
    const swaps: Array<{ key: string; value: string }> = [];
    const receiptKey = ['shared_skills', 'content', 'v1', 'default', 'inc-1'].join('.');
    const store: ContentReceiptStore = {
      contentReceiptRows: async () => [{
        key: receiptKey,
        value: JSON.stringify({
          version: 1,
          brain_id: 'brain-a',
          source_id: 'default',
          source_incarnation: 'inc-1',
          owned_root: true,
          root: real!.root,
          root_identity: { device: String(real!.root_identity.device), inode: String(real!.root_identity.inode) },
        }),
        brain_id: 'brain-a',
        source_id: 'default',
        incarnation: 'inc-1',
        local_path: dir,
        relative_path: '',
      }],
      swapConfigValue: async (key, value) => { swaps.push({ key, value }); },
    };
    const moved = await rebindContentReceipts(store, ['wt-1'], 'host-1');
    expect(moved).toEqual([]);
    expect(swaps).toEqual([]);
  });

  test('sameFilesystemId rejects empty strings, booleans, and unsafe numbers even when paired with bigint', () => {
    expect(sameFilesystemId(0n, '')).toBe(false);
    expect(sameFilesystemId(0n, false)).toBe(false);
    expect(sameFilesystemId(1n, true)).toBe(false);
    expect(sameFilesystemId(9007199254740992n, 9007199254740993)).toBe(false);
    expect(sameFilesystemId(9007199254740993n, '9007199254740993')).toBe(true);
    expect(sameFilesystemId(42n, 42)).toBe(true);
  });
});
