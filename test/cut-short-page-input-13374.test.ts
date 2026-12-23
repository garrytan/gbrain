/**
 * #13374: a page piped into gbrain whose sender dies partway was saved as if complete, and the retry with the whole
 * text was refused because its request_id was spent on the part.
 *
 * 1. Protects: with --expect-bytes / --expect-sha256, `put`, `capture`, `append` and `report` save nothing when the text
 *    read (stdin or --file) is not the text named, and the request_id stays usable. Without them, an idempotency_conflict
 *    names the first write's revision to its own author while the page is unchanged, and the printed command replaces it.
 * 2. Fails when: a cut text is saved despite a flag, a refused input spends its request_id, the two different writes under
 *    one request_id are accepted, the repair replaces a page someone changed, or the revision reaches anyone else.
 * 3. Real seams: the CLI as a subprocess against a brain on disk, and MCP dispatch with minted tokens. Zero model calls.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { bindMemberSource } from '../src/core/access/member-sources.ts';
import { proposeRevision } from '../src/core/access/policy.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { buildBrainTools } from '../src/core/minions/tools/brain-allowlist.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { inspectLockHolder } from '../src/core/pglite-lock.ts';
import { PAGE_MAX_BYTES } from '../src/core/page-size-policy.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { fileUploadBody, runPutFile, streamLocalCapture } from '../src/cli/commands/append.ts';
import { endsMidCharacter, takeInputExpectation } from '../src/cli/input-check.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
const WHOLE = '---\ntitle: Cut Example\ntype: note\n---\n\n' + Array.from({ length: 200 }, (_, i) => `Line ${i} of the complete text.\n`).join('') + 'The last line.\n';
const PART = WHOLE.slice(0, 2000);
const BYTES = ['--expect-bytes', String(Buffer.byteLength(WHOLE))];
const HASH = ['--expect-sha256', createHash('sha256').update(WHOLE).digest('hex')];

describe('the input flags and the cut-character check', () => {
  test('both value spellings are taken before a bare --, and spaces around a wc -c count are accepted', () => {
    expect(takeInputExpectation(['a', '--expect-bytes', '   12', `--expect-sha256=${'A'.repeat(64)}`, 'b', '--', '--expect-bytes', '1']))
      .toEqual({ expect: { bytes: 12, sha256: 'a'.repeat(64) }, rest: ['a', 'b', '--', '--expect-bytes', '1'] });
    expect(takeInputExpectation(['a'])).toEqual({ expect: null, rest: ['a'] });
    for (const bad of [['--expect-bytes'], ['--expect-bytes', '-1'], ['--expect-bytes', '1.5'], ['--expect-bytes='], ['--expect-sha256', 'abc']]) expect(() => takeInputExpectation(bad)).toThrow();
  });

  test('only UTF-8 text that stops inside a character is one', () => {
    const cut = (text: string, bytes: number) => endsMidCharacter(Buffer.from(text).subarray(0, -bytes));
    expect([cut('é and é', 1), cut('é and €', 1), cut('é and €', 2), cut('é and 😀', 1), cut('é and 😀', 3)]).toEqual([true, true, true, true, true]);
    expect([cut('é and é', 2), endsMidCharacter(Buffer.from('é and é')), endsMidCharacter(Buffer.from('plain')), endsMidCharacter(Buffer.alloc(0))]).toEqual([false, false, false, false]);
    const other = { 'Latin-1': [...Buffer.from('un café noir, café', 'latin1')], 'UTF-16': [...Buffer.from('café', 'utf16le')], 'Shift-JIS': [0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea], 'one accent, at the end': [...Buffer.from('a café', 'latin1')] };
    expect(Object.fromEntries(Object.entries(other).map(([name, bytes]) => [name, endsMidCharacter(Uint8Array.from(bytes))]))).toEqual({ 'Latin-1': false, 'UTF-16': false, 'Shift-JIS': false, 'one accent, at the end': false });
  });
});

test('a file for an upload session is refused before the session starts when it is not UTF-8 text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-13374-upload-'));
  try {
    writeFileSync(join(dir, 'cut.md'), Buffer.from('A café, then a café').subarray(0, -1));
    writeFileSync(join(dir, 'whole.md'), WHOLE);
    await expect(fileUploadBody(join(dir, 'cut.md'))).rejects.toThrow('not valid UTF-8');
    expect(await fileUploadBody(join(dir, 'whole.md'))).toMatchObject({ bytes: Buffer.byteLength(WHOLE), sha256: HASH[1] });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const kind of testBackends()) {
  describe(`a page cut short on its way in (${kind})`, () => {
    let home: string;
    let engine: BrainEngine | undefined;
    let close = async () => {};

    async function shell(command: string[], stdin: string | Uint8Array = '') {
      const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', NO_COLOR: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_TEST_BACKEND: undefined };
      const proc = Bun.spawn(command, { cwd: home, env, stdin: new Blob([stdin as string]), stdout: 'pipe', stderr: 'pipe' });
      const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      return { exit, stdout, stderr };
    }
    const gbrain = (args: string[], stdin?: string | Uint8Array) => shell([process.execPath, '--no-env-file', CLI, ...args], stdin);
    const stored = async (slug: string) => {
      const got = await gbrain(['get', slug, '--include-content', '--json']);
      return got.exit === 0 ? JSON.parse(got.stdout) as { revision: string; compiled_truth?: string; content?: string } : null;
    };
    const holdsLastLine = async (slug: string) => JSON.stringify(await stored(slug)).includes('The last line.');

    beforeAll(async () => {
      home = mkdtempSync(join(tmpdir(), 'gbrain-13374-'));
      mkdirSync(join(home, 'bin'));
      writeFileSync(join(home, 'bin', 'gbrain'), `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${CLI}" "$@"\n`);
      chmodSync(join(home, 'bin', 'gbrain'), 0o755);
      writeFileSync(join(home, 'whole.md'), WHOLE);
      writeFileSync(join(home, 'part.md'), PART);
      let where = ['--pglite'];
      if (kind === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        ({ engine, close } = pg);
        where = ['--url', pg.databaseUrl];
      }
      const init = await gbrain(['init', ...where, '--no-embedding', '--non-interactive', '--json']);
      expect({ exit: init.exit, failure: init.exit ? init.stderr : '' }).toEqual({ exit: 0, failure: '' });
    }, 240_000);
    afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); }, 60_000);

    for (const command of ['put', 'capture', 'append']) {
      for (const from of ['stdin', '--file']) {
        test(`${command} from ${from}: a named text that arrives cut saves nothing, and the same request_id takes the whole text`, async () => {
          const slug = `notes/${command}-${from.replace(/-/g, '')}`;
          if (command === 'append') expect((await gbrain(['put', slug], 'The page before.\n')).exit).toBe(0);
          const before = await stored(slug);
          const send = (whole: boolean, flags: string[], id: string) => gbrain([command, ...(command === 'capture' ? ['--slug', slug, ...(from === 'stdin' ? ['--stdin'] : [])] : [slug]),
            ...(from === 'stdin' ? [] : ['--file', whole ? 'whole.md' : 'part.md']), '--json', '--request-id', id, ...flags], from === 'stdin' ? (whole ? WHOLE : PART) : '');
          const id = randomUUID();
          for (const flags of [BYTES, HASH]) {
            const cut = await send(false, flags, id);
            expect({ exit: cut.exit, code: JSON.parse(cut.stdout).code }).toEqual({ exit: 2, code: 'input_mismatch' });
            expect(await stored(slug)).toEqual(before);
          }
          expect((await gbrain(['write-request', '--json', '--', id])).exit).not.toBe(0);
          const whole = await send(true, [...BYTES, ...HASH], id);
          expect({ exit: whole.exit, failure: whole.exit ? whole.stdout + whole.stderr : '' }).toEqual({ exit: 0, failure: '' });
          expect(await holdsLastLine(slug)).toBe(true);
        }, 120_000);
      }
    }

    test('report writes no file from a named text that arrives cut', async () => {
      const args = ['report', '--type', 'cut-check', '--dir', 'reports-here', ...BYTES];
      mkdirSync(join(home, 'reports-here'));
      expect((await gbrain(args, PART)).exit).toBe(2);
      expect(readdirSync(join(home, 'reports-here'))).toEqual([]);
      expect((await gbrain(args, WHOLE)).exit).toBe(0);
      expect(readdirSync(join(home, 'reports-here', 'reports', 'cut-check'))).toHaveLength(1);
    }, 60_000);

    test('a sender that sent nothing is a mismatch, and the flags are refused for text passed as an argument', async () => {
      expect(JSON.parse((await gbrain(['put', 'notes/nothing', '--json', ...BYTES])).stdout).code).toBe('input_mismatch');
      for (const args of [['put', 'notes/inline', '--content', WHOLE], ['capture', 'a thought'], ['report', '--type', 'inline', '--content', 'text']]) {
        const refused = await gbrain([...args, ...BYTES]);
        expect({ args: args[0], exit: refused.exit, says: refused.stderr.includes('text passed as an argument') }).toEqual({ args: args[0], exit: 2, says: true });
      }
      expect(await stored('notes/inline')).toBeNull();
    }, 60_000);

    test('text that stops inside a character is refused by put and capture; another encoding is saved as before', async () => {
      const bytes = Buffer.from('A café, then a café');
      for (const args of [['put', 'notes/mid'], ['capture', '--stdin', '--slug', 'notes/mid']]) {
        const cut = await gbrain([...args, '--json'], bytes.subarray(0, -1));
        expect({ exit: cut.exit, code: JSON.parse(cut.stdout).code }).toEqual({ exit: 2, code: 'input_mismatch' });
      }
      expect(await stored('notes/mid')).toBeNull();
      expect((await gbrain(['put', 'notes/latin'], Buffer.from('Un café noir et un café', 'latin1'))).exit).toBe(0);
    }, 60_000);

    test('the check covers the bytes that are saved: no second text beside a checked file, no pipe behind --file, no converted part', async () => {
      const refused = async (args: string[], stdin = '') => {
        const got = await gbrain([...args, '--json'], stdin);
        return { exit: got.exit, code: JSON.parse(got.stdout).code };
      };
      writeFileSync(join(home, 'empty.md'), '');
      writeFileSync(join(home, 'part.csv'), 'name,role\nAlice Example,eng');
      expect(await refused(['put', 'notes/bytes', '--file', 'whole.md', ...BYTES, '--content=another text'])).toEqual({ exit: 2, code: 'invalid_params' });
      expect((await gbrain(['put', 'notes/empty', '--file', 'empty.md', '--expect-bytes', '0'], 'text nobody checked')).exit).toBe(0);
      expect(JSON.stringify(await stored('notes/empty'))).not.toContain('text nobody checked');
      // A Blob on stdin reaches the command as a regular file, so a real pipe comes from the shell.
      const piped = await shell(['sh', '-c', `cat part.md | gbrain capture --slug notes/bytes --file /dev/stdin ${BYTES.join(' ')} --json`]);
      expect({ exit: piped.exit, code: JSON.parse(piped.stdout).code }).toEqual({ exit: 2, code: 'input_mismatch' });
      expect(await refused(['capture', '--slug', 'notes/bytes', '--file', 'part.csv', ...BYTES])).toEqual({ exit: 2, code: 'input_mismatch' });
      expect(await stored('notes/bytes')).toBeNull();
      expect((await gbrain(['report', '--help'])).stdout).toContain('--expect-sha256');
    }, 90_000);

    for (const command of ['put', 'capture']) {
      test(`${command}: the command a spent request_id prints replaces the cut page, once, and never a page changed since`, async () => {
        const slug = `notes/repair-${command}`;
        const base = command === 'put' ? ['put', slug, '--content-origin', 'tool_output', `--reason=- the sender's first try`] : ['capture', '--stdin', '--slug', slug, '--type', 'concept'];
        const id = randomUUID();
        const send = (text: string) => gbrain([...base, '--request-id', id], text);
        expect((await send(PART)).exit).toBe(0);
        const first = (await stored(slug))!.revision;
        const conflict = await send(WHOLE);
        expect(conflict.exit).toBe(1);
        expect((await stored(slug))!.revision).toBe(first);
        const printed = new RegExp(`gbrain ${command} .*--expected-revision ${first}.*`).exec(conflict.stderr)?.[0];
        expect(printed).toBeDefined();
        expect(printed).toContain('--source default');
        if (command === 'put') expect(printed).toContain('--content-origin tool_output');

        const repaired = await shell(['bash', '-c', printed!], WHOLE);
        expect({ exit: repaired.exit, failure: repaired.exit ? repaired.stdout + repaired.stderr : '' }).toEqual({ exit: 0, failure: '' });
        expect(await holdsLastLine(slug)).toBe(true);

        const current = (await stored(slug))!.revision;
        expect((await shell(['bash', '-c', printed!], 'A different text.\n')).exit).not.toBe(0);
        expect((await stored(slug))!.revision).toBe(current);
        const later = await send(WHOLE);
        expect({ exit: later.exit, code: later.stderr.includes('idempotency_conflict'), names: later.stderr.includes('--expected-revision') }).toEqual({ exit: 1, code: true, names: false });
      }, 120_000);
    }
  });

  describe(`who is told the first write's revision (${kind})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let auth: AuthInfo;
    let verify: (token: string) => Promise<AuthInfo>;
    const TODAY = 'A request_id is reused only to retry the same write. Send this write again with a new request_id or without one; the earlier write keeps its receipt.';
    const put = async (slug: string, content: string, request_id: string, who: string, over: Partial<AuthInfo> = {}) => {
      const res = await dispatchToolCall(engine, 'put_page', { slug, content, request_id }, { remote: true, transport: 'http', auth: { ...auth, ...over }, sourceId: 'default', takesHoldersAllowList: ['world'], onBehalfOf: { header: who } });
      return JSON.parse(res.content[0]!.text!) as Record<string, any>;
    };
    const page = (text: string) => `---\ntype: note\ntitle: Shared\n---\n# Shared\n\n${text}\n`;

    beforeAll(async () => {
      configureGateway({ env: {} } as never);
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else { const lite = new PGLiteEngine(); await lite.connect({ engine: 'pglite' } as never); await lite.initSchema(); engine = lite; close = () => lite.disconnect(); }
      for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
      const minted = await mintLegacyToken(engine, { name: 'shared-bot', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
      await bindCredential(engine, { kind: 'token', id: minted.id }, { mayActFor: ['member:alice-example', 'member:bob-example'] });
      const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: fn => engine.transaction(tx => fn(sqlQueryForEngine(tx))) });
      verify = async token => await provider.verifyAccessToken(token) as unknown as AuthInfo;
      auth = await verify(minted.token);
    }, 240_000);
    afterAll(async () => { resetGateway(); await disposePersistenceConsumer(engine); await close(); }, 60_000);

    test('its author is, over MCP, in the suggestion and in detail; the read-only fix is unchanged', async () => {
      const id = randomUUID();
      const first = await put('notes/shared', page('Part'), id, 'alice-example');
      expect(first.state).toBe('committed');
      const again = await put('notes/shared', page('Part and the rest'), id, 'alice-example');
      expect(again).toMatchObject({ code: 'idempotency_conflict', detail: `first_write_revision=${first.revision}`, message: 'This request_id was used for a different write; send a new one or omit it.', fix: { mcp: { tool: 'get_write_request' } } });
      expect(again.suggestion).toContain(`expected_revision ${first.revision}`);
      expect(again.suggestion).toContain(`Otherwise: ${TODAY}`);
    }, 60_000);

    test('another person on the same login, a client that may not read pages or a page at this trust tier, and an author who lost the page are not', async () => {
      const id = randomUUID();
      const first = await put('locked/plan', page('Part'), id, 'alice-example');
      expect(first.state).toBe('committed');
      const told = async (who: string, over?: Partial<AuthInfo>) => JSON.stringify(await put('locked/plan', page('Part and the rest'), id, who, over));
      const other = await put('locked/plan', page('Part and the rest'), id, 'bob-example');
      expect(other).toMatchObject({ code: 'idempotency_conflict', suggestion: expect.stringMatching(/^A request_id is reused/) });
      expect(JSON.stringify(other)).not.toContain(first.revision);
      expect(await told('alice-example', { allowedOperations: ['put_page'] })).not.toContain(first.revision);
      expect(await told('alice-example', { minTrust: 'operator_curated' })).not.toContain(first.revision);
      expect(await told('alice-example')).toContain(first.revision);
      await proposeRevision(engine, 'default', [{ id: 'locked', prefix: 'locked/', readable_by: ['member:bob-example'] }], { origin: 'cli', store: 'database' });
      expect(await told('alice-example')).not.toContain(first.revision);
    }, 60_000);

    test('a caller whose own get_page is refused is not: an unbound connection, a source now personal to someone else, a job', async () => {
      type Call = Parameters<typeof dispatchToolCall>[3];
      const unbound: Call = { remote: true, transport: 'http', auth: await verify((await mintLegacyToken(engine, { name: 'unbound-bot', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] })).token), sourceId: 'default', takesHoldersAllowList: ['world'] };
      const member: Call = { remote: true, transport: 'stdio', stdioMember: 'alice-example', sourceId: 'side', localFederatedSourceIds: ['side', 'default'] };
      const call = async (op: string, params: Record<string, unknown>, opts: Call) => (await dispatchToolCall(engine, op, params, opts)).content[0]!.text!;
      await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('side', 'side')");
      const nothing = async () => {};
      const cases: Array<{ slug: string; write: Call; between?: () => Promise<unknown> }> = [
        { slug: 'notes/unbound', write: unbound },
        { slug: 'notes/side', write: member, between: () => bindMemberSource(engine, 'bob-example', 'side') },
      ];
      for (const { slug, write, between = nothing } of cases) {
        const request_id = randomUUID();
        const first = JSON.parse(await call('put_page', { slug, content: page('Part'), request_id }, write));
        expect({ slug, state: first.state }).toEqual({ slug, state: 'committed' });
        if (write !== unbound) expect(await call('put_page', { slug, content: page('Part and the rest'), request_id }, write)).toContain(first.revision);
        await between();
        const read = JSON.parse(await call('get_page', { slug }, write));
        expect({ slug, refused: typeof read.error === 'string' }).toEqual({ slug, refused: true });
        const again = await call('put_page', { slug, content: page('Part and the rest'), request_id }, write);
        expect(JSON.parse(again).code).toBe('idempotency_conflict');
        expect(again).not.toContain(first.revision);
      }
      const [tool] = buildBrainTools({ subagentId: 9, engine, config: { engine: 'pglite' } as never, sourceId: 'default', allowedNames: new Set(['put_page']) });
      const run = async (content: string, request_id: string) => tool!.execute({ slug: 'wiki/agents/9/part', content: page(content), request_id }, { engine, jobId: 9, remote: true } as never);
      const request_id = randomUUID();
      const first = await run('Part', request_id) as { revision: string };
      expect(first.revision).toBeTruthy();
      await expect(run('Part and the rest', request_id)).rejects.toMatchObject({ code: 'idempotency_conflict', suggestion: expect.stringMatching(/^A request_id is reused/) });
    }, 120_000);

    test('a streamed file that changes before the reader starts is refused by put and capture', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-13374-swap-'));
      const file = join(dir, 'big.md');
      const text = '# Big\n\n' + 'A line of the big page.\n'.repeat(Math.ceil(PAGE_MAX_BYTES / 24) + 10);
      const flags = { bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') };
      const swapped = async () => { writeFileSync(file, text.slice(0, PAGE_MAX_BYTES + 10)); return engine; };
      const priorExitCode = process.exitCode;
      const disconnect = engine.disconnect;
      engine.disconnect = async () => {}; // put closes the engine it was given; this one is read below
      try {
        await withEnv({ GBRAIN_HOME: dir, HOME: dir }, async () => {
          writeFileSync(file, text);
          _resetCliExitVerdictForTests();
          expect(await runPutFile({ name: 'put_page' }, ['notes/swap-put', '--file', file], { parse: () => ({ slug: 'notes/swap-put', source: 'default' }), connect: swapped, format: () => '', expect: flags })).toBe(true);
          expect(currentExitCode()).toBe(2);
          writeFileSync(file, text);
          await expect(streamLocalCapture(file, { slug: 'notes/swap-capture', source: 'default', expect: flags }, swapped)).rejects.toMatchObject({ code: 'input_mismatch' });
        });
        for (const slug of ['notes/swap-put', 'notes/swap-capture']) expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
      } finally {
        engine.disconnect = disconnect;
        _resetCliExitVerdictForTests();
        process.exitCode = priorExitCode ?? 0;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);

    test('a streamed file replaced by one of the same size and time is refused: the check covers the bytes and the head that are saved', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-13374-same-size-'));
      const file = join(dir, 'big.md');
      const text = (head: string, line: string) => `# ${head}\n\n` + Array.from({ length: Math.ceil(PAGE_MAX_BYTES / 40) }, (_, i) => `${line} ${String(i).padStart(7, '0')} of the text of the big page.\n`).join('');
      const whole = text('Big one', 'A line'), other = text('Big two', 'B line');
      const flags = { bytes: Buffer.byteLength(whole), sha256: createHash('sha256').update(whole).digest('hex') };
      expect(Buffer.byteLength(other)).toBe(flags.bytes);
      const write = (content: string) => { writeFileSync(file, content); utimesSync(file, 1_700_000_000, 1_700_000_000); };
      const priorExitCode = process.exitCode;
      const { disconnect, readPageSnapshot } = engine;
      engine.disconnect = async () => {}; // put closes the engine it was given; this one is read below
      let replacement: string | undefined;
      // The last read before the reader opens the file.
      engine.readPageSnapshot = async (...args) => { if (replacement !== undefined) write(replacement); replacement = undefined; return readPageSnapshot.apply(engine, args); };
      try {
        await withEnv({ GBRAIN_HOME: dir, HOME: dir }, async () => {
          write(whole); replacement = other;
          _resetCliExitVerdictForTests();
          expect(await runPutFile({ name: 'put_page' }, ['notes/same-put', '--file', file], { parse: () => ({ slug: 'notes/same-put', source: 'default' }), connect: async () => engine, format: () => '', expect: flags })).toBe(true);
          expect({ exit: currentExitCode(), replaced: replacement === undefined }).toEqual({ exit: 2, replaced: true });
          // capture reads the head first: another file's head must not be saved on top of the body the caller named.
          write(other);
          await expect(streamLocalCapture(file, { slug: 'notes/same-capture', source: 'default', expect: flags }, async () => { write(whole); return engine; })).rejects.toMatchObject({ code: 'input_mismatch' });
          write(whole);
// The text the caller named passes the check; a capture this large then stops at the write gate, after it.
          await expect(streamLocalCapture(file, { slug: 'notes/same-whole', source: 'default', expect: flags }, async () => engine)).rejects.toThrow('the write gate scans the whole body');
        });
        for (const slug of ['notes/same-put', 'notes/same-capture']) expect(await engine.readPageSnapshot(slug, { sourceId: 'default', includeDeleted: true })).toBeNull();
      } finally {
        Object.assign(engine, { disconnect, readPageSnapshot });
        _resetCliExitVerdictForTests();
        process.exitCode = priorExitCode ?? 0;
        rmSync(dir, { recursive: true, force: true });
      }
    }, 180_000);
  });
}

test('with gbrain serve holding a mounted brain, the printed command names that brain and never writes to the host brain', async () => {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-13374-mount-'));
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, GBRAIN_HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, GBRAIN_SKIP_STARTUP_HOOKS: '1', GBRAIN_SWEEP: '0', NO_COLOR: '1',
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_TEST_BACKEND: undefined, GBRAIN_BRAIN_ID: undefined, GBRAIN_MOUNTS_PATH: undefined };
  const run = async (command: string[], stdin = '') => {
    const proc = Bun.spawn(command, { cwd: home, env, stdin: new Blob([stdin]), stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { exit, stdout, stderr };
  };
  const gbrain = (args: string[], stdin?: string) => run([process.execPath, '--no-env-file', CLI, ...args], stdin);
  const init = ['init', '--pglite', '--no-embedding', '--non-interactive', '--json'];
  const database_path = join(home, 'mounted-db');
  let serve: ReturnType<typeof Bun.spawn> | undefined;
  try {
    mkdirSync(join(home, 'bin'));
    mkdirSync(join(home, 'mounted'));
    writeFileSync(join(home, 'bin', 'gbrain'), `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${CLI}" "$@"\n`);
    chmodSync(join(home, 'bin', 'gbrain'), 0o755);
    // Both brains belong to this machine: the first becomes the mount, the second the host brain.
    for (const args of [[...init, '--path', database_path], ['mounts', 'add', 'mounted-example', '--path', join(home, 'mounted'), '--engine', 'pglite', '--db-path', database_path], [...init, '--force', '--path', join(home, 'host-db')]]) {
      const done = await gbrain(args);
      expect({ exit: done.exit, failure: done.exit ? done.stdout + done.stderr : '' }).toEqual({ exit: 0, failure: '' });
    }
    serve = Bun.spawn([process.execPath, '--no-env-file', CLI, 'serve', '--brain', 'mounted-example'], { cwd: home, env, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
    const deadline = Date.now() + 60_000;
    while (!inspectLockHolder(database_path).held && Date.now() < deadline) await Bun.sleep(100);

    for (const command of ['put', 'capture']) {
      const slug = `notes/mounted-${command}`;
      const args = [...(command === 'put' ? ['put', slug] : ['capture', '--stdin', '--slug', slug]), '--brain', 'mounted-example', '--request-id', randomUUID()];
      const first = await gbrain(args, PART);
      expect({ exit: first.exit, failure: first.exit ? first.stdout + first.stderr : '' }).toEqual({ exit: 0, failure: '' });
      const conflict = await gbrain(args, WHOLE);
      const printed = new RegExp(`gbrain ${command} .*--expected-revision .*`).exec(conflict.stderr)?.[0];
      expect(printed).toContain('--brain mounted-example');
      expect(inspectLockHolder(database_path).pid).toBe(serve.pid);
      const repaired = await run(['bash', '-c', printed!], WHOLE);
      expect({ exit: repaired.exit, failure: repaired.exit ? repaired.stdout + repaired.stderr : '' }).toEqual({ exit: 0, failure: '' });
      expect((await gbrain(['get', slug, '--brain', 'mounted-example', '--include-content', '--json'])).stdout).toContain('The last line.');
      expect((await gbrain(['get', slug, '--json'])).exit).not.toBe(0);
    }
  } finally {
    serve?.kill();
    await serve?.exited;
    rmSync(home, { recursive: true, force: true });
  }
}, 300_000);
