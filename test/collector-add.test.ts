/** `gbrain sources add <id> --kind <service>` for a collector: its flags, what it makes, and that it goes to the process that holds the brain. */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRustNextSources } from '../src/cli/rust-next/sources.ts';
import { validateCommandFlags } from '../src/cli/flag-validation.ts';
import { runSources } from '../src/commands/sources.ts';
import { collectorAddHelp, runCollectorAdd } from '../src/commands/sources-add-collector.ts';
import { addCollectorSource } from '../src/core/connectors/collector-add.ts';
import { ConnectorAuthError } from '../src/core/connectors/client.ts';
import { COLLECTORS, collectorToAdd, type ListedCollector } from '../src/core/connectors/collectors.ts';
import type { Collector } from '../src/core/connectors/saving.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { activatePersistence } from '../src/core/persistence/activation.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { registerLocalWriter, withVerifiedLocalRegistration } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { runAuthenticatedSyncSlice } from '../src/core/persistence/sync-administration.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';

const ids: Record<string, string> = { alice: '101', charlie: '202' };
const asked: Array<Record<string, string>> = [];
const post: Collector = {
  service: 'post',
  collect: async () => {},
  setup: {
    flags: ['account', 'timezone', 'start'],
    spec: async flags => {
      asked.push({ ...flags });
      if (flags.account === 'nobody') throw new ConnectorAuthError('The key for post was refused.');
      const { account, ...settings } = flags;
      return { account: { service: 'post', id: ids[account!] ?? '101', label: `@${account ?? 'alice'}` }, ownerOnly: true, settings };
    },
  },
};
const collectors = { post: { everyMinutes: 30, load: async () => post }, plain: { everyMinutes: 15, load: async (): Promise<Collector> => ({ service: 'plain', collect: async () => {} }) }, slack: { everyMinutes: 15, load: async () => post } };

describe('which sources go this way', () => {
  test('a service with a collector does, every other kind stays where it was', () => {
    const of = (...args: string[]) => collectorToAdd(args, collectors);
    expect(of('add', 'x', '--kind', 'post')).toBe('post');
    expect(of('add', '--kind=post', 'x')).toBe('post');
    expect(of('add', 'x', '--kind', 'google')).toBeNull();
    expect(of('add', 'x', '--path', '/tmp/a')).toBeNull();
    expect(of('add', 'x', '--kind', 'toString')).toBeNull();
    expect(of('archive', 'x', '--kind', 'post')).toBeNull();
    expect(of('add', 'x', '--kind', 'slack')).toBe('slack');
    expect(of('add', 'x', '--kind', 'slack', '--channels', 'C0EXAMPLE01')).toBeNull();
    expect(of('add', 'x', '--kind', 'slack', '--channels=C0EXAMPLE01')).toBeNull();
  });
});

describe('before the command runs', () => {
  const listed = COLLECTORS as Record<string, ListedCollector>;
  beforeAll(() => { listed.post = collectors.post; });
  afterAll(() => { delete listed.post; });

  test('its own flags are no unknown flags, and every other kind is checked as before', () => {
    expect(validateCommandFlags('sources', ['add', 'mine', '--kind', 'post', '--start', '2026-01-01'])).toBeNull();
    expect(validateCommandFlags('sources', ['add', 'mine', '--kind', 'google', '--start', '2026-01-01'])).toBe('--start');
    expect(validateCommandFlags('sources', ['list', '--start', '2026-01-01'])).toBe('--start');
  });

  test('--help names them, and needs no brain', async () => {
    const said: string[] = [], log = spyOn(console, 'log').mockImplementation(text => { said.push(String(text)); });
    try {
      await runSources(null as never, ['add', 'mine', '--kind', 'post', '--help']);
      await runSources(null as never, ['add', '--help']);
    } finally { log.mockRestore(); }
    expect(said[0]).toContain('gbrain sources add <id> --kind post [--account <value>] [--timezone <value>] [--start <value>]');
    expect(said[0]).toBe(await collectorAddHelp('post', collectors));
    expect(said.slice(1).join('\n')).not.toContain('--kind post');
  });
});

test('on the Rust engine the command says that it is not there yet, and makes nothing', async () => {
  const listed = COLLECTORS as Record<string, ListedCollector>, home = mkdtempSync(join(tmpdir(), 'gbrain-collector-rust-'));
  listed.post = collectors.post;
  try {
    await expect(runRustNextSources({ engine: 'rust-next', database_path: join(home, 'brain') } as never, ['add', 'mine', '--kind', 'post', '--account', 'alice'])).rejects.toThrow('sources of the kind post');
    expect(readdirSync(home)).toEqual([]);
  } finally { delete listed.post; rmSync(home, { recursive: true, force: true }); }
});

for (const managed of [false, true]) describe(`a collector's source, ${managed ? 'with' : 'without'} the write journal`, () => {
  let engine: BrainEngine;
  let home: string;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-collector-add-'));
    engine = await connectTemplateBrain(join(home, 'database'));
    if (managed) { await registerLocalWriter(engine, 'cli'); await activatePersistence(engine, { confirmQuiesced: true }); }
  }, 120_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

  const nobody = { engine: 'postgres' as const, database_url: 'postgresql://unused' };
  const run = async (...args: string[]) => {
    let said = '';
    await runCollectorAdd(args.includes('plain') ? 'plain' : 'post', ['add', ...args], nobody, async () => engine, collectors, async text => { said += text; });
    return said;
  };
  const sources = async () => (await engine.executeRaw<{ id: string; name: string; config: Record<string, unknown> }>("SELECT id, name, config FROM sources WHERE config->>'kind'='collector' ORDER BY id"));

  test('a try, a wrong flag and a refused key make nothing', async () => {
    expect(await run('mine', '--kind', 'post', '--account', 'alice', '--dry-run')).toContain('Nothing was made.');
    await expect(run('mine', '--kind', 'post', '--account', 'nobody')).rejects.toThrow('The key for post was refused.');
    asked.length = 0;
    for (const [args, why] of [
      [['mine', '--kind', 'post', '--acount', 'alice'], '--acount is not a flag of post'],
      [['mine', '--kind', 'post', '--account'], '--account needs a value'],
      [['mine', '--kind', 'post', '--account', '--start', '2026'], '--account needs a value'],
      [['mine', '--kind', 'post', '--account', 'alice', '--account=charlie'], '--account is there twice'],
      [['mine', '--kind', 'post', '--dry-run=no'], '--dry-run takes no value'],
      [['--kind', 'post'], 'needs an ID'],
      [['Mine!', '--kind', 'post'], 'needs an ID'],
      [['mine', 'yours', '--kind', 'post'], 'One ID is enough'],
      [['mine', '--kind', 'plain'], "isn't made with this command"],
    ] as const) await expect(run(...args)).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining(why) });
    expect(asked).toEqual([]);
    expect(await sources()).toEqual([]);
  });

  test('one account has one source, and the same command changes only what it names', async () => {
    const made = JSON.parse(await run('mine', '--kind=post', '--account', 'alice', '--timezone', 'Asia/Tokyo', '--start=2026-01-01', '--name', 'My posts', '--json'));
    expect(made).toEqual({ id: 'mine', kind: 'post', account: { service: 'post', id: '101', label: '@alice' }, owner_only: true, settings: { timezone: 'Asia/Tokyo', start: '2026-01-01' }, created: true, changed: false });
    expect(await sources()).toMatchObject([{ id: 'mine', name: 'My posts', config: { service: 'post', account_id: '101', account_label: '@alice', owner_only: true } }]);
    expect(await run('mine', '--kind', 'post', '--start', '2025-01-01')).toContain('has the new settings');
    expect((await sources())[0]!.config.settings).toEqual({ timezone: 'Asia/Tokyo', start: '2025-01-01' });
    expect(await run('mine', '--kind', 'post')).toContain('is there already');
    await expect(run('other', '--kind', 'post', '--account', 'alice')).rejects.toMatchObject({ code: 'invalid_params', message: expect.stringContaining('mine already collects this') });
    await expect(run('mine', '--kind', 'post', '--account', 'charlie')).rejects.toThrow();
    expect(await sources()).toHaveLength(1);
    expect(await run('charlie', '--kind', 'post', '--account', 'charlie')).toContain('gbrain sync --source charlie');
  });

  test('the process that holds the brain makes the same source', async () => {
    const spec = { account: { service: 'post', id: '303' }, ownerOnly: true, sourceId: 'held', settings: { start: '2026' } };
    expect(JSON.parse(JSON.stringify(await runPersistenceAdministration(engine, 'collector_add', { spec })))).toEqual({ source: { id: 'held', account: spec.account, ownerOnly: true, settings: { start: '2026' } }, created: true, changed: false });
    expect(await addCollectorSource(engine, { ...spec, settings: { timezone: 'UTC' } })).toMatchObject({ created: false, changed: true, source: { settings: { start: '2026', timezone: 'UTC' } } });
    await expect(runPersistenceAdministration(engine, 'collector_add', {})).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(runPersistenceAdministration(engine, 'collector_add', { spec: { ...spec, sourceId: 'again' } })).rejects.toMatchObject({ code: 'invalid_params' });
  });

  test('the process that holds the brain runs the collector of a sync handed to it', async () => {
    const spec = { account: { service: 'post', id: '404' }, ownerOnly: true, sourceId: 'synced', settings: {} };
    await addCollectorSource(engine, spec);
    const listed = COLLECTORS as Record<string, ListedCollector>;
    let end: (() => void) | undefined;
    listed.post = { everyMinutes: 30, load: async () => ({ service: 'post', collect: async run => {
      if (end) { end(); return; }
      await run.savePage({ item: '1', path: 'posts/1.md', markdown: '---\ntype: note\ntitle: A post\n---\n\nHello from the collector.\n', private: false });
      await run.keep('1');
    } }) };
    const registration = await registerLocalWriter(engine, 'cli');
    const sync = () => withVerifiedLocalRegistration(engine, { id: registration.id, credential: registration.credential, lane: 'cli' } as never,
      () => runAuthenticatedSyncSlice(engine, { options: { sourceId: 'synced', noEmbed: true, noExtract: true }, cwd: home, timeoutSeconds: 60 }));
    try {
      expect(await sync()).toMatchObject({ status: 'synced', added: 1, source_id: 'synced' });
      let ran = false;
      end = () => { ran = true; };
      expect(await sync()).toMatchObject({ status: 'up_to_date', source_id: 'synced' });
      expect(ran).toBe(true);
    } finally { delete listed.post; }
  });
});
