/**
 * gbrain's per-turn context must not cost Claude its earlier thinking on OpenClaw.
 *
 * Protects: a thinking block stays valid only while everything before it stays the same,
 * so the plugin may add text to a chat but not move or change what it added before. Text
 * the brain no longer shows (private, purged, withdrawn) is the one exception: it leaves
 * the next request, with the thinking that followed it.
 * Regression it catches: the pointer text sat at the end of every request (or in the
 * system prompt), so each new question lost all earlier thinking.
 * Seams: `Chat` stands in for OpenClaw's embedded runner and for Anthropic's prefix check.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pluginEntry from '../src/openclaw-context-engine.ts';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { KeptTurnStore } from '../src/core/context/kept-turns.ts';
import { createOpenClawCoreLane, refreshCoreFromEngine, type CoreRefresh } from '../src/core/context/openclaw-core.ts';
import { resolveEntitiesToPointers } from '../src/core/context/retrieval-reflex.ts';
import { disposeReflex, type ResolveEntitiesFn } from '../src/core/context/reflex.ts';
import { bumpWithdrawalVersion } from '../src/core/context/withdrawal-version.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withLocalScope } from '../src/core/engine-scope.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveSocketPathForConfig, startResolveIpcServer } from '../src/core/context/resolve-ipc.ts';
import { bindResolveIpcForServe } from '../src/mcp/resolve-ipc-binding.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Block = { type: string; text?: string; thinking?: string; thinkingSignature?: string; id?: string };
type Msg = { role: string; content: string | Block[]; [k: string]: unknown };

const ALICE = 'people/alice-example', WIDGET = 'companies/widget-co-example', DEEP = 'notes/v1.2_örtliche-notiz';
const PAGES: Record<string, { type: string; title: string; body: string }> = {
  [ALICE]: { type: 'person', title: 'Alice Example', body: 'Alice Example keeps a kiln budget of 4200 crowns.' },
  [WIDGET]: { type: 'company', title: 'Widget Co', body: 'Widget Co fires 36 tiles per batch.' },
  [DEEP]: { type: 'note', title: 'Glazing Handbook', body: 'Glazing Handbook lists nine glazes.' },
};
const sha = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 16);
const blocks = (c: Msg['content']): Block[] => (typeof c === 'string' ? [{ type: 'text', text: c }] : c);
const textOf = (messages: Msg[]) => messages.flatMap((m) => blocks(m.content)).map((b) => b.text ?? b.thinking ?? '').join('\n');

/** Every thinking block's expected signature: a digest of the system prompt and all non-thinking content before it. */
function checkPrefixes(system: string, messages: Msg[]): { digest: string; lost: number } {
  let digest = sha(system), lost = 0;
  for (const m of messages) for (const b of blocks(m.content)) {
    if (b.type === 'thinking') { if (b.thinkingSignature !== digest) lost++; } else digest = sha(digest + m.role + JSON.stringify(b));
  }
  return { digest, lost };
}

type Engine = { assemble(p: Record<string, unknown>): Promise<{ messages: Msg[]; systemPromptAddition?: string; estimatedTokens: number }> };
type Hook = (event: unknown, ctx: unknown) => { payload?: { system: Block[]; messages: Msg[] } } | undefined;

class Chat {
  history: Msg[] = [];
  requests: Array<{ system: string; messages: Msg[]; lost: number }> = [];
  model = 'claude-opus-5-6';
  constructor(private engine: Engine, private hook?: Hook, private sessionId = 'chat-1') {}

  private assemble(messages: Msg[], prompt: string) {
    return this.engine.assemble({
      sessionId: this.sessionId, sessionKey: 'agent:main:main', messages: structuredClone(messages), prompt, availableTools: new Set(['get_page']), tokenBudget: 180_000, model: this.model,
      runtimeSettings: { executionHost: { id: 'openclaw-embedded' }, model: { requested: this.model, resolved: this.model, provider: 'anthropic' } },
      runtimeContext: { transcriptStorage: { kind: 'sqlite' } },
    });
  }

  /** One question with one tool call: OpenClaw assembles before the question, then again on every step with its last view. */
  async ask(prompt: string, tools = 1): Promise<void> {
    const n = this.requests.length;
    let view = await this.assemble(this.history, prompt);
    const turn: Msg[] = [{ role: 'user', content: prompt }];
    for (let step = 0; step <= tools; step++) {
      if (step) view = await this.assemble(view.messages, prompt);
      let request = { system: [{ type: 'text', text: `Base prompt.\n${view.systemPromptAddition ?? ''}` }] as Block[], messages: structuredClone([...view.messages, ...turn]) };
      request = (this.hook?.({ runtime: 'embedded', requestKind: 'turn', provider: 'anthropic', model: this.model, payload: { model: this.model, ...request }, messages: [] }, { runId: `run-${n}`, sessionId: this.sessionId, sessionKey: 'agent:main:main' })?.payload as typeof request) ?? request;
      const { digest, lost } = checkPrefixes(textOf([{ role: 'system', content: request.system }]), request.messages);
      this.requests.push({ system: request.system.map((b) => b.text).join('\n'), messages: request.messages, lost });
      const thinking = { type: 'thinking', thinking: `thought ${this.requests.length}`, thinkingSignature: digest };
      if (step < tools) turn.push({ role: 'assistant', content: [thinking, { type: 'toolCall', id: `call-${n}-${step}` }] }, { role: 'toolResult', toolCallId: `call-${n}-${step}`, content: [{ type: 'text', text: 'done' }] });
      else turn.push({ role: 'assistant', content: [thinking, { type: 'text', text: 'Answered.' }] });
    }
    this.history.push(...turn);
  }

  get last() { return this.requests[this.requests.length - 1]!; }
  get lost() { return this.requests.map((r) => r.lost); }
  /** How often a page's pointer line is in the last request, and which question follows it. */
  pointers(slug: string): string[] {
    const m = this.last.messages;
    return m.flatMap((x, i) => blocks(x.content).filter((b) => b.text?.includes(`→ \`${slug}\``)).map(() => textOf(m.slice(i + 1, i + 2))));
  }
}

const brains: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined, postgresUrl = '';
let ws = '', home = '';

async function writePage(brain: BrainEngine, slug: string, over: { body?: string; frontmatter?: Record<string, unknown> } = {}) {
  const p = PAGES[slug]!;
  await asOwner(brain, async (tx) => {
    await importFromContent(tx, slug, serializeMarkdown(over.frontmatter ?? {}, `# ${p.title}\n\n${over.body ?? p.body}`, '', { type: p.type as never, title: p.title, tags: [] }), { noEmbed: true, forceRechunk: true });
  });
}
const tasks = (t: string) => writeFileSync(join(ws, 'ops/tasks.md'), `## Today\n- [ ] ${t}\n`);

beforeAll(async () => {
  if (testBackends().includes('pglite')) { const e = new PGLiteEngine(); await e.connect({}); await e.initSchema(); brains.push(e); }
  if (testBackends().includes('postgres')) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); brains.push(pg.engine); closePostgres = pg.close; postgresUrl = pg.databaseUrl; }
  ws = mkdtempSync(join(tmpdir(), 'gbrain-keep-')); home = mkdtempSync(join(tmpdir(), 'gbrain-keep-home-'));
  mkdirSync(join(ws, 'memory')); mkdirSync(join(ws, 'ops'));
  writeFileSync(join(ws, 'memory/heartbeat-state.json'), JSON.stringify({ homeLocation: { city: 'Austin', timezone: 'America/Chicago' } }));
}, 180_000);
afterAll(async () => {
  for (const b of brains) if (b.kind === 'pglite') await b.disconnect();
  await closePostgres?.();
  rmSync(ws, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => { tasks('Order glaze'); for (const b of brains) for (const slug of Object.keys(PAGES)) await writePage(b, slug); });

const inBrains = (fn: (brain: BrainEngine) => Promise<void>) => () => withEnv({ GBRAIN_HOME: home }, async () => { for (const b of brains) await fn(b); });
const BUDGET = 'What is the budget of Alice Example?';
const asking = (engine: Engine, over: Record<string, unknown> = {}) => (messages: Msg[], prompt: string) => engine.assemble({
  sessionId: 's', sessionKey: 'agent:main:main', messages: structuredClone(messages), prompt, runtimeSettings: { executionHost: { id: 'openclaw-embedded' }, model: { resolved: 'claude-opus-5-6' } }, runtimeContext: { transcriptStorage: { kind: 'sqlite' } }, ...over,
});
const resolver = (brain: BrainEngine): ResolveEntitiesFn => (c, o) => resolveEntitiesToPointers(brain, 'default', c, o);

/** gbrain's own plugin, registered the way OpenClaw does it. */
function plugin(brain: BrainEngine, hooks: Record<string, boolean>, resolveEntities: ResolveEntitiesFn | null = resolver(brain)) {
  const on: Record<string, Hook> = {}, warnings: string[] = [];
  let factory!: (ctx: unknown) => Engine;
  pluginEntry.register({
    pluginConfig: { workspaceDir: ws, contextFolding: false } as never,
    config: { plugins: { entries: { 'gbrain-context-engine': { enabled: true, hooks } } } },
    registerContextEngine: (_id, f) => { factory = f as never; }, on: (name, h) => { on[name] = h as Hook; }, logger: { warn: (m) => { warnings.push(m); } },
  });
  return { engine: factory({ workspaceDir: ws, ...(resolveEntities ? { resolveEntities } : {}) }), hook: on.before_model_request, warnings };
}
const GRANTED = { allowModelRequest: true, allowConversationAccess: true };
const chatWith = (brain: BrainEngine, hooks: Record<string, boolean> = GRANTED, resolve?: ResolveEntitiesFn | null) => {
  const p = plugin(brain, hooks, resolve);
  return Object.assign(new Chat(p.engine, p.hook), { warnings: p.warnings });
};

describe('Claude keeps its thinking', () => {
  for (const [name, hooks] of [['with the request hook', GRANTED], ['without any hook permission', {}]] as const) {
    test(`${name}: nothing is lost over questions, tool calls and a changed Live Context`, inBrains(async (brain) => {
      const chat = chatWith(brain, hooks);
      await chat.ask('How many tiles does Widget Co fire?');
      tasks('Call the kiln shop');
      await chat.ask('And what is the budget of Alice Example?', 2);
      tasks('Order glaze');
      await chat.ask('Compare Alice Example with Widget Co.');
      expect(chat.lost).toEqual([0, 0, 0, 0, 0, 0, 0]);
      expect(chat.pointers(WIDGET)).toEqual(['How many tiles does Widget Co fire?']);
      expect(chat.pointers(ALICE)).toEqual(['And what is the budget of Alice Example?']);
      expect(chat.last.system).not.toMatch(/Live Context|alice-example|widget-co/);
      const sent = textOf(chat.last.messages);
      expect(sent.indexOf('Call the kiln shop')).toBeGreaterThan(sent.indexOf('Order glaze'));
      expect(sent.split('Order glaze')).toHaveLength(3);
      expect(chat.history.some((m) => textOf([m]).includes('gbrain_turn_context'))).toBe(false);
    }));
  }

  test('an edited page keeps its older pointer and is pointed to again with the new text', inBrains(async (brain) => {
    const chat = new Chat(withCore(brain, { text: 'Core.', identity: 'v2/gen=1' }));
    await chat.ask('What is the budget of Alice Example?');
    await writePage(brain, ALICE, { body: 'Alice Example keeps a kiln budget of 5000 crowns.' });
    await chat.ask('Is Alice Example still on budget?');
    expect(chat.lost).toEqual([0, 0, 0, 0]);
    expect(chat.pointers(ALICE)).toHaveLength(2);
    expect(textOf(chat.last.messages).indexOf('5000 crowns')).toBeGreaterThan(textOf(chat.last.messages).indexOf('4200 crowns'));
  }));

  test('a person shown by full name stays when a later question uses only the last name', inBrains(async (brain) => {
    const chat = chatWith(brain);
    await chat.ask('What is the budget of Alice Example?');
    await chat.ask('Does Example pay on time?');
    await chat.ask('Thanks, what next?');
    expect(chat.lost).toEqual([0, 0, 0, 0, 0, 0]);
    expect(chat.pointers(ALICE)).toHaveLength(1);
    expect(chat.warnings).toEqual([]);
  }));

  test('other models get the same requests as before', inBrains(async (brain) => {
    for (const model of ['gemini-4-neon', 'gpt-6.3-astra']) {
      const chat = chatWith(brain, {});
      chat.model = model;
      await chat.ask('How many tiles does Widget Co fire?');
      expect(chat.last.system).toContain('Live Context');
      expect(chat.last.system).toContain(WIDGET);
      expect(textOf(chat.last.messages)).not.toContain('gbrain_turn_context');
    }
  }));

  test('a shortened history starts over instead of putting text in the wrong place', inBrains(async (brain) => {
    const chat = chatWith(brain);
    await chat.ask('How many tiles does Widget Co fire?');
    await chat.ask('What is the budget of Alice Example?');
    chat.history = [{ role: 'user', content: 'Summary of the earlier chat.' }, ...chat.history.slice(-2)];
    await chat.ask('Does Alice Example know Widget Co?');
    expect(chat.pointers(WIDGET)).toEqual(['Does Alice Example know Widget Co?']);
    expect(chat.pointers(ALICE)).toEqual(['Does Alice Example know Widget Co?']);
  }));
});

describe('text the brain no longer shows leaves the chat', () => {
  const gone: Array<[string, (b: BrainEngine) => Promise<unknown>]> = [
    ['made private', (b) => writePage(b, ALICE, { frontmatter: { visibility: 'private' } })],
    ['purged', (b) => b.deletePage(ALICE, { sourceId: 'default' })],
    ['deleted', (b) => b.softDeletePage(ALICE, { sourceId: 'default' })],
  ];
  for (const [how, hide] of gone) test(`a page ${how} during the chat`, inBrains(async (brain) => {
    const chat = chatWith(brain);
    await chat.ask('How many tiles does Widget Co fire?');
    await chat.ask('What is the budget of Alice Example?');
    await hide(brain);
    await chat.ask('Thanks, what next?');
    const sent = textOf(chat.last.messages);
    expect(sent).not.toContain(ALICE);
    expect(sent).not.toContain('4200 crowns');
    // The thinking that followed the pointer may repeat it, so it goes too; earlier thinking stays.
    expect(sent).not.toContain('thought 3');
    expect(sent).not.toContain('thought 4');
    expect(sent).toContain('thought 1');
    expect(chat.pointers(WIDGET)).toHaveLength(1);
    expect(chat.lost).toEqual([0, 0, 0, 0, 0, 0]);
    expect(chat.warnings.filter((w) => w.includes('took 1 earlier context block(s)'))).toHaveLength(1);
    await chat.ask('And after that?');
    expect(textOf(chat.last.messages)).not.toContain(ALICE);
    expect(chat.lost.slice(-2)).toEqual([0, 0]);
  }));

  test('on the routes real installs use: through a running serve on PGLite (also one from before this change), direct on Postgres', async () => {
    for (const [brain, older] of brains.flatMap((b) => (b.kind === 'pglite' ? [[b, false], [b, true]] : [[b, false]]) as Array<[BrainEngine, boolean]>)) {
      for (const slug of Object.keys(PAGES)) await writePage(brain, slug);
      const own = mkdtempSync(join(tmpdir(), 'gbrain-keep-route-'));
      mkdirSync(join(own, '.gbrain')); mkdirSync(join(own, 'db'));
      writeFileSync(join(own, '.gbrain', 'config.json'), JSON.stringify(brain.kind === 'pglite' ? { engine: 'pglite', database_path: join(own, 'db') } : { engine: 'postgres', database_url: postgresUrl }));
      await withEnv({ GBRAIN_HOME: own, HOME: own, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const serve = brain.kind !== 'pglite' ? null
          : older ? await startResolveIpcServer(resolveSocketPathForConfig({ engine: 'pglite', database_path: join(own, 'db') })!, (req) => resolveEntitiesToPointers(brain, 'default', req.candidates, { maxPointers: req.maxPointers, suppression: req.suppression, lexicalArms: req.lexicalArms, priorContextText: req.priorContextText }))
          : await withLocalScope(() => bindResolveIpcForServe(brain, 'default', undefined, { lean: true }));
        try {
          const chat = chatWith(brain, GRANTED, null);
          await chat.ask('How many tiles does Widget Co fire?');
          await chat.ask('What is the budget of Alice Example?');
          await chat.ask('Thanks, what next?');
          expect([chat.pointers(WIDGET).length, chat.pointers(ALICE).length]).toEqual([1, 1]);
          await writePage(brain, ALICE, { frontmatter: { visibility: 'private' } });
          await brain.deletePage(WIDGET, { sourceId: 'default' });
          await chat.ask('And after that?');
          expect(textOf(chat.last.messages)).not.toMatch(/alice-example|widget-co-example|4200 crowns|36 tiles/);
          expect(chat.lost).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
        } finally { serve?.close(); await disposeReflex(); rmSync(own, { recursive: true, force: true }); }
      });
    }
  });

  test('a page whose text changed after a withdrawal', inBrains(async (brain) => {
    const core = { text: 'Core.', identity: 'v2/gen=1' };
    const chat = new Chat(withCore(brain, core));
    await chat.ask('What is the budget of Alice Example?');
    core.identity = 'v2/gen=2';
    await writePage(brain, ALICE, { body: 'Alice Example runs a kiln.' });
    await chat.ask('Thanks, what next?');
    expect(textOf(chat.last.messages)).not.toContain('4200 crowns');
  }));

  for (const [when, history] of [
    ['before the model answered', []],
    ['after a tool step', [{ role: 'user', content: BUDGET }, { role: 'assistant', content: [{ type: 'toolCall', id: 'c1' }] }, { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'done' }] }]],
  ] as Array<[string, Msg[]]>) test(`a page made private, then the same question asked again because it failed ${when}`, inBrains(async (brain) => {
    const ask = asking(withCore(brain, { text: 'Core.', identity: 'v2/gen=1' }));
    expect(textOf((await ask([], BUDGET)).messages)).toContain(ALICE);
    await writePage(brain, ALICE, { frontmatter: { visibility: 'private' } });
    expect(textOf((await ask(history, BUDGET)).messages)).not.toContain(ALICE);
  }));

  test('a page made private, then a message without text', inBrains(async (brain) => {
    const ask = asking(withCore(brain, { text: 'Core.', identity: 'v2/gen=1' }));
    await ask([], BUDGET);
    await writePage(brain, ALICE, { frontmatter: { visibility: 'private' } });
    expect(textOf((await ask([{ role: 'user', content: BUDGET }, { role: 'assistant', content: [{ type: 'text', text: 'Answered.' }] }], '')).messages)).not.toContain(ALICE);
  }));

  test('a page removed while the same question is still running', inBrains(async (brain) => {
    const engine = withCore(brain, { text: 'Core.', identity: 'v2/gen=1' });
    const ask = (messages: Msg[], prompt = BUDGET) => asking(engine)(messages, prompt);
    const first = await ask([]);
    expect(textOf(first.messages)).toContain(ALICE);
    await brain.deletePage(ALICE, { sourceId: 'default' });
    bumpWithdrawalVersion();
    expect(textOf((await ask(first.messages)).messages)).not.toContain(ALICE);
    const answered: Msg[] = [{ role: 'user', content: BUDGET }, { role: 'assistant', content: [{ type: 'thinking', thinking: '4200 crowns, says the pointer' }, { type: 'text', text: 'Answered.' }] }];
    expect(textOf((await ask(answered, 'Thanks, what next?')).messages)).not.toContain('4200 crowns');
    const later: Msg[] = [...answered, { role: 'user', content: 'Thanks, what next?' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'new thought' }, { type: 'text', text: 'Rest.' }] }];
    const third = textOf((await ask(later, 'And now?')).messages);
    expect(third).not.toContain('4200 crowns');
    expect(third).toContain('new thought');
    // A summary that keeps the answer moves it to another place in the history.
    expect(textOf((await ask([{ role: 'user', content: 'Summary.' }, ...answered.slice(1)], 'And after that?')).messages)).not.toContain('4200 crowns');
  }));

  test('a page with a slug the resolver cannot match by its tail is still recognised', inBrains(async (brain) => {
    const chat = chatWith(brain);
    await chat.ask('What does the Glazing Handbook say?');
    expect(chat.pointers(DEEP)).toHaveLength(1);
    await chat.ask('Thanks, what next?');
    expect(chat.pointers(DEEP)).toHaveLength(1);
    await writePage(brain, DEEP, { frontmatter: { visibility: 'private' } });
    await chat.ask('And now?');
    expect(chat.pointers(DEEP)).toHaveLength(0);
  }));

  test('pages the brain cannot confirm stay out of that turn only', inBrains(async (brain) => {
    let down = false;
    const chat = chatWith(brain, GRANTED, (c, o) => { if (down) throw new Error('brain offline'); return resolver(brain)(c, o); });
    await chat.ask('What is the budget of Alice Example?');
    down = true;
    await chat.ask('Thanks, what next?');
    expect(chat.pointers(ALICE)).toHaveLength(0);
    down = false;
    await chat.ask('And now?');
    expect(chat.pointers(ALICE)).toHaveLength(1);
    expect(textOf(chat.last.messages)).toContain('thought 1');
  }));

  test('a chat that is no longer the owner’s gets none of it, nor the thinking that may repeat it', inBrains(async (brain) => {
    const { engine } = plugin(brain, GRANTED);
    const own = await asking(engine)([], BUDGET);
    expect(textOf(own.messages)).toContain(ALICE);
    expect(textOf((await asking(engine, { sessionKey: 'agent:main:telegram:group:42' })(own.messages, 'Hi')).messages)).not.toContain(ALICE);
    expect(textOf((await asking(engine, { runtimeSettings: {}, model: 'gemini-4-neon' })(own.messages, BUDGET)).messages)).not.toContain('gbrain_turn_context');
    const answered: Msg[] = [{ role: 'user', content: BUDGET }, { role: 'assistant', content: [{ type: 'thinking', thinking: '4200 crowns, says the pointer' }, { type: 'text', text: 'Answered.' }] }];
    for (const [i, over] of [{ senderIsOwner: false }, { sessionKey: 'agent:main:telegram:group:42' }].entries()) for (const midway of [false, true]) {
      const sessionId = `s-${i}-${midway}`, other = asking(engine, { sessionId, ...over });
      const start = await asking(engine, { sessionId })([], BUDGET);
      if (midway) expect(textOf((await other(start.messages, BUDGET)).messages)).not.toContain(ALICE);
      expect(textOf((await other(answered, 'Hi')).messages)).not.toContain('4200 crowns');
      expect(textOf((await other([...answered, { role: 'user', content: 'Hi' }], 'Hi again')).messages)).not.toContain('4200 crowns');
    }
  }));
});

/** The engine without the plugin wrapper, with core memory under the test's control. */
function withCore(brain: BrainEngine, core: { text: string; identity: string | null; down?: boolean; atRisk?: string | null }): Engine {
  return createGBrainContextEngine({
    workspaceDir: ws, contextFolding: false, resolveEntities: resolver(brain), keptTurns: new KeptTurnStore(),
    coreLane: createOpenClawCoreLane({ timeoutMs: 1000, fetcher: async (): Promise<CoreRefresh> => (core.down ? null : { kind: 'fresh', value: { text: core.text, pressure: null, atRisk: core.atRisk ?? null }, identity: core.identity }) }),
  }) as unknown as Engine;
}

describe('core memory', () => {
  test('an addition goes into the chat and the system prompt stays as it was', inBrains(async (brain) => {
    const core = { text: 'Core memory one.', identity: 'v2/gen=1' };
    const chat = new Chat(withCore(brain, core));
    await chat.ask('Hello there.');
    core.text = 'Core memory one.\nCore memory two.';
    await chat.ask('And now?');
    await chat.ask('Still?');
    expect(chat.lost).toEqual([0, 0, 0, 0, 0, 0]);
    expect(chat.last.system).toContain('Core memory one.');
    expect(textOf(chat.last.messages).split('Core memory two.')).toHaveLength(2);
  }));

  test('a core page made private leaves the system prompt, with the thinking that may repeat it', inBrains(async (brain) => {
    const write = (slug: string, body: string, frontmatter = {}) => asOwner(brain, async (tx) => { await importFromContent(tx, slug, serializeMarkdown({ always_load: true, ...frontmatter }, body, '', { type: 'note', title: slug, tags: [] }), { noEmbed: true, forceRechunk: true }); });
    await brain.setConfig('memory.core.enabled', 'true');
    await write('core/tea', 'The owner likes tea.'); await write('core/health', 'The owner sees a doctor in May.');
    let now = 1_000_000;
    const ask = asking(createGBrainContextEngine({ workspaceDir: ws, contextFolding: false, resolveEntities: resolver(brain), keptTurns: new KeptTurnStore(),
      coreLane: createOpenClawCoreLane({ timeoutMs: 5000, now: () => now, fetcher: (_s, id) => refreshCoreFromEngine(brain, 'default', id) }) }) as unknown as Engine);
    const first = await ask([], 'Hello there.');
    expect(first.systemPromptAddition).toContain('doctor in May');
    const history: Msg[] = [{ role: 'user', content: 'Hello there.' }, { role: 'assistant', content: [{ type: 'thinking', thinking: 'thought 1' }, { type: 'text', text: 'Hi.' }] }];
    await write('core/music', 'The owner plays cello.'); now += 120_000;
    const added = await ask(history, 'And now?');
    expect(added.systemPromptAddition).toBe(first.systemPromptAddition);
    expect(textOf(added.messages)).toContain('plays cello');
    expect(textOf(added.messages)).toContain('thought 1');
    await write('core/health', 'The owner sees a doctor in May.', { visibility: 'private' }); now += 120_000;
    const hidden = await ask(history, 'And now, still?');
    expect(hidden.systemPromptAddition).toContain('likes tea');
    expect(hidden.systemPromptAddition + textOf(hidden.messages)).not.toMatch(/doctor in May|thought 1/);
    await brain.setConfig('memory.core.enabled', 'false');
  }));

  test('a withdrawal replaces it everywhere, with the thinking that may repeat it', inBrains(async (brain) => {
    const core = { text: 'Core memory one.', identity: 'v2/gen=1' };
    const chat = new Chat(withCore(brain, core));
    await chat.ask('Hello there.');
    core.text = 'Core memory one.\nCore memory two.'; await chat.ask('And now?');
    core.identity = 'v2/gen=2'; core.text = 'Core memory three.'; await chat.ask('Still?');
    const all = chat.last.system + textOf(chat.last.messages);
    expect(all).toContain('Core memory three.');
    expect(all).not.toMatch(/Core memory (one|two)\.|thought [1-4]\b/);
  }));

  test('a failed read leaves it out for that turn and brings the thinking back after', inBrains(async (brain) => {
    const core = { text: 'Core memory one.', identity: 'v2/gen=1', down: false };
    const chat = new Chat(withCore(brain, core));
    await chat.ask('Hello there.');
    core.down = true; await chat.ask('And now?');
    expect(chat.last.system).not.toContain('Core memory');
    core.down = false; await chat.ask('Still?');
    expect(chat.last.system).toContain('Core memory one.');
    expect(textOf(chat.last.messages)).toContain('thought 1');
  }));

  test('the at_risk block stays while it reads the same and leaves when it no longer does', inBrains(async (brain) => {
    const core: { text: string; identity: string; atRisk: string | null } = { text: 'Core.', identity: 'v2/gen=1', atRisk: '## At risk\n- Renew the kiln permit' };
    const chat = new Chat(withCore(brain, core));
    await chat.ask('Hello there.');
    await chat.ask('And now?');
    expect(textOf(chat.last.messages).split('Renew the kiln permit')).toHaveLength(2);
    core.atRisk = null;
    await chat.ask('Still?');
    expect(textOf(chat.last.messages)).not.toContain('Renew the kiln permit');
  }));
});
