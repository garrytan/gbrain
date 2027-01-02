/** What `gbrain doctor` and the Rust engine's commands say about the chat apps linked on this machine: nothing stops without a word. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Check } from '../src/commands/doctor.ts';
import { chatAppsEntry } from '../src/commands/doctor/checks/chat-apps.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { openQueue } from '../src/core/messages/queue.ts';
import { notCollectedOnRust } from '../src/core/messages/report.ts';
import { finishRun, startRun, turnOff, turnOn } from '../src/core/messages/status.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { message } from './helpers/message-brain.ts';
import { plainBrain } from './helpers/plain-brain.ts';
import { withEnv } from './helpers/with-env.ts';

let home: string, root: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-chat-apps-')); root = join(home, '.gbrain', 'messages'); mkdirSync(join(home, '.gbrain')); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

const check = (ctx: Partial<DoctorContext> = {}, env: Record<string, string | undefined> = {}) => withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, ...env },
  async () => await chatAppsEntry.run({ engine: null, ...ctx } as DoctorContext) as Check[]);
const linked = (connection = 'whatsapp', now = Date.now()) => {
  const queue = openQueue(connection, root);
  turnOn(queue, '…0100', now);
  finishRun(queue, startRun(queue, now), { ok: true, received: 0 }, 120_000, now);
  return queue;
};

test('says nothing without a linked app, and that all is well with one', async () => {
  expect(await check()).toEqual([]);
  linked().close();
  expect(await check()).toMatchObject([{ status: 'ok', message: 'Messages are collected and saved: WhatsApp.' }]);
  const queue = openQueue('whatsapp', root); turnOff(queue); queue.close();
  expect(await check()).toEqual([]);
});

test('leaves a GBRAIN_HOME that is no folder path to the check for it', async () => {
  for (const GBRAIN_HOME of ['relative/path', '/tmp/../tmp']) await withEnv({ GBRAIN_HOME, GBRAIN_BRAIN_ID: undefined }, async () => {
    expect(chatAppsEntry.appliesTo!({ engine: null } as DoctorContext)).toBe(false);
  });
});

test('says since when there are pages and how many messages are only in the queue', async () => {
  const queue = linked();
  queue.receive([message(), message()]);
  queue.keepBack('later');
  expect(await check()).toMatchObject([{ status: 'ok', message: 'Messages are collected and saved: WhatsApp (no pages yet, because of messages.whatsapp.pages_from; 2 messages kept in the queue only).' }]);
  queue.keepBack('2100-01-01T00:00:00.000Z');
  expect((await check())[0]!.message).toContain('pages from 2100-01-01T00:00:00.000Z on');
  queue.close();
});

test('warns when the link ended, when no server has collected for a while, and when pages cannot be written', async () => {
  const queue = linked('whatsapp', Date.now() - 3_600_000);
  queue.receive([message()]);
  const second = linked('whatsapp:work');
  finishRun(second, startRun(second), { ok: false, code: 'logged_out', message: 'WhatsApp ended the link to this server.' }, 86_400_000);
  const [found] = await check();
  expect(found).toMatchObject({ name: 'chat_apps', status: 'warn' });
  expect(found!.message).toContain('WhatsApp: nothing was collected since');
  expect(found!.message).toContain('1 message received and not on a page yet.');
  expect(found!.message).toContain('WhatsApp (work): WhatsApp ended the link to this server.');
  turnOn(queue, '…0100'); queue.saveStopped('the source is archived');
  expect((await check())[0]!.message).toContain('WhatsApp: the source is archived');
  queue.close(); second.close();
});

test('tells only the owner of the machine', async () => {
  linked('whatsapp', Date.now() - 3_600_000).close();
  expect(await check({ remote: true } as Partial<DoctorContext>)).toEqual([]);
  expect(await check({}, { GBRAIN_ENFORCED_MEMBER: 'alice-example' })).toEqual([]);
});

test('on the Rust engine it says that new messages are not saved and how to go back', async () => {
  expect(notCollectedOnRust(root)).toBeNull();
  const queue = linked(); queue.close();
  writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: join(home, 'b') }));
  expect(await check({ engine: null })).toMatchObject([{ status: 'warn', message: expect.stringContaining('New messages from WhatsApp are NOT saved while this brain is on the Rust engine') }]);
  expect(notCollectedOnRust(root)).toContain('gbrain engine back');
  const off = openQueue('whatsapp', root); turnOff(off); off.close();
  expect(notCollectedOnRust(root)).toBeNull();
});

test('says so while no key belongs to the owner, for an agent with any other key finds none of the chats', async () => {
  linked().close();
  await plainBrain('pglite', async ({ engine }) => {
    const says = async () => await check({ engine });
    expect(await says()).toMatchObject([{ status: 'ok', message: expect.stringContaining('an agent that connects with one finds none of them') }]);
    await engine.executeRaw("INSERT INTO access_tokens(name, token_hash) VALUES('my-agent', 'made-up')");
    await addMember(engine, 'owner-example');
    await setOwner(engine, 'owner-example');
    expect((await says())[0]!.message).toContain('finds none of them');
    await engine.executeRaw("UPDATE access_tokens SET member_id='owner-example'");
    expect(await says()).toMatchObject([{ status: 'ok', message: 'Messages are collected and saved: WhatsApp.' }]);
  });
}, 120_000);

test('a folder that cannot be looked into is a sentence, not an error, for doctor and for the commands', async () => {
  writeFileSync(root, 'a file where the folder should be');
  const [found] = await check();
  expect(found!.status).toBe('warn');
  expect(found!.message).toContain(`GBrain can't look into ${root}`);
  expect(found!.message).toContain('New messages may not be saved until it can.');
  expect(notCollectedOnRust(root)).toContain('NOT saved while this brain is on the Rust engine');
});
