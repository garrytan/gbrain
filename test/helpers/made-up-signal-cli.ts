/**
 * Stands in for signal-cli: the same arguments, answers, lines, log and exit codes as 0.14.11, on made-up people. What
 * Signal would do comes from files in `MADE_UP_SIGNAL`: `scan` (the phone that scanned the code), `inbox/` (what is to
 * be delivered, once each), `offline`, `ended`, `crash`.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { splitJsonLines } from '../../src/core/messages/json-lines.ts';

const box = process.env.MADE_UP_SIGNAL!;
const args = process.argv.slice(2);
appendFileSync(join(box, 'calls'), `${JSON.stringify({ args, home: process.env.HOME, keys: Object.keys(process.env).filter(name => /KEY|DATABASE|TOKEN/.test(name)) })}\n`);
const login = args[args.indexOf('-d') + 1]!;
const account = args[args.indexOf('-a') + 1];
const has = (name: string) => existsSync(join(box, name));
const log = (text: string) => process.stderr.write(`2026-12-20T18:00:00.000Z [main] DEBUG org.asamk.signal - ${text}\n`);
const saved = join(login, 'data/accounts.json');

if (args.includes('jsonRpc')) {
  const answer = (value: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...value })}\n`);
  let n = 0;
  for await (const line of splitJsonLines(Bun.stdin.stream())) {
    const { id, method, params } = JSON.parse(line);
    if (method === 'startLink') {
      if (has('offline')) answer({ id, error: { code: -3, message: 'Link request error: Interrupted while waiting for provisioning URL', data: null } });
      else answer({ id, result: { deviceLinkUri: `sgnl://linkdevice?uuid=made-up-${++n}&pub_key=AbC%2B` } });
    } else if (method === 'finishLink') {
      appendFileSync(join(box, 'names'), `${params.deviceName}\n`);
      const until = Date.now() + Number(process.env.MADE_UP_CODE_MS ?? 5000);
      while (!has('scan') && Date.now() < until) await Bun.sleep(10);
      if (!has('scan')) { answer({ id, error: { code: -1, message: 'Link request timed out, please try again.', data: null } }); continue; }
      const phone = JSON.parse(readFileSync(join(box, 'scan'), 'utf8'));
      rmSync(join(box, 'scan'));
      rmSync(join(box, 'ended'), { force: true });
      mkdirSync(join(login, 'data'), { recursive: true });
      writeFileSync(saved, JSON.stringify(phone));
      answer({ id, result: phone });
    }
  }
  process.exit(0);
}

if (!existsSync(saved) || JSON.parse(readFileSync(saved, 'utf8')).aci !== account || has('ended')) {
  process.stderr.write(`User ${account} is not registered.\n`);
  process.exit(1);
}
if (args.includes('listContacts')) {
  console.log(has('contacts') ? readFileSync(join(box, 'contacts'), 'utf8') : '[]');
  process.exit(0);
}

const running = join(box, 'receiving');
const other = existsSync(running) ? Number(readFileSync(running, 'utf8')) : 0;
if (other) { try { process.kill(other, 0); appendFileSync(join(box, 'violations'), 'two programs received at once\n'); } catch { /* it has ended */ } }
writeFileSync(running, String(process.pid));
process.on('SIGTERM', () => { log('Received SIGTERM signal, shutting down ...'); rmSync(running, { force: true }); process.exit(0); });
let connected = false;
for (;;) {
  if (has('crash')) { rmSync(join(box, 'crash')); process.exit(2); }
  if (has('offline')) {
    if (connected) log('Connection closed unexpectedly, reconnecting in 100 ms');
    connected = false;
  } else {
    for (const name of readdirSync(join(box, 'inbox')).sort()) {
      renameSync(join(box, 'inbox', name), join(box, 'delivered', name));
      process.stdout.write(readFileSync(join(box, 'delivered', name)));
    }
    if (!connected) log('Received indicator that server queue is empty');
    connected = true;
  }
  await Bun.sleep(10);
}
