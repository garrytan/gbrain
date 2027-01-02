/**
 * `chats.redacted/`, beside a brain of the opt-in rust-next engine: what gbrain redacted in each archived chat, one file per chat. The other engines keep
 * the same text in a config row, and transcripts/known-secrets.ts says what is in it: hashes and places, no text and no secret. A brain that moves takes them along.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { toEngineConfig, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { constructEngine } from '../engine-construct.ts';
import { opError } from '../ops/contract.ts';
import { ARCHIVE_RECORDS, type KnownSecretsStore } from '../transcripts/known-secrets.ts';

const folderOf = (dir: string) => join(dir, 'chats.redacted');
const fileOf = (folder: string, key: string) => join(folder, `${key.slice(ARCHIVE_RECORDS.length)}.json`);

function readRecord(file: string): string {
  const text = readFileSync(file, 'utf8');
  try { JSON.parse(text); } catch { throw opError('config_error', `${file} can't be read, and it says what is hidden in a chat.`, 'Take it from a backup of the brain. If there is none, delete it: what the chat\'s pages hide decides then.'); }
  return text;
}
const writeRecord = (folder: string, key: string, value: string) => {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(fileOf(folder, key), value, { mode: 0o600 });
};

export const chatRecords = (dir: string): KnownSecretsStore => ({
  async getConfig(key) { const file = fileOf(folderOf(dir), key); return existsSync(file) ? readRecord(file) : null; },
  async setConfig(key, value) { writeRecord(folderOf(dir), key, value); },
});

/** Those of the other engine's brain, all of them or none. `since`: chats were saved here meanwhile without them, so none is known to be complete. */
export async function takeChatRecords(engine: Pick<BrainEngine, 'listConfigKeys' | 'getConfig'>, dir: string, since = false): Promise<void> {
  const next = `${folderOf(dir)}.new`;
  rmSync(next, { recursive: true, force: true });
  mkdirSync(next, { recursive: true, mode: 0o700 });
  for (const key of await engine.listConfigKeys(ARCHIVE_RECORDS)) {
    const value = await engine.getConfig(key);
    if (value) writeRecord(next, key, since ? JSON.stringify({ ...JSON.parse(value), complete: undefined }) : value);
  }
  rmSync(folderOf(dir), { recursive: true, force: true });
  renameSync(next, folderOf(dir));
}

/** What was hidden here since goes into the brain that is used again. */
export async function returnChatRecords(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>, dir: string): Promise<void> {
  const folder = folderOf(dir);
  for (const name of existsSync(folder) ? readdirSync(folder) : []) {
    if (!name.endsWith('.json')) continue;
    const key = `${ARCHIVE_RECORDS}${name.slice(0, -'.json'.length)}`, value = readRecord(join(folder, name));
    if (value !== await engine.getConfig(key)) await engine.setConfig(key, value);
  }
}

/** A brain that moved before `gbrain engine move` took them along gets them from the brain it was, once. */
export async function chatRecordsOfMovedBrain(config: GBrainConfig, dir: string): Promise<void> {
  const from = (config as { moved_from?: Pick<GBrainConfig, 'engine' | 'database_url' | 'database_path'> }).moved_from;
  if (!from || existsSync(folderOf(dir))) return;
  const old = toEngineConfig({ ...config, database_url: undefined, database_path: undefined, ...from } as GBrainConfig);
  let engine: BrainEngine | undefined;
  try {
    // An empty brain would be made there.
    if (from.engine === 'pglite' && !(from.database_path && existsSync(from.database_path))) throw new Error(`there is no ${from.database_path}`);
    engine = await constructEngine(old);
    await engine.connect(old);
    await takeChatRecords(engine, dir, true);
  } catch (e) {
    throw opError('config_error', `The brain that this one was moved from knows what is hidden in your chats, and it can't be opened: ${(e as Error).message.split('\n')[0]}. No chat was saved.`, 'Make it reachable for one run. If it is gone for good, take moved_from out of config.json, and chats are saved without it.');
  } finally { await engine?.disconnect().catch(() => undefined); }
}
