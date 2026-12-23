/** The collector process as the tests start it: with the made-up server's address, short waits, and a moment to die at. */
import { appendFileSync } from 'node:fs';
import { runCollector } from '../../src/core/messages/child.ts';
import { MessageQueue } from '../../src/core/messages/queue.ts';
import { WhatsAppLogin } from '../../src/core/messages/whatsapp/login.ts';

const { connection, waits, dieAt, dieFlag, newestVersion } = JSON.parse(process.env.MADE_UP!) as { connection: Record<string, any>; waits: Record<string, number>; dieAt?: string; dieFlag?: string; newestVersion?: number[] };

if (dieAt && dieFlag && !(await Bun.file(dieFlag).exists())) {
  const die = (): never => { appendFileSync(dieFlag, dieAt); process.kill(process.pid, 'SIGKILL'); for (;;); };
  // Whatever is no longer in use is thrown away while the collector works.
  if (dieAt === 'never') setInterval(() => Bun.gc(true), 50);
  const { arrive, receive } = MessageQueue.prototype;
  const { decrypting } = WhatsAppLogin.prototype;
  const marked = (plain: Uint8Array | null) => Buffer.from(plain ?? []).includes('DIE HERE');
  if (dieAt === 'decrypted') MessageQueue.prototype.arrive = function (raw, plain, now) { if (marked(plain)) die(); arrive.call(this, raw, plain, now); };
  if (dieAt === 'written') MessageQueue.prototype.arrive = function (raw, plain, now) { arrive.call(this, raw, plain, now); if (marked(plain)) die(); };
  if (dieAt === 'full disk') MessageQueue.prototype.arrive = function (raw, plain, now) { if (marked(plain)) { appendFileSync(dieFlag, dieAt); throw new Error('database or disk is full'); } arrive.call(this, raw, plain, now); };
  if (dieAt === 'before receive') MessageQueue.prototype.receive = function (messages, now) { if (messages.some(m => m.text?.includes('DIE HERE'))) die(); return receive.call(this, messages, now); };
  if (dieAt === 'committed') WhatsAppLogin.prototype.decrypting = async function (decrypt, keep) { const plain = await decrypting.call(this, decrypt, keep); if (marked(plain)) die(); return plain; };
  if (dieAt === 'read') MessageQueue.prototype.receive = function (messages, now) { const added = receive.call(this, messages, now); if (messages.some(m => m.text?.includes('DIE HERE'))) die(); return added; };
}

connection.noiseCertificateRoot.publicKey = Buffer.from(connection.noiseCertificateRoot.publicKey, 'base64');
process.exit(await runCollector({ connection, waits, newestVersion: async () => ({ version: newestVersion ?? [], isLatest: !!newestVersion }) }));
