import { expect, test, spyOn } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runFiles } from '../src/commands/files.ts';
import { withEnv } from './helpers/with-env.ts';

test('mirror and redirect handle unversioned ".", "./", "./.", and "./sub" while blocking traversal and v2 dot prefixes (#12984)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cabinet-'));
  const store = join(root, 'store');
  const storeSub = join(store, 'sub');
  const folder = join(root, 'drawings');
  const log = spyOn(console, 'log').mockImplementation(() => {});
  const err = spyOn(console, 'error').mockImplementation(() => {});
  try {
    for (const dir of [store, storeSub, folder, join(root, '.gbrain')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, '.gbrain', 'config.json'), JSON.stringify({
      engine: 'pglite', storage: { backend: 'local', bucket: 'sketches', localPath: store },
    }));
    const bytes = Buffer.alloc(41000, 19);
    for (const dir of [store, storeSub, folder]) writeFileSync(join(dir, 'leaf.pdf'), bytes);
    const marker = join(folder, '.supabase');
    const preview = async (action: string) => {
      log.mockClear();
      try {
        await runFiles({} as never, [action, folder, '--dry-run']);
        return log.mock.calls.flat().join('\n');
      } catch { return 'refused'; }
    };
    await withEnv({ GBRAIN_HOME: root }, async () => {
      for (const rootPrefix of ['./', '.', './.']) {
        writeFileSync(marker, `bucket: sketches\nprefix: ${rootPrefix}\nfile_count: 1\n`);
        expect(await preview('mirror')).toMatch(/drawings-[a-f0-9]{12}\/leaf\.pdf/);
        expect(await preview('redirect')).toContain('leaf.pdf -> leaf.pdf');
      }

      writeFileSync(marker, 'bucket: sketches\nprefix: ./sub\nfile_count: 1\n');
      expect(await preview('mirror')).toContain('Would upload: sub/leaf.pdf');
      expect(await preview('redirect')).toContain('leaf.pdf -> sub/leaf.pdf');

      for (const unsafe of ['./../escape', './sub/../escape', './/sub']) {
        writeFileSync(marker, `bucket: sketches\nprefix: ${unsafe}\nfile_count: 1\n`);
        expect(await preview('mirror')).toBe('refused');
        expect(await preview('redirect')).toBe('refused');
      }

      for (const v2Prefix of ['./', '.', './sub']) {
        writeFileSync(marker, `key_version: 2\nprefix: ${v2Prefix}\n`);
        expect(await preview('mirror')).toBe('refused');
        expect(await preview('redirect')).toBe('refused');
      }
    });
  } finally {
    log.mockRestore();
    err.mockRestore();
    rmSync(root, { recursive: true, force: true });
  }
});
