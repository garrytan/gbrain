#!/usr/bin/env bun
/**
 * Moves WhatsApp from another program that reads it with Baileys to gbrain, without linking the phone again.
 *
 *   bun scripts/move-whatsapp.ts [--raw <folder of .jsonl files>] [--login <folder of useMultiFileAuthState> [--sent <its sent.json>]]
 *
 * Stop the other program for good before `--login`: two programs on one login lose messages, and going back to the old
 * copy once gbrain has connected ends the link. `--sent` is that program's record of what it sent, by ID, so
 * that none of them sends a second time here. Everything is only read. Running `--raw` again adds nothing twice.
 * A running gbrain server starts to collect within a few minutes.
 */
import { existsSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { openVault } from '../src/core/creds/vault.ts';
import { gbrainPath } from '../src/core/config.ts';
import { clientEnv, loginKey } from '../src/core/messages/collectors.ts';
import { ensurePackages } from '../src/core/messages/packages.ts';
import { openQueue } from '../src/core/messages/queue.ts';
import { importRaw, moveLogin, readSent, type BaileysFolder } from '../src/core/messages/whatsapp/move.ts';
import { WHATSAPP_PACKAGES } from '../src/core/messages/whatsapp/package-list.ts';

const { values } = parseArgs({ options: { raw: { type: 'string' }, login: { type: 'string' }, sent: { type: 'string' } } });
if (!values.raw && !values.login) throw new Error('Name what to move: --raw <folder>, --login <folder>, or both.');
if (values.sent && !values.login) throw new Error('The record of sent messages moves together with the login: --login <folder> --sent <file>.');
process.umask(0o077);
if (values.raw) {
  const folder = resolve(values.raw);
  const files = readdirSync(folder).filter(name => name.endsWith('.jsonl')).sort().map(name => join(folder, name));
  if (!files.length) throw new Error('The folder holds no .jsonl file.');
  const queue = openQueue('whatsapp');
  try {
    const { lines, added, damaged } = await importRaw(files, queue);
    console.log(`Read ${lines} messages from ${files.length} files, ${added} of them new. ${queue.heldCount()} wait in groups you have not written in.`);
    if (damaged.length) console.log(`${damaged.length} lines are damaged or unfinished and were left out:\n${damaged.join('\n')}`);
  } finally { queue.close(); }
}
if (values.login) {
  const beside = join(dirname(resolve(values.login)), 'sent.json');
  if (!values.sent && existsSync(beside)) throw new Error(`Next to the login is a record of sent messages. Move it too, so that nothing is sent twice: --sent ${beside}`);
  const sent = values.sent ? readSent(resolve(values.sent)) : [];
  const root = gbrainPath('messages');
  const packages = await ensurePackages(WHATSAPP_PACKAGES, join(root, 'packages'));
  const key = await loginKey(openVault(), 'whatsapp', true);
  // From here on outside code runs in this process, so it gets what the collector gets.
  const env = clientEnv();
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  const baileys = await import(pathToFileURL(join(packages, WHATSAPP_PACKAGES.entry)).href) as BaileysFolder;
  const { records } = await moveLogin(resolve(values.login), root, Buffer.from(key, 'base64'), baileys, sent);
  console.log(`Moved the login: ${records} records, each compared with the original, and ${sent.length} sent messages. gbrain collects WhatsApp from now on.`);
}
