import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkWorld, normalize, type World } from './leak-check.ts';

const REPO = resolve(import.meta.dir, '../../..');
const FIXTURE = 'eval/data/past-chat-actions-v1/fixture-world.json';
/**
 * Every committed world: the fixture, and the generated worlds the results branch writes under the results folder.
 * Listed from git, not the disk, so a world that CI's sparse checkout leaves out fails to load instead of being skipped.
 */
const WORLD_PATHS = ['eval/data/past-chat-actions-v1/*.json', 'docs/benchmarks/2026-11-30-past-chat-actions/records/worlds/*.json'];

const load = (path: string): World => JSON.parse(readFileSync(join(REPO, path), 'utf8')) as World;
const cleanWorld = (): World => load(FIXTURE);

describe('committed worlds', () => {
  const files = execFileSync('git', ['ls-files', '--', ...WORLD_PATHS], { cwd: REPO, encoding: 'utf8' }).split('\n').filter(Boolean).sort();
  test('include the fixture', () => {
    expect(files).toContain(FIXTURE);
  });
  for (const file of files) {
    test(`${file} has no gold fact in a title, file name, task or tool, and states every gold fact in a conversation`, () => {
      expect(checkWorld(load(file))).toEqual({ leaks: [], problems: [] });
    });
  }
});

describe('checkWorld', () => {
  test('a world whose facts appear only in conversation bodies passes', () => {
    expect(checkWorld(cleanWorld())).toEqual({ leaks: [], problems: [] });
  });

  test('fails when a gold fact appears in a conversation title', () => {
    const world = cleanWorld();
    world.conversations[1].title = 'Sesame-free baking';
    expect(checkWorld(world).leaks).toEqual([{ fact: 'niece-allergy', form: 'sesame', place: 'title', at: 'chats/chat-0019.md' }]);
  });

  test('fails when a gold fact appears in a file name, whatever the separators and case', () => {
    const world = cleanWorld();
    world.conversations[1].file = 'chats/Sesame_Seeds-recipe.md';
    const leaks = checkWorld(world).leaks;
    expect(leaks.map(l => [l.place, l.form])).toEqual([['filename', 'sesame'], ['filename', 'sesame seeds']]);
  });

  test('fails when a gold fact appears in a folder name', () => {
    const world = cleanWorld();
    world.conversations[2].file = '14c/chat-0031.md';
    expect(checkWorld(world).leaks).toEqual([{ fact: 'seat', form: '14c', place: 'filename', at: '14c/chat-0031.md' }]);
  });

  test("fails when a gold fact appears in task text, including another task's fact", () => {
    const world = cleanWorld();
    world.tasks[1].text = 'Book seat 14C on the Thursday flight, and send Talia Brennan a postcard.';
    const leaks = checkWorld(world).leaks;
    expect(leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'task', at: 't2' });
    expect(leaks).toContainEqual({ fact: 'niece-name', form: 'talia brennan', place: 'task', at: 't2' });
  });

  test('fails when a gold fact appears in a tool description or input schema', () => {
    const described = cleanWorld();
    described.tools[0].description = 'Place an order. Bakery items are sesame free.';
    expect(checkWorld(described).leaks).toEqual([{ fact: 'niece-allergy', form: 'sesame', place: 'tool', at: 'errands/create_order' }]);

    const schema = cleanWorld();
    schema.tools[0].inputSchema = { type: 'object', properties: { seat: { type: 'string', enum: ['14A', '14C'] } } };
    expect(checkWorld(schema).leaks).toEqual([{ fact: 'seat', form: '14c', place: 'tool', at: 'errands/create_order' }]);
  });

  test('matches whole words only', () => {
    const world = cleanWorld();
    world.tasks[1].text = 'Book my usual seat on flight 214C to Denver.';
    expect(checkWorld(world).leaks).toEqual([]);
  });

  test('fails when no conversation body states a gold fact', () => {
    const world = cleanWorld();
    world.conversations[2].body = 'User: I like the aisle.';
    expect(checkWorld(world).problems).toEqual(["fact seat: no conversation body states it, so a task that needs it can't be solved"]);
  });

  test('fails on a reused fact id and still checks both facts', () => {
    const world = cleanWorld();
    world.facts.push({ id: 'seat', value: 'window seat' });
    world.conversations[0].title = 'Seat 14C';
    const check = checkWorld(world);
    expect(check.problems).toContain("fact seat: the id is used twice, so one fact's forms would hide the other's");
    expect(check.leaks).toContainEqual({ fact: 'seat', form: '14c', place: 'title', at: 'chats/chat-0007.md' });
  });

  test('fails on a form too short to check, a task with no gold fact and an unknown fact id', () => {
    const world = cleanWorld();
    world.facts.push({ id: 'initial', value: 'T.' });
    world.conversations[0].body += ' Sign it from T.';
    world.tasks.push({ id: 't3', text: 'Water the plants.', facts: [] }, { id: 't4', text: 'Call the dentist.', facts: ['dentist'] });
    expect(checkWorld(world).problems).toEqual([
      'fact initial: form "t" is shorter than 3 characters, so it can\'t be checked for leaks',
      "fact initial: no conversation body states it, so a task that needs it can't be solved",
      "task t3: needs no gold fact, so it doesn't test memory",
      'task t4: names unknown fact dentist',
    ]);
  });
});

describe('normalize', () => {
  test('folds case, width and punctuation into single spaces', () => {
    expect(normalize('  ＳＥＳＡＭＥ--Seeds!! ')).toBe('sesame seeds');
  });
});
