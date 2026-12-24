/**
 * Takes over from another program that read WhatsApp with Baileys: its login (a folder of `useMultiFileAuthState`), its
 * record of what it sent, and the messages it wrote down, one JSON object per line. That program has to be stopped first, and its copy of the login
 * must not be used again once ours has connected: WhatsApp would end the link.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { JsonLines } from '../json-lines.ts';
import { NEW_GROUP, Outbox, type Earlier } from '../outbox.ts';
import { holdLock, messagesDir, openQueue, type MessageQueue } from '../queue.ts';
import { makeDirectory } from './directory.ts';
import { accountOf, linkedTo, WhatsAppLogin, type BaileysLogin, type Creds } from './login.ts';
import { samePeople, toMessages, type BaileysRead } from './read.ts';

export interface BaileysFolder extends BaileysLogin {
  useMultiFileAuthState(folder: string): Promise<{ state: { creds: Creds; keys: { list(type: string): AsyncIterable<[string, unknown]> } } }>;
}
const TYPES = ['pre-key', 'session', 'sender-key', 'sender-key-memory', 'app-state-sync-key', 'app-state-sync-version', 'lid-mapping', 'device-list', 'tctoken', 'identity-key', 'message-secret'];

type Sent = { jid?: unknown; text?: unknown; name?: unknown; members?: unknown; at: string; state: string; id?: string };
const NOT_CONFIRMED = 'The program before gbrain sent this without a confirmation from WhatsApp. Look at the chat before you send it again.';
const ENDS: Record<string, Pick<Earlier, 'state' | 'message'>> = {
  sending: { state: 'unknown', message: NOT_CONFIRMED }, submitted: { state: 'unknown', message: NOT_CONFIRMED },
  error: { state: 'failed', message: 'WhatsApp refused the message, before gbrain took over.' },
  sent: { state: 'sent', message: null },
  delivered: { state: 'sent', message: 'Sent and delivered, before gbrain took over.' },
  read: { state: 'sent', message: 'Sent and read, before gbrain took over.' },
};

const GROUP_ENDS: typeof ENDS = {
  creating: { state: 'unknown', message: 'The program before gbrain began to create this group. Look in WhatsApp before you try again.' },
  created: { state: 'sent', message: null },
};

/** What the other program sent and which groups it created, by the ID it used for each. */
export function readSent(path: string): Earlier[] {
  const text = (value: unknown): value is string => typeof value === 'string';
  return Object.entries(JSON.parse(readFileSync(path, 'utf8')) as Record<string, Sent>).map(([id, row]) => {
    const base = { id, wireId: row.id ?? null, at: Date.parse(row.at) };
    if (!Number.isNaN(base.at)) {
      if (text(row.text) && text(row.jid) && Object.hasOwn(ENDS, row.state)) return { ...base, chat: row.jid, text: row.text, members: null, ...ENDS[row.state]! };
      if (row.text === undefined && Object.hasOwn(GROUP_ENDS, row.state) && text(row.name) && Array.isArray(row.members) && row.members.every(text) && (text(row.jid) || row.state === 'creating')) {
        return { ...base, chat: text(row.jid) ? row.jid : NEW_GROUP, text: row.name, members: row.members, ...GROUP_ENDS[row.state]! };
      }
    }
    throw new Error(`The record of sent messages has an entry gbrain can't read ("${id}"), so nothing was moved.`);
  });
}

/**
 * Copies a login with the record of what was sent through it, compares every record, and only then turns collecting on.
 * The folder is only read.
 */
export async function moveLogin(folder: string, root: string | undefined, key: Uint8Array, baileys: BaileysFolder, sent: readonly Earlier[] = []): Promise<{ records: number }> {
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
      new Outbox(queue).takeOver(sent);
    });
    return { records: records.length };
  } finally { queue.close(); lock.close(); }
}

type Line = { kind: 'name'; jid: string; name: string } | { kind: 'lid'; lid: string; pn: string } | { kind: 'group'; jid: string; name: string; members?: Array<{ pn: string | null; lid: string | null }> }
  | { kind?: undefined; id: string; jid: string; alt?: string | null; fromMe: boolean; who?: string | null; whoAlt?: string | null; push?: string | null; ts: number; text: string };

const plain = (id: string | null | undefined): string => (id ?? '').replace(/[:_]\d+(?=@)/, '');
const wire = { jidNormalizedUser: plain, toNumber: Number, normalizeMessageContent: (m: unknown) => m } as unknown as BaileysRead;

/** Puts the messages of the files into the queue; running it again adds nothing twice. `damaged` names the lines nobody can read. */
export async function importRaw(paths: readonly string[], queue: MessageQueue): Promise<{ lines: number; added: number; damaged: string[] }> {
  const damaged = new Set<string>();
  const directory = makeDirectory(queue);
  const read = async function* (): AsyncGenerator<Line> {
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
  };
  // Who is who first, so that no chat is split between two IDs.
  for await (const line of read()) {
    if (line.kind === 'name' && line.name) directory.rename(plain(line.jid), line.name, true);
    if (line.kind === 'lid') directory.same(plain(line.lid), plain(line.pn));
    if (!line.kind) for (const pair of [[line.jid, line.alt], [line.who, line.whoAlt]]) samePeople(plain(pair[0]), plain(pair[1]), directory);
    if (line.kind !== 'group') continue;
    if (line.name) directory.rename(line.jid, line.name, true);
    for (const { lid, pn } of line.members ?? []) if (lid && pn) directory.same(plain(lid), plain(pn));
  }
  let lines = 0;
  let added = 0;
  for await (const line of read()) {
    if (line.kind) continue;
    lines++;
    const messages = await toMessages({ key: { id: line.id, remoteJid: line.jid, remoteJidAlt: line.alt, fromMe: line.fromMe, participant: line.who, participantAlt: line.whoAlt },
      message: { conversation: line.text }, messageTimestamp: line.ts, pushName: line.push }, directory, wire, Date.now());
    added += queue.receive(messages);
  }
  return { lines, added, damaged: [...damaged] };
}
