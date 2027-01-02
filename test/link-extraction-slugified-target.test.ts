/**
 * A markdown link or core-folder wikilink to a file whose name has spaces or
 * accents (`../people/Alice%20Smith.md`, `[[people/Zoé Durand]]`) points at a
 * page import stored under its slugified path (`people/alice-smith`,
 * `people/zoe-durand`). The DB path only lowercased the target, so the link never
 * became an edge on import, sync or `extract --source db`, while
 * `extract --source fs` made it and the next import pruned it again. The
 * slugified form is now offered as an alternative resolution of the same
 * reference; the target as written stays first.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractPageLinks } from '../src/core/link-extraction.ts';
import { extractInternalLinkTargets } from '../src/core/output/validators/link.ts';
import { runCli } from './helpers/cli-spawn.ts';

const resolver = { resolve: async () => null };
const targets = async (slug: string, content: string) =>
  (await extractPageLinks(slug, content, {}, 'concept', resolver)).candidates.map(c => c.targetSlug);

describe('DB-path link candidates for spaced or accented file names', () => {
  test('a %20 markdown link and an accented wikilink offer the slugified target', async () => {
    const out = await targets('companies/acme-example',
      'Met [Alice](../people/Alice%20Smith.md) and [[people/Zoé Durand|Zoé]].');
    expect(out).toContain('people/alice-smith');
    expect(out).toContain('people/zoe-durand');
  });

  test('both forms share one authored reference, the written one first', async () => {
    const { candidates } = await extractPageLinks('companies/acme-example', 'See [Alice](../people/Alice%20Smith.md).', {}, 'concept', resolver);
    const forAlice = candidates.filter(c => c.targetSlug === 'people/alice smith' || c.targetSlug === 'people/alice-smith');
    expect(forAlice.map(c => c.targetSlug)).toEqual(['people/alice smith', 'people/alice-smith']);
    expect(new Set(forAlice.map(c => c.authoredRef?.key)).size).toBe(1);
  });

  test('an already slug-shaped target gets no extra candidate, accented ones included', async () => {
    const out = await targets('companies/acme-example', 'See [Bob](../people/bob-example.md), [[people/carol-example]] and [[people/zoë-example]].');
    expect(out.filter(t => t.startsWith('people/'))).toEqual(['people/bob-example', 'people/carol-example', 'people/zoë-example']);
    const { targets: checked } = extractInternalLinkTargets('companies/acme-example', 'See [Zoë](../people/zoë-example.md).');
    expect(checked.flatMap(t => t.candidates)).not.toContain('people/zoe-example');
  });
});

describe('the write-time link validator checks the same targets', () => {
  test('a %20 markdown link and an accented wikilink list the slugified target as a candidate', () => {
    const { targets } = extractInternalLinkTargets('companies/acme-example', 'Met [Alice](../people/Alice%20Smith.md) and [[people/Zoé Durand|Zoé]].');
    const all = targets.flatMap(t => t.candidates);
    expect(all).toContain('people/alice-smith');
    expect(all).toContain('people/zoe-durand');
  });
});

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

describe('import links pages whose file names have spaces or accents', () => {
  test('both links appear in backlinks and survive a re-import; a missing target links nothing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gbrain-slugified-links-'));
    roots.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    const env = { HOME: home, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_SOURCE: undefined, GBRAIN_SKIP_STARTUP_HOOKS: '1' };
    const vault = join(root, 'vault');
    mkdirSync(join(vault, 'people'), { recursive: true });
    mkdirSync(join(vault, 'companies'));
    writeFileSync(join(vault, 'people', 'Alice Smith.md'), '---\ntitle: Alice Smith\n---\nPerson.\n');
    writeFileSync(join(vault, 'people', 'Zoé Durand.md'), '---\ntitle: Zoé Durand\n---\nPerson.\n');
    const acme = join(vault, 'companies', 'acme-example.md');
    writeFileSync(acme, '---\ntitle: Acme\n---\nMet [Alice](../people/Alice%20Smith.md), [[people/Zoé Durand|Zoé]] and [Nobody](../people/No%20One.md).\n');

    expect((await runCli(['init', '--pglite', '--no-embedding', '--json'], { env })).exitCode).toBe(0);
    expect((await runCli(['import', vault, '--no-embed'], { env })).exitCode).toBe(0);
    const linked = async (slug: string) => (await runCli(['backlinks', slug], { env })).stdout.includes('companies/acme-example');
    expect(await linked('people/alice-smith')).toBe(true);
    expect(await linked('people/zoe-durand')).toBe(true);

    writeFileSync(acme, '---\ntitle: Acme\n---\nMet again: [Alice](../people/Alice%20Smith.md), [[people/Zoé Durand|Zoé]] and [Nobody](../people/No%20One.md).\n');
    expect((await runCli(['import', vault, '--no-embed'], { env })).exitCode).toBe(0);
    expect(await linked('people/alice-smith')).toBe(true);
    expect(await linked('people/zoe-durand')).toBe(true);

    const links = await runCli(['call', 'get_links', JSON.stringify({ slug: 'companies/acme-example' })], { env });
    expect(links.stdout).not.toContain('no-one');
  }, 300_000);
});
