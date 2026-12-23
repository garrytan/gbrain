/**
 * A link inside an HTML comment (`<!-- ask [[people/alice-example]] later -->`)
 * is hidden text, but `gbrain import` wrote it as a real `mentions` edge, so
 * `backlinks` listed a page that never visibly links. This runs the real
 * commands against a scratch PGLite brain and reads the graph back.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe('gbrain import does not link through HTML comments', () => {
  test('a commented-out link writes no edge; a visible one still does', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-comment-link-'));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    const env = { HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    expect((await runCli(['init', '--pglite', '--no-embedding', '--json'], { env })).exitCode).toBe(0);
    const vault = join(root, 'vault');
    mkdirSync(join(vault, 'people'), { recursive: true });
    mkdirSync(join(vault, 'notes'), { recursive: true });
    writeFileSync(join(vault, 'people', 'alice-example.md'), '---\ntype: person\ntitle: Alice Example\n---\nAlice.\n');
    writeFileSync(join(vault, 'notes', 'commented.md'), '---\ntitle: Commented\n---\nNothing here.\n<!-- TODO maybe ask [[people/alice-example]] later -->\n');
    writeFileSync(join(vault, 'notes', 'visible.md'), '---\ntitle: Visible\n---\nMet [[people/alice-example]] today.\n');

    expect((await runCli(['import', vault, '--no-embed'], { env })).exitCode).toBe(0);

    const backlinks = await runCli(['backlinks', 'people/alice-example'], { env });
    expect(backlinks.exitCode).toBe(0);
    const from = (JSON.parse(backlinks.stdout) as Array<{ from_slug: string }>).map((l) => l.from_slug).sort();
    expect(from).toEqual(['notes/visible']);
  }, 240_000);
});
