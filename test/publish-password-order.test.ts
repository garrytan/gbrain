/**
 * `gbrain publish`: which word is the page and which is the password, in any order of the flags. A password the caller
 * did not choose is generated and printed.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptContent, runPublish } from '../src/commands/publish.ts';

let dir = '', page = '', out = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'publish-password-'));
  page = join(dir, 'page.md'); out = join(dir, 'shared.html');
  writeFileSync(page, '# Offsite\n\nThe offsite moved to Friday.\n');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Runs publish; the generated password it printed, and a reader for the page it wrote. */
async function publish(args: string[]) {
  const { log, error } = console;
  let printed = '';
  console.log = () => {}; console.error = (line: string) => { printed += line; };
  try { await runPublish(args); } finally { console.log = log; console.error = error; }
  const html = readFileSync(out, 'utf8');
  const field = (name: string) => JSON.parse(html.match(new RegExp(`window\\.__${name} = ("[^"]*")`))![1]!) as string;
  const number = (name: string) => Number(html.match(new RegExp(`window\\.__${name} = (\\d+)`))![1]);
  const opens = (password: string) => (decryptContent({ version: number('ENC_V'), iterations: number('PBKDF2_ITER'), salt: field('SALT'), iv: field('IV'), ciphertext: field('CT') } as never, password) ?? '').includes('Friday');
  return { generated: /^Password: (\S+)$/.exec(printed)?.[1], opens };
}

test.each([
  ['before the page', () => ['--password', page, '--out', out]],
  ['before the page, last', () => ['--out', out, '--title', 'Shared', '--password', page]],
  ['after the page', () => [page, '--out', out, '--password']],
  ['before another flag', () => ['--password', '--out', out, page]],
])('--password %s without a value generates and prints one', async (_, args) => {
  const { generated, opens } = await publish(args());
  expect({ generated: opens(generated ?? ''), page: opens(page) }).toEqual({ generated: true, page: false });
}, 60_000);

test.each([
  ['before the page', () => ['--password', 'example-secret', page, '--out', out]],
  ['after the page', () => [page, '--password', 'example-secret', '--out', out]],
  ['joined with =', () => [page, '--password=example-secret', `--out=${out}`]],
  ['between a title and the page', () => ['--title', 'Shared', '--password', 'example-secret', page, '--out', out]],
])('--password with a value %s uses it and prints none', async (_, args) => {
  const { generated, opens } = await publish(args());
  expect({ generated, opens: opens('example-secret') }).toEqual({ generated: undefined, opens: true });
}, 60_000);

test('a title before the page is not taken for the page', async () => {
  const { log } = console;
  console.log = () => {};
  try { await runPublish(['--title', 'Shared', page, '--out', out]); } finally { console.log = log; }
  expect(readFileSync(out, 'utf8')).toContain('<title>Shared');
});
