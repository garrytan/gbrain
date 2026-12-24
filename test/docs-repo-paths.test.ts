/**
 * scripts/check-docs-repo-paths.ts reads this repository's documented scripts/
 * and test/ paths. The unit and census lanes skip a doc-only pull request, so
 * verify runs the script itself (check:docs-repo-paths).
 */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { expectCleanOrShown, runCheck } from './helpers/check-shown.ts';

const FIXTURES = join(import.meta.dir, 'fixtures/guards/check-docs-repo-paths.ts');

test('the documented paths of this repository can be checked', () => {
  expectCleanOrShown(['bun', 'scripts/check-docs-repo-paths.ts']);
});

test('a documented path that does not exist is named with its file and line', () => {
  const r = runCheck(['bun', 'scripts/check-docs-repo-paths.ts'], { env: { GBRAIN_GUARD_ROOT: join(FIXTURES, 'bad') } });
  expect(r.status).toBe(1);
  expect(r.output).toContain('docs/guide.md:3 names scripts/deleted-check.sh, which does not exist');
  expect(r.fix).toContain('bun run check:docs-repo-paths');
});
