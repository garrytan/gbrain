/**
 * A page that changes after the prompt hook showed it. `gbrain hook user-prompt` reads its own earlier blocks back out of
 * the Claude Code session file and leaves out what they showed. Shown means the page and its text: once somebody changes
 * the page, the session that has the old text is told, once. The hook, the socket server and the saves are the real ones,
 * in process.
 *
 * Every case also has a page that somebody else changed and that has to come back, so none passes with a slug-only list.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHook } from '../src/commands/hook.ts';
import { ensureIpcSecret, resolveSocketPath, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import { assembleTurnContext, TURN_CONTEXT_ENVELOPE } from '../src/core/context/turn-context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const LAUNCH = 'projects/example-launch', BUDGET = 'projects/sample-budget';
const CHANGED = 'changed since you read it';

for (const backend of testBackends()) {
  describe(`a page that changes after the hook showed it (${backend})`, () => {
    let engine: BrainEngine;
    let pglite: PGLiteEngine | undefined;
    let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
    let close: (() => Promise<void>) | undefined;
    let dir: string;
    let server: Server;
    let session: string[];

    beforeAll(async () => {
      if (backend === 'postgres') template = await persistencePostgresTemplate(requirePostgresTestDatabase());
      else { pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); }
    }, 120_000);
    afterAll(async () => { await template?.dispose(); await pglite?.disconnect(); });
    beforeEach(async () => {
      if (pglite) { engine = pglite; await engine.executeRaw('DELETE FROM pages'); }
      else { const c = await template!.clone(); engine = c.engine; close = c.close; }
      dir = mkdtempSync(join(tmpdir(), 'gb-changed-'));
      mkdirSync(join(dir, 'brain'));
      mkdirSync(join(dir, 'projects', 'p'), { recursive: true });
      server = (await startResolveIpcServer(resolveSocketPath(join(dir, 'brain')), {
        resolve: async () => null,
        turn_context: (req) => assembleTurnContext(engine, { sourceId: 'default', window: req.window ?? [], priorContextText: req.priorContextText }),
      }, { secret: ensureIpcSecret(join(dir, 'brain')) }))!;
      session = [];
      await save(LAUNCH, 'The launch is planned for 4 May.');
      await save(BUDGET, 'The budget is 200 credits.');
    }, 60_000);
    afterEach(async () => {
      await new Promise((done) => server.close(done));
      if (close) { await disposePersistenceConsumer(engine); await close(); close = undefined; }
      rmSync(dir, { recursive: true, force: true });
    });

    /** A real call, and its answer as the agent gets it. */
    async function call(tool: string, params: Record<string, unknown>): Promise<string> {
      const out = await dispatchToolCall(engine, tool, params, { remote: false, sourceId: 'default' });
      const text = out.content.map((c) => c.text).join('\n');
      if (out.isError) throw new Error(`${tool}: ${text}`);
      return text;
    }
    const TITLE: Record<string, string> = { [LAUNCH]: 'Example Launch', [BUDGET]: 'Sample Budget' };
    const save = (slug: string, text: string, field = '') =>
      call('put_page', { slug, content: `---\ntitle: ${TITLE[slug]}\ntype: project\n${field}---\n${text}\n`, force: true });
    const add = (...lines: object[]) => session.push(...lines.map((l) => JSON.stringify(l)));
    const said = (role: 'user' | 'assistant', content: unknown) => ({ type: role, message: { role, content } });
    const shown = (block: string) => ({ type: 'attachment', attachment: { type: 'hook_additional_context', hookEvent: 'UserPromptSubmit', content: [block] } });

    /** One prompt of the session, as Claude Code runs it: the hook's block, or '', which the session file then holds. */
    async function ask(prompt: string): Promise<string> {
      const file = join(dir, 'projects', 'p', 'session.jsonl');
      writeFileSync(file, session.map((l) => `${l}\n`).join(''));
      let out = '';
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_HOOKS: undefined, GBRAIN_HOOK_LANE: undefined, GBRAIN_SOURCE: undefined }, () => runHook(['user-prompt'], {
        stdin: JSON.stringify({ prompt, session_id: 's-1', transcript_path: file, cwd: dir }),
        write: (s) => { out += s; },
        transcriptRoot: join(dir, 'projects'), configOverride: { engine: 'pglite', database_path: join(dir, 'brain') },
        turnRule: null, disablePushBanner: true, disableTelemetry: true, userPromptDeadlineMs: 30_000, serveAnswerTimeoutMs: 30_000,
      }));
      const block: string = out ? JSON.parse(out).hookSpecificOutput.additionalContext : '';
      add(said('user', prompt), ...(block ? [shown(block)] : []), said('assistant', 'Noted.'));
      return block;
    }
    /** The line of a page in a block. */
    const line = (block: string, slug: string) => block.split('\n').find((l) => l.includes(`→ \`${slug}\``));

    test('somebody else changed it: it comes back once, marked, with the new text', async () => {
      const first = line(await ask('Where do we stand with the Example Launch?'), LAUNCH);
      expect(first).toContain('4 May');
      expect(first).not.toContain(CHANGED);

      await save(LAUNCH, 'The launch is planned for 19 May.');
      const second = line(await ask('Write the invitation to the Example Launch.'), LAUNCH);
      expect(second).toContain('19 May');
      expect(second).toContain(CHANGED);

      expect(line(await ask('Make the Example Launch text shorter.'), LAUNCH)).toBeUndefined();
    });

    test('it changes and is then set back, twice: every change comes back once', async () => {
      const texts = ['The launch is planned for 4 May.', 'The launch is planned for 19 May.'];
      await ask('Where do we stand with the Example Launch?');
      for (const text of [texts[1]!, texts[0]!, texts[1]!, texts[0]!]) {
        await save(LAUNCH, text);
        const block = line(await ask('Write the invitation to the Example Launch.'), LAUNCH);
        expect(block).toContain(text);
        expect(block).toContain(CHANGED);
        expect(line(await ask('Make the Example Launch text shorter.'), LAUNCH)).toBeUndefined();
      }
    });

    test('nothing changed, the same text was saved again, a tag was added, or the session changed it itself: it stays out', async () => {
      await ask('Where do we stand with the Example Launch?');
      expect(line(await ask('More on the Example Launch, please.'), LAUNCH)).toBeUndefined();

      await save(LAUNCH, 'The launch is planned for 4 May.');
      expect(line(await ask('What about the Example Launch?'), LAUNCH)).toBeUndefined();

      await call('add_tag', { slug: LAUNCH, tag: 'spring' });
      expect(line(await ask('And the Example Launch again?'), LAUNCH)).toBeUndefined();

      const receipt = await save(LAUNCH, 'The launch is planned for 12 May.');
      add(said('user', [{ type: 'tool_result', tool_use_id: 't-1', content: [{ type: 'text', text: receipt }] }]));
      expect(line(await ask('Is the Example Launch page right now?'), LAUNCH)).toBeUndefined();

      await save(LAUNCH, 'The launch is planned for 19 May.');
      expect(line(await ask('Write the invitation to the Example Launch.'), LAUNCH)).toContain(CHANGED);
    });

    test('a tag, but its history was pruned: nothing says that the text is the same, so it comes back once', async () => {
      await ask('Where do we stand with the Example Launch?');
      await call('add_tag', { slug: LAUNCH, tag: 'spring' });
      await engine.executeRaw('DELETE FROM page_versions');
      expect(line(await ask('And the Example Launch again?'), LAUNCH)).toContain(CHANGED);
      expect(line(await ask('More on the Example Launch, please.'), LAUNCH)).toBeUndefined();
    });

    for (const [what, hide] of [
      ['made private', () => save(LAUNCH, 'The launch is off.', 'visibility: private\n')],
      ['deleted', () => call('delete_page', { slug: LAUNCH, force: true })],
    ] as const) {
      test(`${what}: it never comes back, and nothing names it`, async () => {
        const first = await ask('Compare the Example Launch with the Sample Budget.');
        expect(line(first, LAUNCH)).toBeDefined();
        await hide();
        await save(BUDGET, 'The budget is 350 credits.');
        const second = await ask('Compare the Example Launch with the Sample Budget once more.');
        expect(line(second, BUDGET)).toContain(CHANGED);
        expect(second).not.toContain(LAUNCH);
      });
    }

    test('a block of an earlier release carries no version: its page stays out', async () => {
      add(said('user', 'Where do we stand with the Example Launch?'), shown(`${TURN_CONTEXT_ENVELOPE}\n\n## Brain pages mentioned this turn\n- **Example Launch** → \`${LAUNCH}\` — The launch is planned for 4 May. (use get_page {slug: "${LAUNCH}"} before relying on details)`));
      await ask('And the Sample Budget?');
      await save(LAUNCH, 'The launch is planned for 19 May.');
      await save(BUDGET, 'The budget is 350 credits.');
      const block = await ask('Compare the Example Launch with the Sample Budget.');
      expect(line(block, LAUNCH)).toBeUndefined();
      expect(line(block, BUDGET)).toContain(CHANGED);
    });
  });
}
