/** Stands in for the WhatsApp collector process where the client library isn't: it says what child.ts says, on made-up data. */
import { splitJsonLines } from '../../src/core/messages/json-lines.ts';
import { ownQueue } from '../../src/core/messages/child.ts';
import { finishRun, startRun, turnOn } from '../../src/core/messages/status.ts';

const say = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const lines = splitJsonLines(Bun.stdin.stream());
const start = JSON.parse((await lines.next()).value as string);
if (process.env.FAKE_DIES) { say({ type: 'failed', message: 'the made-up program broke' }); process.exit(1); }
process.on('uncaughtException', error => { say({ type: 'failed', message: error.message }); process.exit(1); });
const queue = ownQueue(start);
if (start.key === null) {
  await Bun.sleep(Number(process.env.FAKE_READS_MS ?? 0));
  await queue.readArrivals(({ raw }) => [JSON.parse(raw)], { retry: true });
  process.exit(0);
}
queue.db.exec('CREATE TABLE IF NOT EXISTS login (type TEXT, id TEXT, value BLOB); CREATE TABLE IF NOT EXISTS undo (step INTEGER)');
const ok = () => finishRun(queue, startRun(queue), { ok: true, received: 0 }, 120_000);
if (start.pair) {
  say({ type: 'code', code: start.pair.method === 'qr' ? '2@made-up,AbCdEfGhIjKlMnOpQrStUvWxYz0123456789+/=,AbCd,EfGh,1' : 'GHMETEST', expires_at: start.pair.method === 'qr' ? new Date(Date.now() + 60_000).toISOString() : null });
  if (start.pair.method === 'phone_code') {
    say({ type: 'finishing' });
    queue.db.query("INSERT INTO login VALUES ('creds','',x'00')").run();
    if (process.env.FAKE_HANGS) await new Promise(() => {});
    if (start.others.includes(start.pair.phone)) {
      queue.db.query('DELETE FROM login').run();
      say({ type: 'ended', problem: { code: 'linked_here', message: 'That phone is linked here already, as another number.' } });
      process.exit(0);
    }
    turnOn(queue, `…${start.pair.phone.slice(-4)}`);
    queue.set('account', start.pair.phone);
    ok();
    say({ type: 'connected' });
    if (process.env.FAKE_ENDS) {
      finishRun(queue, startRun(queue), { ok: false, code: 'logged_out', message: 'WhatsApp ended the link to this server.' }, 86_400_000);
      queue.db.query('DELETE FROM login').run();
      process.exit(0);
    }
  }
} else setTimeout(ok, 20);
for await (const line of lines) {
  if (JSON.parse(line) === 'unlink') { queue.db.query('DELETE FROM login').run(); say({ type: 'unlinked', told: true }); }
  process.exit(0);
}
