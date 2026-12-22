/**
 * #13510: the pack parser stopped at the first line it could not place and returned what it had read so far. The pack
 * validated, and the next `gbrain schema` mutation wrote the file back without the types below that line.
 *
 * Protects: a pack is read whole or refused with the line, and a refused pack keeps its bytes. Bun's own YAML parser is
 * the reference for what a readable file says. Real files, the real mutation path and the real CLI; no database.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadPackFromString, parseYamlMini, SchemaPackLoaderError } from '../src/core/schema-pack/loader.ts';
import { addTypeToPack, applyMutationsAtomic, SchemaPackMutationError } from '../src/core/schema-pack/mutate.ts';
import { _resetPackCacheForTests } from '../src/core/schema-pack/registry.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';

const HEAD = 'api_version: gbrain-schema-pack-v1\nname: garden\nversion: 0.0.1\nextends: null\n';
const TYPES = `page_types:
  - name: bed
    primitive: entity
    path_prefixes: [beds/]
  - name: harvest
    primitive: temporal
    path_prefixes: [harvests/]
link_types:
  - name: grown_in
    inference:
      page_type: harvest
      target_type: bed
`;
const WRAPPED = `${HEAD}description: What grows in the garden, one page per
  bed and one per harvest
${TYPES}`;
const QUOTED_OVER_TWO_LINES = `${HEAD}description: "What grows in the garden, one page per\n  bed"\n${TYPES}`;

describe('a readable pack is read to its last line, as YAML reads it', () => {
  test.each([
    ['one line each (control)', `${HEAD}description: What grows\n${TYPES}`],
    ['a wrapped description', WRAPPED],
    ['a description wrapped over three lines at different depths', `${HEAD}description: What grows,\n      bed by bed,\n  all year # ours\n${TYPES}`],
    ['a wrapped description inside a list entry', `${HEAD}filing_rules:\n  - kind: bed\n    directory: beds/\n    description: One page per bed,\n      named after its corner\n  - kind: harvest\n    directory: harvests/\n${TYPES}`],
    ['a wrapped list item', `${HEAD}takes_kinds:\n  - fact\n  - open\n    question\n${TYPES}`],
    ['nested keys indented by four spaces', `${HEAD}link_types:\n    - name: grown_in\n      inference:\n          regex: \\bgrown in\\b\n    - name: next_to\npage_types:\n    - name: bed\n      primitive: entity\n`],
    ['nested keys indented by one space', `${HEAD}link_types:\n - name: grown_in\n   inference:\n    regex: grown\n${TYPES.slice(0, TYPES.indexOf('link_types'))}`],
    ['three spaces after the dash', `${HEAD}page_types:\n  -   name: bed\n      primitive: entity\n  -   name: harvest\n      primitive: temporal\n`],
    ['lists in the column of their key', `${HEAD}page_types:\n- name: bed\n  primitive: entity\n  path_prefixes:\n  - beds/\n- name: harvest\n  primitive: temporal\nlink_types:\n- name: grown_in\n`],
    ['a block of text as the first key of a list entry', `${HEAD}filing_rules:\n  - description: |-\n      One page per bed.\n    kind: bed\n    directory: beds/\n${TYPES}`],
    ['a # inside a word', `${HEAD}description: Notes for the C# port # ours\n${TYPES}`],
    ['a first line of ---', `# The garden pack\n---\n${HEAD}${TYPES}`],
    ['a last line of ...', `${HEAD}${TYPES}...\n\n# end\n`],
  ])('%s', (_name, yaml) => {
    const reference = Bun.YAML.parse(yaml) as Record<string, unknown>;
    expect(parseYamlMini(yaml)).toEqual(reference);
    expect(loadPackFromString(yaml, 'pack.yaml').page_types.map(t => t.name)).toEqual((reference.page_types as Array<{ name: string }>).map(t => t.name));
  });
});

describe('what cannot be placed is refused with its line', () => {
  test.each([
    ['a quoted value over two lines', QUOTED_OVER_TWO_LINES, 6],
    ['a [list] over two lines', `${HEAD}takes_kinds: [fact,\n  take]\n${TYPES}`, 6],
    ['a blank line inside a wrapped value', `${HEAD}description: What grows\n\n  in the garden\n${TYPES}`, 7],
    ['a key one space too deep', `${HEAD}${TYPES.replace('link_types:', ' link_types:')}`, 12],
    ['a key that lost its colon', `${HEAD}${TYPES.replace('link_types:', 'link_types')}`, 12],
    ['a tab for indentation', `${HEAD}page_types:\n\t- name: bed\n`, 6],
    ['a second document', `${HEAD}${TYPES}---\n${HEAD}`, 18],
    ['the same key twice, where the first list would be dropped', `${HEAD}${TYPES}page_types:\n  - name: tool\n    primitive: entity\n`, 17],
    ['the same key twice in a list entry', `${HEAD}page_types:\n  - name: bed\n    primitive: entity\n    aliases: [plot]\n    aliases: [patch]\n`, 9],
    ['a comma inside a quoted list item', `${HEAD}page_types:\n  - name: bed\n    primitive: entity\n    aliases: ['plot, raised', patch]\n`, 8],
  ])('%s', (_name, yaml, line) => {
    let error: unknown = null;
    try { loadPackFromString(yaml, 'pack.yaml'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SchemaPackLoaderError);
    expect((error as SchemaPackLoaderError).code).toBe('PARSE_ERROR');
    expect((error as Error).message).toContain(`line ${line}:`);
  });
});

describe('a schema command never writes back less than the file holds', () => {
  let home: string;
  let path: string;
  beforeEach(() => {
    _resetPackCacheForTests();
    home = mkdtempSync(join(tmpdir(), 'gbrain-pack-whole-'));
    const dir = join(home, '.gbrain', 'schema-packs', 'garden');
    mkdirSync(dir, { recursive: true });
    path = join(dir, 'pack.yaml');
  });
  afterEach(() => {
    _resetPackCacheForTests();
    rmSync(home, { recursive: true, force: true });
  });
  const inHome = (run: () => Promise<void>) => withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit') }, run);
  const tool = { name: 'tool', primitive: 'entity' as const, prefix: 'tools/' };

  test('add-type keeps every type below a wrapped description', async () => {
    writeFileSync(path, WRAPPED);
    await inHome(async () => { await addTypeToPack('garden', tool, { lockDir: join(home, 'locks') }); });
    const after = loadPackFromString(readFileSync(path, 'utf-8'), path);
    expect(after.page_types.map(t => [t.name, t.path_prefixes])).toEqual([['bed', ['beds/']], ['harvest', ['harvests/']], ['tool', ['tools/']]]);
    expect(after.link_types.map(l => l.name)).toEqual(['grown_in']);
    expect(after.description).toBe('What grows in the garden, one page per bed and one per harvest');
  });

  test('a single mutation and a batch refuse an unreadable pack and leave its bytes', async () => {
    writeFileSync(path, QUOTED_OVER_TWO_LINES);
    await inHome(async () => {
      const opts = { lockDir: join(home, 'locks') };
      for (const mutate of [() => addTypeToPack('garden', tool, opts), () => applyMutationsAtomic('garden', [{ op: 'add_type', ...tool }], opts)]) {
        const error = await mutate().then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(SchemaPackMutationError);
        expect(error).toMatchObject({ code: 'PACK_CORRUPT', message: expect.stringContaining('line 6:') });
        expect(readFileSync(path, 'utf-8')).toBe(QUOTED_OVER_TWO_LINES);
      }
    });
  });

  test('the CLI names the line, and a refused fork leaves no folder behind', async () => {
    writeFileSync(path, QUOTED_OVER_TWO_LINES);
    for (const args of [['validate', 'garden'], ['use', 'garden'], ['lint', 'garden'], ['add-type', 'tool', '--primitive', 'entity', '--prefix', 'tools/', '--pack', 'garden'], ['fork', 'garden', 'garden-two']]) {
      const run = await runCli(['schema', ...args], { home });
      expect([args[0], run.exitCode, `${run.stdout}${run.stderr}`]).toEqual([args[0], 1, expect.stringContaining('line 6:')]);
    }
    expect(readFileSync(path, 'utf-8')).toBe(QUOTED_OVER_TWO_LINES);
    expect(existsSync(join(home, '.gbrain', 'schema-packs', 'garden-two'))).toBe(false);
    writeFileSync(path, WRAPPED);
    const read = await runCli(['schema', 'validate', 'garden'], { home });
    expect(read.stdout).toContain('Page types: 2');
  }, 120_000);
});
