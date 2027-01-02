#!/usr/bin/env bun
/**
 * Moves WhatsApp from another program that reads it with Baileys to gbrain, without linking the phone again.
 *
 *   bun scripts/move-whatsapp.ts [--raw <folder of .jsonl files>] [--login <folder of useMultiFileAuthState>]
 *   bun scripts/move-whatsapp.ts --compare <folder of .jsonl files> [--since <time>]
 *
 * `--compare` is for two linked devices side by side: it counts, day by day, which messages only one of the two has. It
 * shows no text and changes nothing.
 *
 * Stop the other program for good before `--login`: two programs on one login lose messages, and going back to the old
 * copy once gbrain has connected ends the link. gbrain only reads WhatsApp: a program that sends through this login has to
 * get one of its own. Everything is only read. Running `--raw` again adds nothing twice.
 * A running gbrain server starts to collect within a few minutes.
 */
import { readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { gbrainPath } from '../src/core/config.ts';
import { clientEnv, loginKey } from '../src/core/messages/collectors.ts';
import { ensurePackages } from '../src/core/messages/packages.ts';
import { connectionsHere, openQueue } from '../src/core/messages/queue.ts';
import { compareRaw, importRaw, moveLogin, type BaileysFolder } from '../src/core/messages/whatsapp/move.ts';
import { WHATSAPP_PACKAGES } from '../src/core/messages/whatsapp/package-list.ts';

const { values } = parseArgs({ options: { raw: { type: 'string' }, login: { type: 'string' }, compare: { type: 'string' }, since: { type: 'string' } } });
if (!values.raw && !values.login && !values.compare) throw new Error('Name what to move: --raw <folder>, --login <folder>, or both; or what to compare: --compare <folder>.');
if (values.compare && (values.raw || values.login)) throw new Error('--compare changes nothing, so it stands alone.');
process.umask(0o077);
const jsonl = (path: string): string[] => {
  const folder = resolve(path);
  const files = readdirSync(folder).filter(name => name.endsWith('.jsonl')).sort().map(name => join(folder, name));
  if (!files.length) throw new Error('The folder holds no .jsonl file.');
  return files;
};
if (values.compare) {
  const files = jsonl(values.compare);
  if (!connectionsHere('whatsapp').includes('whatsapp')) throw new Error('gbrain has received no WhatsApp message on this machine yet.');
  const queue = openQueue('whatsapp');
  try {
    const first = Number(queue.get('first_ok_at'));
    if (!values.since && !first) throw new Error('gbrain has not collected WhatsApp here yet, so there is nothing to compare. Or name the time to begin with: --since <time>.');
    const since = new Date(values.since ?? first).toISOString();
    const { days, damaged } = await compareRaw(files, queue, since);
    console.log(`From ${since} on, by UTC day. "Only there" are messages gbrain does not have.`);
    console.table(days.map(d => ({ day: d.day, there: d.theirs, gbrain: d.ours, 'only there': d.onlyTheirs, 'only gbrain': d.onlyOurs })));
    if (damaged.length) console.log(`${damaged.length} lines are damaged or unfinished and were left out.`);
  } finally { queue.close(); }
}
if (values.raw) {
  const files = jsonl(values.raw);
  const queue = openQueue('whatsapp');
  try {
    const { lines, added, damaged } = await importRaw(files, queue);
    console.log(`Read ${lines} messages from ${files.length} files, ${added} of them new. ${queue.heldCount()} wait in groups you have not written in.`);
    if (damaged.length) console.log(`${damaged.length} lines are damaged or unfinished and were left out:\n${damaged.join('\n')}`);
  } finally { queue.close(); }
}
if (values.login) {
  const root = gbrainPath('messages');
  const packages = await ensurePackages(WHATSAPP_PACKAGES, join(root, 'packages'));
  const key = await loginKey(new FileVaultBackend(), 'whatsapp', true);
  // From here on outside code runs in this process, so it gets what the collector gets.
  const env = clientEnv();
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  const baileys = await import(pathToFileURL(join(packages, WHATSAPP_PACKAGES.entry)).href) as BaileysFolder;
  const { records } = await moveLogin(resolve(values.login), root, Buffer.from(key, 'base64'), baileys);
  console.log(`Moved the login: ${records} records, each compared with the original. gbrain collects WhatsApp from now on.`);
}
