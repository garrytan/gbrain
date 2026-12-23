/** `gbrain messages`: sends one text through a chat app this machine's gbrain server is linked to. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { messagesDir, openQueue } from '../core/messages/queue.ts';
import { Outbox, TAKE_WITHIN_MS, type Outgoing } from '../core/messages/outbox.ts';
import { isOn } from '../core/messages/status.ts';

const HELP = `Usage: gbrain messages send whatsapp --to <phone number or chat ID> --text-file <file> --id <your ID> [--json]
       gbrain messages show whatsapp --id <your ID> [--json]

Sends the text of the file, exactly as it is, through the WhatsApp account linked to the gbrain server on this machine.
gbrain sends nothing by itself: only what this command names. "show" says what became of a message: whether it was sent,
delivered and read.

  --to         a phone number with its country code (+15550001111), or a chat ID (…@g.us for a group)
  --text-file  the message; "-" reads it from standard input
  --id         your own ID for this message. The same ID never sends twice: it returns what became of the first one
  --json       print the result as JSON

Exit code 0: sent. 1: not sent. 3: it may have been sent; look at the chat before you send it again.
`;
/** Longer than the collector waits for WhatsApp's answer. */
const RESULT_WITHIN_MS = 120_000;

/** WhatsApp's ID of a phone number, or the chat ID as it is; null when it is neither. */
export function chatOf(to: string): string | null {
  if (/^[\d-]+@g\.us$|^\d+@(s\.whatsapp\.net|lid)$/.test(to)) return to;
  const digits = to.replace(/[\s().-]/g, '').replace(/^(\+|00)/, '');
  return /^[1-9]\d{7,14}$/.test(digits) ? `${digits}@s.whatsapp.net` : null;
}

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());
const result = (row: Pick<Outgoing, 'id' | 'chat' | 'state' | 'message' | 'deliveredAt' | 'readAt'> & { at: number | null }) =>
  ({ id: row.id, chat: row.chat, state: row.state, message: row.message, at: iso(row.at), delivered_at: iso(row.deliveredAt), read_at: iso(row.readAt) });
const inWords = (state: Outgoing['state'], message: string | null, row: Outgoing | null) => (state !== 'sent' ? message ?? 'Not sent yet.' : row?.readAt ? 'Sent and read.' : row?.deliveredAt ? 'Sent and delivered.' : message ?? 'Sent.');
const exitCode = (state: Outgoing['state']) => (state === 'sent' ? 0 : state === 'failed' ? 1 : 3);

function show(id: string | undefined, json: boolean, print: (line: string) => void, wrong: (why: string) => number, root?: string): number {
  if (!id?.trim()) return wrong('--id is needed.');
  if (!existsSync(join(messagesDir('whatsapp', root), 'queue.sqlite'))) { console.error('WhatsApp is not connected.'); return 1; }
  const queue = openQueue('whatsapp', root);
  try {
    const row = new Outbox(queue).get(id);
    if (!row) { console.error(`No message has the ID "${id}", so nothing was sent under it.`); return 1; }
    print(json ? JSON.stringify(result(row)) : inWords(row.state, row.message, row));
    return exitCode(row.state);
  } finally { queue.close(); }
}

export async function runMessages(args: string[], io: { root?: string; print?: (line: string) => void; stdin?: () => Promise<string>; times?: { take: number; result: number; look: number } } = {}): Promise<number> {
  const print = io.print ?? (line => console.log(line));
  const times = io.times ?? { take: TAKE_WITHIN_MS, result: RESULT_WITHIN_MS, look: 250 };
  if (!args.length || args[0] === 'help' || args.includes('--help') || args.includes('-h')) { print(HELP); return args.length ? 0 : 2; }
  const wrong = (why: string) => { console.error(`${why}\n\n${HELP}`); return 2; };
  let parsed;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { to: { type: 'string' }, 'text-file': { type: 'string' }, id: { type: 'string' }, json: { type: 'boolean' } } });
  } catch (error) { return wrong(error instanceof Error ? error.message : String(error)); }
  const { values, positionals } = parsed;
  const what = positionals.join(' ');
  if (what !== 'send whatsapp' && what !== 'show whatsapp') return wrong('Only "send whatsapp" and "show whatsapp" are possible.');
  if (what === 'show whatsapp') return show(values.id, !!values.json, print, wrong, io.root);
  const chat = chatOf(values.to?.trim() ?? '');
  if (!chat) return wrong('--to needs a phone number with its country code, or a chat ID.');
  if (!values.id?.trim() || !values['text-file']) return wrong('--id and --text-file are needed.');
  const text = values['text-file'] === '-' ? await (io.stdin ?? (() => Bun.stdin.text()))() : readFileSync(values['text-file'], 'utf8');
  if (!text.trim()) return wrong('The message is empty.');

  const tell = (state: Outgoing['state'], message: string | null, row: Outgoing | null = null) => {
    print(values.json ? JSON.stringify(result({ ...(row ?? { at: null, deliveredAt: null, readAt: null }), id: values.id!, chat, state, message })) : inWords(state, message, row));
    return exitCode(state);
  };
  if (!existsSync(join(messagesDir('whatsapp', io.root), 'queue.sqlite'))) return tell('failed', 'WhatsApp is not connected.');
  const queue = openQueue('whatsapp', io.root);
  try {
    const outbox = new Outbox(queue);
    const before = outbox.get(values.id);
    if (!before && !isOn(queue)) return tell('failed', 'WhatsApp is not connected.');
    let row: Outgoing;
    try { row = outbox.add(values.id, chat, text); } catch (error) { return tell('failed', error instanceof Error ? error.message : String(error)); }
    const started = Date.now();
    while (row.state === 'waiting' || row.state === 'sending') {
      const waited = Date.now() - started;
      if (row.state === 'waiting' && waited >= times.take) outbox.withdraw(row.id, 'The gbrain server has no connection to WhatsApp right now, so nothing was sent.');
      else if (waited >= times.result) return tell('unknown', 'WhatsApp has not answered. Look at the chat before you send it again.');
      else await Bun.sleep(times.look);
      row = outbox.get(row.id)!;
    }
    return tell(row.state, row.message, row);
  } finally { queue.close(); }
}
