import { expect, test, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runFiles } from '../src/commands/files.ts';
import { withEnv } from './helpers/with-env.ts';

test('both previews understand an unversioned current-directory prefix', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cabinet-'));
  const store = join(root, 'store');
  const folder = join(root, 'drawings');
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const dir of [store, folder, join(root, '.gbrain')]) mkdirSync(dir);
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'pglite', storage: { backend: 'local', bucket: 'sketches', localPath: store },
    }));
    for (const dir of [store, folder]) writeFileSync(join(dir, 'leaf.pdf'), Buffer.alloc(41000, 19));
    const marker = join(folder, '.supabase');
    writeFileSync(marker, 'bucket: sketches\nprefix: ./\nfile_count: 1\n');
    const preview = async (action: string) => {
      log.mockClear();
      try {
        await runFiles({} as never, [action, folder, '--dry-run']);
        return log.mock.calls.flat().join('\n');
      } catch { return 'refused'; }
    };
    await withEnv({ GBRAIN_HOME: root }, async () => {
      expect(await preview('mirror')).toMatch(/drawings-[a-f0-9]{12}\/leaf\.pdf/);
      expect(await preview('redirect')).toContain('leaf.pdf -> leaf.pdf');
      writeFileSync(marker, 'key_version: 2\nprefix: ./\n');
      expect(await preview('mirror')).toBe('refused');
    });
  } finally {
    log.mockRestore();
    err.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
