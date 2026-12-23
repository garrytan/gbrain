/**
 * What saving does with a credential, shared by the PGLite arm (test/save-as-given.test.ts) and the Postgres arm
 * (test/e2e/save-as-given-postgres.test.ts).
 *
 * Protects: by default a chat, an archived day and a call are saved as they were given, metadata included, and only the
 * user's own patterns hide anything; `secrets.on_write redact` (or block, or a value nobody knows) hides credentials; a
 * page an earlier run redacted keeps what it hid when it's saved again or grows, while the messages added since are
 * saved as given; a value saved in the clear isn't hidden again; a finished archive day isn't rewritten because the
 * default changed.
 * Every credential is made up and built at run time.
 */
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runCallImport } from '../../src/commands/import-calls.ts';
import { materializeSegmentedBody } from '../../src/core/page-body/ingest.ts';
import { resolveRepairScope } from '../../src/core/repair/core.ts';
import { repairRunner } from '../../src/core/repair/registry.ts';
import { applyRestore, previewRestore } from '../../src/core/secret-store/restore.ts';
import { purgeSecretsForSlugs, reveal } from '../../src/core/secret-store/store.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../../src/core/transcripts/archive.ts';
import { runTranscriptsIngest } from '../../src/core/transcripts/ingest.ts';
import { loadImportRedactionPatterns, redactSession } from '../../src/core/transcripts/render.ts';
import type { ParsedSession } from '../../src/core/transcripts/types.ts';
import { withOnWrite } from './on-write.ts';
import { withEnv } from './with-env.ts';
import { archivedPages, conversation, staticReader, type Turn } from './transcript-archive.ts';

const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const NEW_KEY = ['AKIA', 'QRSTUVWXYZABCDEF'].join('');
const PASSWORD = ['tangerine', 'orchard'].join('');
const EMAIL = 'alice@example.com';
const OWN = 'BLUEFALCON-[0-9]+';

/** A session as every version before secrets.on_write covered chats redacted it. */
const earlier = (s: ParsedSession) => redactSession(s, { patterns: loadImportRedactionPatterns(), labeledEcho: true });

async function repairSecrets(engine: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const scope = await resolveRepairScope(engine, sourceId);
  const options = { explicit: true, sourceFlag: sourceId, slugs: [slug] };
  const logger = { info() {}, warn() {}, error() {} };
  const preview = await (await repairRunner(engine, { apply: false, logger })).run('secret-spans', scope, options);
  await (await repairRunner(engine, { apply: true, logger })).run('secret-spans', scope, { ...options, expect: preview.preview_hash });
}

export function defineSaveAsGivenCases(getEngine: () => BrainEngine, reset: () => Promise<void>): void {
  const files: string[] = [];
  const dir = () => { const d = mkdtempSync(join(tmpdir(), 'as-given-')); files.push(d); return d; };
  const cleanup = () => { for (const d of files.splice(0)) rmSync(d, { recursive: true, force: true }); };
  const run = (name: string, fn: (engine: BrainEngine) => Promise<void>) => test(name, async () => {
    await reset();
    try { await fn(getEngine()); } finally { cleanup(); }
  }, 120_000);

  // ── The conversation archive ──────────────────────────────────────────────
  const day1: Turn[] = [
    ['user', '2026-10-01T10:00:00.000Z', `deploy with ${KEY}`],
    ['assistant', '2026-10-01T10:01:00.000Z', `I mailed ${EMAIL} about it`],
    ['user', '2026-10-01T10:02:00.000Z', `the staging password: ${PASSWORD}`],
    ['assistant', '2026-10-01T10:03:00.000Z', `saved ${PASSWORD} for you`],
  ];
  const added: Turn[] = [['user', '2026-10-01T10:04:00.000Z', `and the new one is ${NEW_KEY}`]];
  const archive = async (engine: BrainEngine, turns: Turn[], opts: { redact?: typeof earlier; cronJob?: string; now?: string } = {}) => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const conv = conversation('claude-code', 'session-a', turns, opts.cronJob ? { verified: true, cronJob: opts.cronJob } : undefined, { session_id: 'session-a', cwd: `/srv/${KEY}` });
    const result = await runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-03', now: new Date(opts.now ?? '2026-10-10T00:00:00Z'),
      readers: [staticReader('claude-code', [conv])], ...(opts.redact ? { redact: opts.redact } : {}) });
    const page = (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/claude-code/'))!;
    const raw = JSON.stringify((await engine.getRawData(page.slug, 'transcript:claude-code', { sourceId: 'conversations' }))[0]?.data);
    return { result, page, raw };
  };

  run('archive: a day is saved as it was given, metadata included', async engine => {
    const { page, raw } = await withOnWrite(undefined, () => archive(engine, day1));
    for (const [, , text] of day1) expect(page.body).toContain(text);
    expect(page.body).not.toContain('<REDACTED');
    expect(raw).toContain(KEY);
    expect((await withOnWrite(undefined, () => archive(engine, day1))).result.written).toBe(0);
  });

  for (const mode of ['redact', 'block', 'sometimes']) {
    run(`archive: secrets.on_write ${mode} hides credentials, and a labeled value only beside its label`, async engine => {
      const { page, raw } = await withOnWrite(mode, () => archive(engine, day1));
      expect(page.body).not.toContain(KEY);
      expect(page.body).not.toContain(EMAIL);
      expect(page.body).toContain('the staging password: <REDACTED:labeled_credential>');
      expect(page.body).toContain(`saved ${PASSWORD} for you`);
      expect(raw).not.toContain(KEY);
    });
  }

  run('archive: the user\'s own patterns apply with the setting off', async engine => {
    const { page } = await withOnWrite(undefined, () => archive(engine, [['user', '2026-10-01T10:00:00.000Z', `BLUEFALCON-42 uses ${KEY}`]]), [OWN]);
    expect(page.body).toContain(`<REDACTED:user-pattern> uses ${KEY}`);
  });

  run('archive: a day an earlier version redacted is neither read again nor rewritten', async engine => {
    const before = await withOnWrite('redact', () => archive(engine, day1, { redact: earlier }));
    expect(before.page.body).toContain('saved <REDACTED:labeled_credential> for you');
    const after = await withOnWrite(undefined, () => archive(engine, day1));
    expect(after.result).toMatchObject({ written: 0, unchanged: 1 });
    expect(after.page).toEqual(before.page);
  });

  run('archive: such a day keeps what it hid when it grows, and the added message is saved as given', async engine => {
    const before = await withOnWrite('redact', () => archive(engine, day1, { redact: earlier }));
    for (const turns of [[...day1, ...added], [...day1, ...added, ['assistant', '2026-10-01T10:05:00.000Z', `${NEW_KEY} works`] as Turn]]) {
      const { page, raw, result } = await withOnWrite(undefined, () => archive(engine, turns));
      expect(result.written).toBe(1);
      expect(page.body.startsWith(before.page.body.trimEnd())).toBe(true);
      expect(page.body).toContain(`and the new one is ${NEW_KEY}`);
      expect(page.body).not.toContain(KEY);
      expect(page.body).not.toContain(PASSWORD);
      expect(raw).not.toContain(KEY);
    }
    expect((await withOnWrite(undefined, () => archive(engine, [...day1, ...added, ['assistant', '2026-10-01T10:05:00.000Z', `${NEW_KEY} works`]]))).result.written).toBe(0);
  });

  run('archive: such a day keeps what it hid when its page is so large that its body is stored in segments', async engine => {
    const filler = 'The build ran and nothing else happened. '.repeat(4000);
    const long: Turn[] = [day1[0]!, ...Array.from({ length: 9 }, (_, i): Turn => ['assistant', `2026-10-01T11:0${i}:00.000Z`, `${i} ${filler}`])];
    const slug = (await withOnWrite('redact', () => archive(engine, long, { redact: earlier }))).page.slug;
    const stored = async () => (await engine.executeRaw<{ body_storage: string }>("SELECT body_storage FROM pages WHERE slug = $1 AND source_id = 'conversations'", [slug]))[0]!.body_storage;
    expect(await stored()).toBe('segmented');
    await withOnWrite(undefined, () => archive(engine, [...long, ['user', '2026-10-01T12:00:00.000Z', `and the new one is ${NEW_KEY}`]]));
    expect(await stored()).toBe('segmented');
    const [{ id }] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = $1 AND source_id = 'conversations'", [slug]) as [{ id: number }];
    const body = (await materializeSegmentedBody(engine, Number(id), 'conversations')).compiled_truth;
    expect(body).toContain('deploy with <REDACTED:aws_access_key>');
    expect(body).toContain(`and the new one is ${NEW_KEY}`);
  });

  run('archive: new messages in a day an earlier version redacted follow the setting when it\'s on, and hidden repeats stay hidden', async engine => {
    await withOnWrite('redact', () => archive(engine, day1, { redact: earlier }));
    const { page } = await withOnWrite('redact', () => archive(engine, [...day1, ...added]));
    expect(page.body).toContain('saved <REDACTED:labeled_credential> for you');
    expect(page.body).not.toContain(NEW_KEY);
  });

  run('archive: a hidden job name keeps its page, and a new one is saved as given', async engine => {
    const job = `report ${KEY}`;
    const before = await withOnWrite('redact', () => archive(engine, day1, { redact: earlier, cronJob: job }));
    const { page } = await withOnWrite(undefined, () => archive(engine, [...day1, ...added], { cronJob: job }));
    expect(page.slug).toBe(before.page.slug);
    expect(JSON.stringify(page.frontmatter)).not.toContain(KEY);
    await reset();
    const fresh = await withOnWrite(undefined, () => archive(engine, day1, { cronJob: job }));
    expect(JSON.stringify(fresh.page.frontmatter)).toContain(KEY);
  });

  run('archive: turning the setting on redacts finished days, and turning it off again restores nothing', async engine => {
    await withOnWrite(undefined, () => archive(engine, day1));
    const on = await withOnWrite('redact', () => archive(engine, day1));
    expect(on.page.body).not.toContain(KEY);
    const off = await withOnWrite(undefined, () => archive(engine, day1));
    expect(off.page).toEqual(on.page);
    expect((await readArchiveLedger(engine, 'conversations')).length).toBe(1);
  });

  run('archive: words left in the clear while the setting was on stay in the clear when it\'s off and the day grows', async engine => {
    const both: Turn = ['user', '2026-10-01T10:02:30.000Z', `password: ${PASSWORD}\nplease keep ${PASSWORD} somewhere`];
    const on = await withOnWrite('redact', () => archive(engine, [...day1, both]));
    for (const kept of [`saved ${PASSWORD} for you`, `please keep ${PASSWORD} somewhere`]) expect(on.page.body).toContain(kept);
    for (const mode of [undefined, 'redact', undefined]) {
      const { page } = await withOnWrite(mode, () => archive(engine, [...day1, both, ...added]));
      expect(page.body.startsWith(on.page.body.trimEnd())).toBe(true);
    }
  });

  run('archive: a message added in the same minute as a hidden one is saved as given, and an equal one doesn\'t change the other', async engine => {
    const before = await withOnWrite('redact', () => archive(engine, day1, { redact: earlier }));
    const same: Turn[] = [['user', '2026-10-01T10:03:20.000Z', `and the new one is ${NEW_KEY}`], ['assistant', '2026-10-01T10:03:30.000Z', `saved ${PASSWORD} for you`]];
    for (const tail of [[], added]) {
      const { page } = await withOnWrite(undefined, () => archive(engine, [...day1, ...same, ...tail]));
      expect(page.body.startsWith(before.page.body.trimEnd())).toBe(true);
      expect(page.body).toContain(`and the new one is ${NEW_KEY}`);
      expect(page.body.split(`saved ${PASSWORD} for you`).length).toBe(2);
    }
  });

  for (const mode of [undefined, 'redact']) {
    run(`archive: values that repair secret-spans hid stay recoverable when the day grows (secrets.on_write ${mode ?? 'off'})`, async engine => {
      await withEnv({ GBRAIN_SECRET_STORE_KEY: Buffer.alloc(32, 9).toString('base64') }, async () => {
        const mail: Turn = ['user', '2026-10-01T10:01:30.000Z', `use ${KEY} and mail ${EMAIL}`];
        const turns = [day1[0]!, mail];
        const { slug } = (await withOnWrite(undefined, () => archive(engine, turns))).page;
        await repairSecrets(engine, 'conversations', slug);
        const hidden = (await archivedPages(engine)).find(page => page.slug === slug)!.body;
        const id = /<REDACTED:aws_access_key:(ss_[0-9a-f]{12})>/.exec(hidden)![1]!;
        expect(hidden).not.toContain(KEY);
        const grown = (await withOnWrite(mode, () => archive(engine, [...turns, ['user', '2026-10-01T10:04:00.000Z', 'done']]))).page.body;
        expect(grown.startsWith(mode ? hidden.trimEnd().replace(EMAIL, '<REDACTED:user-pattern>') : hidden.trimEnd())).toBe(true);
        expect((await reveal(engine, id, 'test')).value).toBe(KEY);
        await applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test');
        const restored = (await archivedPages(engine)).find(page => page.slug === slug)!.body;
        for (const [, , text] of turns) expect(restored).toContain(mode ? text.replace(EMAIL, '<REDACTED:user-pattern>') : text);
      });
    });
  }

  run('archive: a job name that repair secret-spans hid stays recoverable when the day grows', async engine => {
    await withEnv({ GBRAIN_SECRET_STORE_KEY: Buffer.alloc(32, 9).toString('base64') }, async () => {
      const cronJob = `sync ${KEY}`;
      const turns: Turn[] = [['user', '2026-10-01T10:00:00.000Z', 'run it'], ['user', '2026-10-01T10:01:00.000Z', `with ${KEY}`]];
      const job = async () => (await engine.executeRaw<{ slug: string; job: string }>("SELECT slug, frontmatter->'transcript_archive'->>'cron_job' AS job FROM pages WHERE source_id = 'conversations' AND deleted_at IS NULL AND slug LIKE 'conversations/claude-code/%'"))[0]!;
      await withOnWrite(undefined, () => archive(engine, turns, { cronJob }));
      await repairSecrets(engine, 'conversations', (await job()).slug);
      const { job: hidden } = await job();
      const id = /^sync <REDACTED:aws_access_key:(ss_[0-9a-f]{12})>$/.exec(hidden)![1]!;
      await withOnWrite(undefined, () => archive(engine, [...turns, ['user', '2026-10-01T10:04:00.000Z', 'done']], { cronJob }));
      expect((await job()).job).toBe(hidden);
      await applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test');
      expect((await job()).job).toBe(cronJob);
    });
  });

  run('archive: a message found later is saved as given, also one that reads like a hidden one or is older than the page', async engine => {
    const first = await withOnWrite('redact', () => archive(engine, day1, { redact: earlier }));
    const found: Turn[] = [['user', '2026-10-01T09:30:00.000Z', `earlier I used ${NEW_KEY}`], ['user', '2026-10-01T09:59:59.000Z', `deploy with ${NEW_KEY}`], ['user', '2026-10-01T10:00:00.000Z', `deploy with ${NEW_KEY}`]];
    const { page } = await withOnWrite(undefined, () => archive(engine, [found[0]!, found[1]!, found[2]!, ...day1]));
    expect(page.body.split(NEW_KEY).length).toBe(4);
    expect(page.body).not.toContain(KEY);
    expect(page.body).toContain(first.page.body.trimEnd());
  });

  // ── Chat imports ──────────────────────────────────────────────────────────
  type Message = [role: 'user' | 'assistant', at: string, text: string];
  const session = (path: string, messages: Message[], folder = KEY) => {
    writeFileSync(path, [JSON.stringify({ type: 'session', version: 3, id: 'chat-a', timestamp: messages[0]![1], cwd: `/srv/${folder}` }),
      ...messages.map(([role, timestamp, text], i) => JSON.stringify({ type: 'message', id: `m-${i}`, timestamp, message: { role, timestamp, content: [{ type: 'text', text }] } }))].join('\n') + '\n');
    return path;
  };
  const ingest = async (engine: BrainEngine, path: string) => {
    const result = await runTranscriptsIngest(engine, { paths: [path], sourceId: 'default' });
    expect(result.sessionsErrored + result.erroredFiles).toBe(0);
    const pages = await engine.executeRaw<{ slug: string; body: string }>('SELECT slug, compiled_truth AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY id', ['default']);
    const raw = JSON.stringify(await engine.getRawData(pages[0]!.slug, 'transcript:openclaw', { sourceId: 'default' }).then(rows => rows[0]?.data));
    return { result, body: pages.map(p => p.body).join('\n'), raw };
  };
  const chat = day1 as Message[];

  run('chat import: a session is saved as it was given', async engine => {
    const path = session(join(dir(), 'chat.jsonl'), chat);
    const { body, raw, result } = await withOnWrite(undefined, () => ingest(engine, path));
    for (const [, , text] of chat) expect(body).toContain(text);
    expect(result.redactions).toBe(0);
    expect(raw).toContain(KEY);
  });

  run('chat import: a redacted session keeps what it hid when it grows, and the added message is saved as given', async engine => {
    const path = join(dir(), 'chat.jsonl');
    const before = await withOnWrite('redact', () => ingest(engine, session(path, chat)));
    expect(before.body).not.toContain(KEY);
    const same = await withOnWrite(undefined, () => ingest(engine, path));
    expect(same.result.pages).toMatchObject({ imported: 0, skipped: 1 });
    expect(same.raw).toBe(before.raw);
    const grown = await withOnWrite(undefined, () => ingest(engine, session(path, [...chat, ...added as Message[]])));
    expect(grown.body.startsWith(before.body.trimEnd())).toBe(true);
    expect(grown.body).toContain(`and the new one is ${NEW_KEY}`);
    expect(grown.body).not.toContain(KEY);
    expect(grown.raw).not.toContain(KEY);
    const again = await withOnWrite(undefined, () => ingest(engine, session(path, [...chat, ...added as Message[], ['assistant', '2026-10-01T10:06:00.000Z', 'done']])));
    expect(again.body).toContain(`and the new one is ${NEW_KEY}`);
    expect(again.body).not.toContain(KEY);
  });

  run('chat import: words left in the clear while the setting was on stay in the clear when it\'s off and the chat grows', async engine => {
    const path = join(dir(), 'chat.jsonl');
    const both: Message = ['user', '2026-10-01T10:02:30.000Z', `password: ${PASSWORD}\nplease keep ${PASSWORD} somewhere`];
    const on = await withOnWrite('redact', () => ingest(engine, session(path, [...chat, both])));
    for (const kept of [`saved ${PASSWORD} for you`, `please keep ${PASSWORD} somewhere`]) expect(on.body).toContain(kept);
    const off = await withOnWrite(undefined, () => ingest(engine, session(path, [...chat, both, ...added as Message[]])));
    expect(off.body.startsWith(on.body.trimEnd())).toBe(true);
    expect(off.body).toContain(`and the new one is ${NEW_KEY}`);
  });

  run('chat import: a hidden message that got longer at its source keeps all its other words', async engine => {
    const path = join(dir(), 'chat.jsonl');
    await withOnWrite('redact', () => ingest(engine, session(path, chat)));
    const longer = chat.map(([role, at, text]): Message => [role, at, text.replace(KEY, `${KEY} and then restart the workers`)]);
    const { body } = await withOnWrite(undefined, () => ingest(engine, session(path, longer)));
    expect(body).toContain('deploy with <REDACTED:aws_access_key> and then restart the workers');
  });

  run('chat import: a value in the secret store stays recoverable when its message grows or changes, and an unreadable key stops the import', async engine => {
    const path = join(dir(), 'chat.jsonl');
    const sealed = Buffer.alloc(32, 9).toString('base64');
    const read = async () => (await engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE source_id = 'default' AND deleted_at IS NULL"))[0]!;
    await withEnv({ GBRAIN_SECRET_STORE_KEY: sealed }, async () => {
      await withOnWrite(undefined, () => ingest(engine, session(path, chat)));
      const { slug } = await read();
      await repairSecrets(engine, 'default', slug);
      const id = /<REDACTED:aws_access_key:(ss_[0-9a-f]{12})>/.exec((await read()).body)![1]!;
      const marker = `<REDACTED:aws_access_key:${id}>`;
      const say = (text: string) => withOnWrite(undefined, () => ingest(engine, session(path, chat.map(([role, at, old]): Message => [role, at, old.replace(`deploy with ${KEY}`, text)]))));
      const grown = await say(`deploy with ${KEY} and then restart`);
      expect(grown.body).toContain(`deploy with ${marker} and then restart`);
      expect(grown.raw).toContain(`/srv/${marker}`);
      const moved = await withOnWrite(undefined, () => ingest(engine, session(path, [...chat, ...added as Message[]], NEW_KEY)));
      expect(moved.raw).toContain(`/srv/${NEW_KEY}`);
      await withOnWrite(undefined, () => ingest(engine, session(path, chat)));
      const twice = (await say(`please use ${KEY} or ${KEY}`)).body;
      expect(twice).toContain(`please use ${marker} or ${marker}\n`);
      expect(twice.split(marker).length).toBe(3);
      const edited = (await say(`please deploy with ${KEY}, then restart ${NEW_KEY}`)).body;
      expect(edited).toContain(`please deploy with ${marker}, then restart ${NEW_KEY}`);
      expect(edited).toContain(`saved ${PASSWORD} for you`);
      const other = { GBRAIN_SECRET_STORE_KEY: Buffer.alloc(32, 8).toString('base64') };
      for (const text of [`go with ${KEY}`, `please deploy with ${NEW_KEY}, then restart ${NEW_KEY}`]) {
        session(path, chat.map(([role, at, old]): Message => [role, at, old.replace(`deploy with ${KEY}`, text)]));
        const refused = await withEnv(other, () => withOnWrite(undefined, () => runTranscriptsIngest(engine, { paths: [path], sourceId: 'default' })));
        expect(refused.sessionsErrored, text).toBe(1);
        expect((await read()).body).toBe(edited);
      }
      await applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test');
      expect((await read()).body).toContain(`please deploy with ${KEY}, then restart`);
    });
  });

  run('chat import: a value in the secret store stays recoverable when its message moves to another page of the chat', async engine => {
    const path = join(dir(), 'chat.jsonl');
    await engine.setConfig('content_sanity.bytes_block', '20000');
    try {
      await withEnv({ GBRAIN_SECRET_STORE_KEY: Buffer.alloc(32, 9).toString('base64') }, async () => {
        const body = (rest: string): Message[] => [['user', '2026-10-01T10:00:00.000Z', 'The build ran. '.repeat(700)], ['user', '2026-10-01T10:01:00.000Z', `deploy with ${KEY}${rest}`]];
        const pages = () => engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE source_id = 'default' AND deleted_at IS NULL ORDER BY id");
        await withOnWrite(undefined, () => ingest(engine, session(path, body(''))));
        const [first] = await pages();
        await repairSecrets(engine, 'default', first!.slug);
        const id = /<REDACTED:aws_access_key:(ss_[0-9a-f]{12})>/.exec((await pages())[0]!.body)![1]!;
        await withOnWrite(undefined, () => ingest(engine, session(path, body(` and then ${'restart the workers '.repeat(600)}`))));
        const moved = await pages();
        expect(moved.map(page => page.body.includes(id))).toEqual([false, true]);
        await purgeSecretsForSlugs(engine, 'default', [first!.slug]);
        expect((await applyRestore(engine, id, (await previewRestore(engine, id)).hash, 'test')).restored).toEqual([expect.objectContaining({ slug: moved[1]!.slug, markers: 1 })]);
        expect((await pages())[1]!.body).toContain(`deploy with ${KEY} and then restart`);
      });
    } finally { await engine.unsetConfig('content_sanity.bytes_block'); }
  });

  run('chat import: a message that changed at its source is saved as it reads now, and so is a new one beside it or later', async engine => {
    const path = join(dir(), 'chat.jsonl');
    await withOnWrite('redact', () => ingest(engine, session(path, chat)));
    const edited = chat.map(([role, at, text]): Message => [role, at, text.replace('deploy with', 'please deploy with')]);
    const more: Message[] = [['user', '2026-10-01T10:00:30.000Z', `mail bob@example.com about ${NEW_KEY}`], ...edited.slice(1), ['user', '2026-10-01T11:00:00.000Z', 'ask carol@example.com too']];
    const { body } = await withOnWrite(undefined, () => ingest(engine, session(path, [edited[0]!, ...more])));
    for (const text of [`please deploy with ${KEY}`, more[0]![2], more.at(-1)![2]]) expect(body).toContain(text);
    expect(body).toContain('the staging password: <REDACTED:');
    expect(body).not.toContain(EMAIL);
  });

  // ── Call imports ──────────────────────────────────────────────────────────
  run('call import: a call is saved as it was given, once, also when it was imported redacted before', async engine => {
    const folder = dir();
    writeFileSync(join(folder, `2026-03-04 ${KEY}.txt`), `Alice: the key is ${KEY}\n`);
    const calls = (mode?: string) => withOnWrite(mode, async () => {
      const { spyOn } = await import('bun:test');
      const log = spyOn(console, 'log').mockImplementation(() => {});
      try { return await runCallImport(engine, folder, [], { sourceId: 'default', json: false }); } finally { log.mockRestore(); }
    });
    const stored = () => engine.executeRaw<{ id: number; compiled_truth: string }>('SELECT id, compiled_truth FROM pages WHERE source_id = $1 AND deleted_at IS NULL', ['default']);
    expect((await calls()).imported).toBe(1);
    expect((await stored())[0]!.compiled_truth).toContain(`Alice: the key is ${KEY}`);
    await reset();
    expect((await calls('redact')).imported).toBe(1);
    const hidden = await stored();
    expect(hidden[0]!.compiled_truth).not.toContain(KEY);
    await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter #- '{call_import,path}' WHERE source_id = $1`, ['default']);
    expect((await calls()).imported).toBe(0);
    expect(await stored()).toEqual(hidden);
  });
}
