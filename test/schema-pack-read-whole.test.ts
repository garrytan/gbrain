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
import { addTypeToPack, applyMutationsAtomic, emitYaml, SchemaPackMutationError } from '../src/core/schema-pack/mutate.ts';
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
const UNREADABLE = `${HEAD}description: "What grows" in the garden\n${TYPES}`;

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
    ['line breaks written as a lone carriage return', `# ours\n${HEAD}${TYPES}`.replaceAll('\n', '\r')],
    ['a quoted value over two lines', `${HEAD}description: "What grows in the garden, see\n  #42: never file seedlings here"\n${TYPES}`],
    ['an apostrophe inside a word before a comment', `${HEAD}description: the farmer's list # ours, "not" yours\n${TYPES}`],
    ['a [list] over two lines', `${HEAD}takes_kinds: [fact,\n  take]\n${TYPES}`],
    ['a comma and a # inside quoted list items', `${HEAD}takes_kinds: ['plot, raised', "it\\"s #1", patch]\n${TYPES}`],
    ['a dash on the wrapped line of a list item', `${HEAD}takes_kinds:\n  - tree\n    - beds\n  - test\n${TYPES}`],
    ['a blank line inside a wrapped value', `${HEAD}description: What grows\n\n  in the garden\n${TYPES}`],
    ['a block of text indented by four', `${HEAD}link_types:\n    - name: grown_in\n      inference:\n          regex: |-\n              ^grown in\n${TYPES.slice(0, TYPES.indexOf('link_types'))}`],
    ['a folded block with a paragraph break', `${HEAD}description: >-\n    What grows\n    here\n\n    # not a comment\n${TYPES}`],
    ['a block of text as a list item', `${HEAD}filing_rules:\n  - kind: bed\n    directory: beds/\n    examples:\n      - |-\n        #42 north corner\n      - south\n${TYPES}`],
    ['a block of text with its own indentation number', `${HEAD}description: |2-\n  # Garden\n    # Rules\n${TYPES}`],
    ['a value repeated through an anchor', `${HEAD}link_types:\n  - name: grown_in\n    inference:\n      regex: &where ^bed$\n  - name: next_to\n    inference:\n      regex: *where\n${TYPES.slice(0, TYPES.indexOf('link_types'))}`],
    ['a tagged value', `${HEAD}description: !!str 12\n${TYPES}`],
    ['a web address as a list item', `${HEAD}takes_kinds:\n  - https://garden.example/a\n${TYPES}`],
    ['True written with a capital', `${HEAD}page_types:\n  - name: bed\n    primitive: entity\n    extractable: True\n`],
  ])('%s', (_name, yaml) => {
    const reference = Bun.YAML.parse(yaml) as Record<string, unknown>;
    expect(parseYamlMini(yaml)).toEqual(reference);
    expect(loadPackFromString(yaml, 'pack.yaml').page_types.map(t => t.name)).toEqual((reference.page_types as Array<{ name: string }>).map(t => t.name));
  });
});

test('a last line of --- opens nothing', () => {
  expect(parseYamlMini(`${HEAD}${TYPES}---\n`)).toEqual(Bun.YAML.parse(`${HEAD}${TYPES}`));
});

describe('what cannot be placed is refused with its line', () => {
  test.each([
    ['text after a closing quote', UNREADABLE, 5],
    ['a quote that is never closed', `${HEAD}description: "What grows\n${TYPES}`, 5],
    ['a key one space too deep', `${HEAD}${TYPES.replace('link_types:', ' link_types:')}`, 12],
    ['a key that lost its colon', `${HEAD}${TYPES.replace('link_types:', 'link_types')}`, 13],
    ['a tab for indentation', `${HEAD}page_types:\n\t- name: bed\n`, 6],
    ['a second document', `${HEAD}${TYPES}---\n${HEAD}`, 17],
    ['the same key twice, where the first list would be dropped', `${HEAD}${TYPES}page_types:\n  - name: tool\n    primitive: entity\n`, 17],
    ['the same key twice in a list entry', `${HEAD}page_types:\n  - name: bed\n    primitive: entity\n    aliases: [plot]\n    aliases: [patch]\n`, 9],
    ['a bare value inside { } that also holds other keys', `${HEAD}link_types:\n  - name: grown_in\n    inference: {\n      regex: @foo, page_type: harvest, target_type: bed,\n    }\n`, 8],
    ['a list of { } over several lines with a bare value', `${HEAD}link_types: [\n  {\n    name: @grows }, { name: gone\n  }\n]\n`, 7],
    ['a # inside quotes in a value YAML cannot read', `${HEAD}description: Note: "farmer #42 needs a bed" # note\n${TYPES}`, 5],
    ['a # inside single quotes in a value YAML cannot read', `${HEAD}description: Note: 'farmer #42' # note\n${TYPES}`, 5],
    ['a # inside quotes in a value YAML would cut there', `${HEAD}description: See "issue # 4" before filing\n${TYPES}`, 5],
    ['a # inside single quotes in a rule', `${HEAD}link_types:\n  - name: grown_in\n    inference:\n      regex: ^see 'issue #42'$\n`, 8],
    ['a # inside quotes that close far away', `${HEAD}description: See "issue #42 ${'z'.repeat(5000)}" before filing\n${TYPES}`, 5],
    ...['The \'90s beds, see "issue # 4" first', '5" pots, see \'issue # 4\' first', 'the farmer\'s list # the farmer\'s own', 'x\'issue # 4\''].map(text => [`a # between quotes: ${text}`, `${HEAD}description: ${text}\n${TYPES}`, 5] as [string, string, number]),
    ['a # inside quotes after an escaped quote on the same line', `${HEAD}filing_rules:\n  - kind: bed\n    directory: beds/\n    examples: ["12\\" pot", See "issue #42" before filing\n    ]\n${TYPES}`, 8],
    ['a # inside quotes that opened on an earlier line of a list', `${HEAD}takes_kinds: [ # ours\n  see "beds,\n  plots # 4" x\n]\n${TYPES}`, 7],
    ['a # inside quotes right after a comma', `${HEAD}takes_kinds: [\n  fact,\n  See "beds, # 4" first\n]\n${TYPES}`, 7],
    ['a # inside quotes right after a comma in { }', `${HEAD}link_types:\n  - name: grown_in\n    inference: {\n      regex: see "beds, #4 and rows",\n      page_type: harvest\n    }\n`, 8],
    ['a # inside quotes right after a bracket', `${HEAD}takes_kinds: [fact, See "row] # 4" x]\n${TYPES}`, 5],
    ['a comma and a # inside quotes in a list over several lines', `${HEAD}takes_kinds: [\n  fact,\n  See "beds, plots # 4" x\n]\n${TYPES}`, 7],
    ['a mistake below a bare value that could be read', `${HEAD}description: Note: old beds\n${TYPES.replace('    primitive: temporal', '     primitive: temporal')}`, 11],
    ['a second document that starts with dashes', `${HEAD}description: a\n---\n---#42 additional data\n`, 6],
    ['a block of text repeated through an anchor, which YAML gives a line break', `${HEAD}link_types:\n  - name: grown_in\n    inference:\n      regex: &p |\n        ^bed$\n  - name: next_to\n    inference:\n      regex: *p\n`, 8],
    ['an explicit null document', `${HEAD}description: a\n--- null\n`, 6],
    ...['0x20000000000001', '9007199254740993', '1.00000000000000000001'].map(n => [`the number ${n}, whose digits would be rounded`, `${HEAD}page_types:\n  - name: bed\n    primitive: entity\n    subtypes:\n      - name: old\n        when:\n          frontmatter_field: external_id\n          frontmatter_value: ${n}\n`, 12] as [string, string, number]),
    ['the same key twice inside {}', `${HEAD}page_types: [{"name": "bed", "primitive": "entity", "aliases": ["plot"], "aliases": ["patch"]}]\n`, 5],
  ])('%s', (_name, yaml, line) => {
    let error: unknown = null;
    try { loadPackFromString(yaml, 'pack.yaml'); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(SchemaPackLoaderError);
    expect((error as SchemaPackLoaderError).code).toBe('PARSE_ERROR');
    expect((error as Error).message).toContain(`line ${line}:`);
  });

  test('a doubled dash is refused instead of being read forever', () => {
    expect(() => loadPackFromString(`${HEAD}page_types:\n  - - name: bed\n      primitive: entity\n`, 'pack.yaml')).toThrow('page_types.0');
  });

  test('one list used twice through an anchor is refused', () => {
    expect(() => loadPackFromString(`${HEAD}page_types:\n  - name: bed\n    primitive: entity\n    aliases: &names [plot]\n  - name: tool\n    primitive: entity\n    aliases: *names\n`, 'pack.yaml')).toThrow('anchor');
  });

  test('a value repeated through an anchor until it is far longer than the file is refused', () => {
    const long = `${HEAD}takes_kinds:\n  - &t ${'x'.repeat(5_000)}\n${'  - *t\n'.repeat(40)}${TYPES}`;
    expect(() => loadPackFromString(long, 'pack.yaml')).toThrow('line 7: a value is repeated through an anchor');
    const nested = Array.from({ length: 30 }, (_, i) => `  - &a${i + 1} [*a${i}, *a${i}]\n`).join('');
    expect(() => loadPackFromString(`${HEAD}takes_kinds:\n  - &a0 [fact, take]\n${nested}${TYPES}`, 'pack.yaml')).toThrow('line 7: a value is repeated through an anchor');
  });

  test('a key given twice in pack.json, however it is escaped, and not a key in another object', () => {
    const json = (more: string) => `{"api_version": "gbrain-schema-pack-v1", "name": "garden", "version": "0.0.1", "extends": null,\n"page_types": [{"name": "bed", "primitive": "entity"}, {"name": "tool", "primitive": "entity"}]${more}}`;
    expect(loadPackFromString(json(',\n"description": "\\"name\\": {"'), 'pack.json').page_types.length).toBe(2);
    expect(() => loadPackFromString(json(',\n"description": 9007199254740993'), 'pack.json')).toThrow('line 3: gbrain cannot keep every digit');
    expect(() => loadPackFromString(json(',\n"page_\\u0074ypes": []'), 'pack.json')).toThrow('line 3: a key is given twice');
  });
});

test('many commented-out types do not slow the read down', () => {
  const types = Array.from({ length: 200 }, (_, i) => `  - name: bed${i} # ours\n    primitive: entity\n`).join('');
  const pack = loadPackFromString(`${HEAD}page_types:\n${'  # - name: old # retired \n'.repeat(60)}${types}takes_kinds: [fact, take] # "ours"\n`, 'pack.yaml');
  expect([pack.page_types.length, pack.takes_kinds]).toEqual([200, ['fact', 'take']]);
});

test('numbers with no lost digit are read', () => {
  for (const [written, value] of [['0x10', 16], ['1e3', 1000], ['1.50', 1.5], ['-0.10', -0.1], ['9007199254740991', 9007199254740991], ['&n 12', 12], ['# was 15\n  12', 12]] as const) expect(parseYamlMini(`a: ${written}\n`)).toEqual({ a: value });
});

describe('a bare value older releases read, and YAML does not, keeps its text', () => {
  test.each(['Note: old beds', '[A-Z]+ Ltd', '@bed', '*unknown*', '{2}x', '%x', '`q`', 'a: b: c', '- x', 'key:'])('%s', (value) => {
    const pack = loadPackFromString(`${HEAD}description: ${value} # ours\nlink_types:\n  - name: grown_in\n    inference:\n      regex: ${value}\n${TYPES.slice(0, TYPES.indexOf('link_types'))}`, 'pack.yaml');
    expect([pack.description, pack.link_types[0]!.inference?.regex, pack.page_types.length]).toEqual([value, value, 2]);
  });

  test('text inside a quoted value is never changed to make another line readable', () => {
    const pack = loadPackFromString(`${HEAD}description: 'Rules\n  see: @home'\nlink_types:\n  - name: grown_in\n    inference:\n      regex: @bed\n`, 'pack.yaml');
    expect([pack.description, pack.link_types[0]!.inference?.regex]).toEqual(['Rules see: @home', '@bed']);
  });
});

describe('what a command writes, any YAML reader reads back', () => {
  test('text that looks like something else', () => {
    const values = ['- list item', '-', '1e3', '0x10', '.5', '+1', 'True', 'Null', '.nan', '? y', '...', '---', 'a\r\nb', 'a\tb', '\u2028', '\u0085', '\ufeffx', 'x ', '=', '<<', 'C#', 'plain words'];
    const text = emitYaml({ values, nested: values.map(value => ({ value })), 'key: x': 'y' });
    for (const read of [parseYamlMini, Bun.YAML.parse]) expect(read(text)).toEqual({ values, nested: values.map(value => ({ value })), 'key: x': 'y' });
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
    writeFileSync(path, UNREADABLE);
    await inHome(async () => {
      const opts = { lockDir: join(home, 'locks') };
      for (const mutate of [() => addTypeToPack('garden', tool, opts), () => applyMutationsAtomic('garden', [{ op: 'add_type', ...tool }], opts)]) {
        const error = await mutate().then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(SchemaPackMutationError);
        expect(error).toMatchObject({ code: 'PACK_CORRUPT', message: expect.stringContaining('line 5:') });
        expect(readFileSync(path, 'utf-8')).toBe(UNREADABLE);
      }
    });
  });

  test('a pack that is not UTF-8 is refused, so no letter is written back as a question mark', async () => {
    const latin1 = Buffer.from(`${HEAD}description: Café garden\n${TYPES}`, 'latin1');
    writeFileSync(path, latin1);
    await inHome(async () => {
      await expect(addTypeToPack('garden', tool, { lockDir: join(home, 'locks') })).rejects.toThrow('UTF-8');
    });
    expect(readFileSync(path).equals(latin1)).toBe(true);
  });

  test('a value repeated through an anchor never makes a file the next command cannot read', async () => {
    const before = `${HEAD}takes_kinds:\n  - &t ${'x'.repeat(2000)}\n${'  - *t\n'.repeat(32)}${TYPES}`;
    writeFileSync(path, before);
    await withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit'), GBRAIN_SCHEMA_PACK_MAX_BYTES: '4096' }, async () => {
      await expect(addTypeToPack('garden', tool, { lockDir: join(home, 'locks') })).rejects.toMatchObject({ code: 'PACK_TOO_LARGE' });
    });
    expect(readFileSync(path, 'utf-8')).toBe(before);
  });

  test('the CLI names the line, and a refused fork leaves no folder behind', async () => {
    writeFileSync(path, UNREADABLE);
    for (const args of [['validate', 'garden'], ['use', 'garden'], ['lint', 'garden'], ['add-type', 'tool', '--primitive', 'entity', '--prefix', 'tools/', '--pack', 'garden'], ['fork', 'garden', 'garden-two']]) {
      const run = await runCli(['schema', ...args], { home });
      expect([args[0], run.exitCode, `${run.stdout}${run.stderr}`]).toEqual([args[0], 1, expect.stringContaining('line 5:')]);
    }
    expect(readFileSync(path, 'utf-8')).toBe(UNREADABLE);
    expect(existsSync(join(home, '.gbrain', 'schema-packs', 'garden-two'))).toBe(false);
    writeFileSync(path, WRAPPED);
    const read = await runCli(['schema', 'validate', 'garden'], { home });
    expect(read.stdout).toContain('Page types: 2');
  }, 120_000);
});
