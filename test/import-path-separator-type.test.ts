/**
 * `gbrain import <dir>` passes the path.relative() result to frontmatter inference.
 * On Windows that path uses `\`, and the folder rules match on `/` (startsWith
 * 'people/'), so every page without frontmatter fell to the catch-all and was stored
 * as `note` instead of `person` or `company`. This runs the real command against a
 * scratch PGLite brain and reads the pages back. On POSIX the path already uses `/`,
 * so it passes there before and after; it guards Windows.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe('gbrain import infers type and title from a nested folder', () => {
  test('people/alice-example.md is stored as a person titled Alice Example', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-import-sep-'));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    const env = { HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    expect((await runCli(['init', '--pglite', '--no-embedding', '--json'], { env })).exitCode).toBe(0);
    const brain = join(root, 'vault');
    mkdirSync(join(brain, 'people'), { recursive: true });
    mkdirSync(join(brain, 'companies'), { recursive: true });
    writeFileSync(join(brain, 'people', 'alice-example.md'), 'Alice works at acme-example.\n');
    writeFileSync(join(brain, 'companies', 'acme-example.md'), 'A widget maker.\n');

    const imported = await runCli(['import', brain, '--no-embed'], { env });
    expect(imported.exitCode).toBe(0);

    const listed = JSON.parse((await runCli(['list', '--json'], { env })).stdout) as Array<{ slug: string; type: string; title: string }>;
    const bySlug = Object.fromEntries(listed.map((p) => [p.slug, { type: p.type, title: p.title }]));
    expect(bySlug['people/alice-example']).toEqual({ type: 'person', title: 'Alice Example' });
    expect(bySlug['companies/acme-example']).toEqual({ type: 'company', title: 'Acme Example' });
  }, 240_000);
});
