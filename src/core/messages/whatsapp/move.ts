/**
 * Takes over from another program that read WhatsApp with Baileys: its login (a folder of `useMultiFileAuthState`) and
 * the messages it wrote down, one JSON object per line. That program has to be stopped first, and its copy of the login
 * must not be used again once ours has connected: WhatsApp would end the link.
 */
import { readdirSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { JsonLines } from '../json-lines.ts';
import { holdLock, messagesDir, openQueue, type MessageQueue } from '../queue.ts';
import { makeDirectory } from './directory.ts';
import { accountOf, linkedTo, WhatsAppLogin, type BaileysLogin, type Creds } from './login.ts';
import { samePeople, toMessages, type BaileysRead } from './read.ts';

export interface BaileysFolder extends BaileysLogin {
  useMultiFileAuthState(folder: string): Promise<{ state: { creds: Creds; keys: { list(type: string): AsyncIterable<[string, unknown]> } } }>;
}
const TYPES = ['pre-key', 'session', 'sender-key', 'sender-key-memory', 'app-state-sync-key', 'app-state-sync-version', 'lid-mapping', 'device-list', 'tctoken', 'identity-key', 'message-secret'];

/**
 * Copies a login, compares every record, and only then turns collecting on. The folder is only read.
 */
export async function moveLogin(folder: string, root: string | undefined, key: Uint8Array, baileys: BaileysFolder): Promise<{ records: number }> {
  const files = readdirSync(folder).filter(name => name.endsWith('.json'));
  if (!files.includes('creds.json')) throw new Error('The folder holds no WhatsApp login.');
  const lock = holdLock(messagesDir('whatsapp', root), 'collector');
  if (!lock) throw new Error('GBrain is reading WhatsApp already. Turn it off first.');
  const queue = openQueue('whatsapp', root);
  try {
    if (WhatsAppLogin.exists(queue)) throw new Error('GBrain has a WhatsApp login already, so nothing was moved.');
    const { state } = await baileys.useMultiFileAuthState(folder);
    if (!state.creds.me?.id) throw new Error('The login in this folder was never linked.');
    const before = queue.get('account');
    if (before && before !== accountOf(state.creds.me.id)) throw new Error('This login belongs to another WhatsApp account than the messages here, so nothing was moved.');
    const records: Array<{ type: string; id: string; value: unknown }> = [];
    for (const type of TYPES) for await (const [id, value] of state.keys.list(type)) records.push({ type, id, value });
    const read = new Set(records.map(({ type, id }) => `${type}-${id}.json`.replace(/\//g, '__').replace(/:/g, '-')));
    const left = files.filter(name => name !== 'creds.json' && !read.has(name));
    if (left.length) throw new Error(`${left.length} of the ${files.length} files in the folder could not be read, so nothing was moved.`);
    const login = new WhatsAppLogin(queue, key, baileys, error => { throw error; });
    const text = (value: unknown) => JSON.stringify(value, baileys.BufferJSON.replacer);
    const wanted = new Map([...records, { type: 'creds', id: '', value: state.creds }].map(r => [`${r.type}/${r.id}`, text(r.value)]));
    // In one step: a login that is here but not turned on counts as an unfinished link, which the server ends at WhatsApp.
    queue.tx(() => {
      login.replace(state.creds, records);
      const moved = new Map([...login.records()].map(r => [`${r.type}/${r.id}`, text(r.value)]));
      if (!isDeepStrictEqual(moved, wanted)) throw new Error('The copy of the login is not the same as the original, so nothing was moved.');
      linkedTo(queue, state.creds.me!.id);
    });
    return { records: records.length };
  } finally { queue.close(); lock.close(); }
}

type Line = { kind: 'name'; jid: string; name: string } | { kind: 'lid'; lid: string; pn: string } | { kind: 'group'; jid: string; name: string; members?: Array<{ pn: string | null; lid: string | null }> }
  | { kind?: undefined; id: string; jid: string; alt?: string | null; fromMe: boolean; who?: string | null; whoAlt?: string | null; push?: string | null; ts: number; text: string };

const plain = (id: string | null | undefined): string => (id ?? '').replace(/[:_]\d+(?=@)/, '');
const wire = { jidNormalizedUser: plain, toNumber: Number, normalizeMessageContent: (m: unknown) => m } as unknown as BaileysRead;

/** The lines of the files, one after the other; `damaged` gets the place of each that nobody can read. */
async function* linesOf(paths: readonly string[], damaged: Set<string>): AsyncGenerator<Line> {
  for (const path of paths) {
    const lines = new JsonLines();
    let n = 0;
    for await (const chunk of Bun.file(path).stream()) {
      for (const line of lines.push(chunk)) {
        n++;
        let row: Line;
        try { row = JSON.parse(line) as Line; } catch { damaged.add(`${path}:${n}`); continue; }
        yield row;
      }
    }
    if (lines.pendingBytes) damaged.add(`${path}:${n + 1}`);
  }
}

export interface ComparedDay { day: string; theirs: number; ours: number; onlyTheirs: number; onlyOurs: number }

/**
 * Compares what another program wrote down with what is in the queue, by WhatsApp's own ID of each message and only
 * counting: per UTC day from `since` on, how many messages each has and how many only one of them has. Changes nothing.
 * An edit, a deletion or a reaction is a message of its own here; `onlyOurs` counts those too.
 */
export async function compareRaw(paths: readonly string[], queue: MessageQueue, since: string): Promise<{ days: ComparedDay[]; damaged: string[] }> {
  const damaged = new Set<string>();
  const theirs = new Map<string, string>();
  for await (const line of linesOf(paths, damaged)) if (!line.kind) theirs.set(line.id, new Date(line.ts * 1000).toISOString());
  const ours = new Map<string, string>();
  for (const { key, sent_at } of queue.db.query<{ key: string; sent_at: string }, []>('SELECT key,sent_at FROM messages').iterate()) ours.set((JSON.parse(key) as string[])[2]!, sent_at);
  const days = new Map<string, ComparedDay>();
  const count = (all: ReadonlyMap<string, string>, others: ReadonlyMap<string, string>, has: 'theirs' | 'ours', only: 'onlyTheirs' | 'onlyOurs') => {
    for (const [id, at] of all) {
      if (at < since) continue;
      const day = days.get(at.slice(0, 10)) ?? { day: at.slice(0, 10), theirs: 0, ours: 0, onlyTheirs: 0, onlyOurs: 0 };
      days.set(day.day, day);
      day[has]++;
      if (!others.has(id)) day[only]++;
    }
  };
  count(theirs, ours, 'theirs', 'onlyTheirs');
  count(ours, theirs, 'ours', 'onlyOurs');
  return { days: [...days.values()].sort((a, b) => (a.day < b.day ? -1 : 1)), damaged: [...damaged] };
}

/** Puts the messages of the files into the queue; running it again adds nothing twice. `damaged` names the lines nobody can read. */
export async function importRaw(paths: readonly string[], queue: MessageQueue): Promise<{ lines: number; added: number; damaged: string[] }> {
  const damaged = new Set<string>();
  const directory = makeDirectory(queue);
  // Who is who first, so that no chat is split between two IDs.
  for await (const line of linesOf(paths, damaged)) {
    if (line.kind === 'name' && line.name) directory.rename(plain(line.jid), line.name, true);
    if (line.kind === 'lid') directory.same(plain(line.lid), plain(line.pn));
    if (!line.kind) for (const pair of [[line.jid, line.alt], [line.who, line.whoAlt]]) samePeople(plain(pair[0]), plain(pair[1]), directory);
    if (line.kind !== 'group') continue;
    if (line.name) directory.rename(line.jid, line.name, true);
    for (const { lid, pn } of line.members ?? []) if (lid && pn) directory.same(plain(lid), plain(pn));
  }
  let lines = 0;
  let added = 0;
  for await (const line of linesOf(paths, damaged)) {
    if (line.kind) continue;
    lines++;
    const messages = await toMessages({ key: { id: line.id, remoteJid: line.jid, remoteJidAlt: line.alt, fromMe: line.fromMe, participant: line.who, participantAlt: line.whoAlt },
      message: { conversation: line.text }, messageTimestamp: line.ts, pushName: line.push }, directory, wire, Date.now());
    added += queue.receive(messages);
  }
  return { lines, added, damaged: [...damaged] };
}
