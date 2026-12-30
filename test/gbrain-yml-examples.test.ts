/**
 * What `storage.db_only` in gbrain.yml keeps out of Git, on every engine.
 *
 * 1. Protects: folders that the user keeps out of Git. The Rust engine reads the file with code of its own (rust-next/.../gbrain-pages/src/storage.rs).
 * 2. Fails when: one of the two readers takes a line of the file in another way than the other.
 * 3. The same examples run in rust-next/stage1-integrated/crates/gbrain-pages/tests/storage.rs.
 * 4. No production seam.
 */
import { expect, test } from 'bun:test';
import { isDeclaredDbOnlySlug, storageConfigFromYaml, unresolvedDbOnlyIn } from '../src/core/storage-config.ts';
import { slugifyPath } from '../src/core/sync.ts';
import examples from './fixtures/gbrain-yml/examples.json';

for (const { why, text, refused, out, in: inGit } of examples as Array<{ why: string; text: string; refused?: boolean; out: string[]; in: string[] }>) test(why, () => {
  let config: ReturnType<typeof storageConfigFromYaml> = null, isRefused = false;
  try { config = storageConfigFromYaml(text, 'gbrain.yml'); isRefused = unresolvedDbOnlyIn(text, config); } catch { isRefused = true; }
  expect(isRefused).toBe(refused ?? false);
  const isOut = (path: string) => isDeclaredDbOnlySlug(path.toLowerCase(), config) || isDeclaredDbOnlySlug(slugifyPath(path), config);
  if (!isRefused) expect([out.filter(isOut), inGit.filter(isOut)]).toEqual([out, []]);
});
