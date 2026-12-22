/**
 * scripts/build-lookup-table.ts (#7233): the "Which gbrain call for which
 * lookup" table is written once in skills/conventions/brain-first.md and
 * copied into AGENTS.md, INSTALL_FOR_AGENTS.md, the bootstrap AGENTS
 * template and skills/RESOLVER.md. Fails when a committed copy drifts from
 * the source region, or when --check stops reporting it.
 */
import { describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expectCleanOrShown } from '../helpers/check-shown.ts';

const REPO = resolve(import.meta.dir, '..', '..');
const SCRIPT = join(REPO, 'scripts/build-lookup-table.ts');
const SOURCE_REGION = /<!-- BEGIN lookup-table -->\n([\s\S]*?)<!-- END lookup-table -->/;
const COPY_REGION = /<!-- BEGIN GENERATED lookup-table[^>]*-->\n([\s\S]*?)<!-- END GENERATED lookup-table -->/;
const COPIES = ['AGENTS.md', 'INSTALL_FOR_AGENTS.md', 'templates/bootstrap/AGENTS.md.template', 'skills/RESOLVER.md'];

describe('build-lookup-table', () => {
  test('every committed copy has the region and is compared with the brain-first source', () => {
    expect(SOURCE_REGION.test(readFileSync(join(REPO, 'skills/conventions/brain-first.md'), 'utf8'))).toBe(true);
    for (const file of COPIES) expect(COPY_REGION.test(readFileSync(join(REPO, file), 'utf8')), file).toBe(true);
    expectCleanOrShown(['bun', SCRIPT, '--check']);
  });
});
