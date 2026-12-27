/**
 * `spend.hook`: the user's own program, asked before every paid model call and told the usage after.
 *
 * Protects: both events reach the program with the documented fields and no text or key; "stop" refuses the call and
 * every later one of the same feature in the same run, and nothing else; a program that fails is asked once more, then
 * counts as "stop"; a free model, or no hook, asks nobody. Fails when the hook is skipped on a path through `invokeAI`,
 * when a broken program or setting lets calls through, or when one feature's stop spreads to others.
 * Real seams: a real child process, the real setting file, `invokeAI` and the gateway with stub transports.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { invokeAI, isAIInvocationPolicyError, withAIAttribution, withAIInvocationGuard, type AIInvocation } from '../src/core/ai/invocation-guard.ts';
import { chat, configureGateway, resetGateway, __setGenerateTextTransportForTests } from '../src/core/ai/gateway.ts';
import { toAgentError } from '../src/core/agent-output.ts';
import { cliRenderContext } from '../src/core/agent-output.ts';
import { BudgetExhausted } from '../src/core/budget/budget-tracker.ts';
import { setSpendHookConfig } from '../src/commands/config/spend-hook.ts';
import { saveConfig } from '../src/core/config.ts';
import { readSpendHookWaits, testSpendHook } from '../src/core/spend-hook/hook.ts';
import { isSpendHookStop, parseSpendHook, typedLimitUsd, withSpendRun } from '../src/core/spend-hook/setting.ts';
import type { Check } from '../src/commands/doctor.ts';
import { spendHookEntry } from '../src/commands/doctor/checks/spend-hook.ts';
import { installSpendHook } from './helpers/spend-hook.ts';
import { withEnv } from './helpers/with-env.ts';

const hook = installSpendHook();
const CALL: AIInvocation = { operation: 'test.op', kind: 'chat', model: 'anthropic:claude-sonnet-4-6', estimatedInputTokens: 1000, maxOutputTokens: 500 };
const USED = { inputTokens: 800, outputTokens: 100 };
let sent = 0;
const pay = (call: Partial<AIInvocation> = {}) => invokeAI({ ...CALL, ...call }, async () => { sent++; return 'answer'; }, () => USED);
const inHome = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: hook.home, ANTHROPIC_API_KEY: 'sk-ant-secret' }, fn);
const refusal = (p: Promise<unknown>) => p.then(() => { throw new Error('the call went through'); }, (e: Error) => e);
const doctor = async () => await spendHookEntry.run({ remote: false } as never) as Check[];

beforeEach(() => { hook.reset(); sent = 0; });
afterAll(() => hook.dispose());

describe('spend.hook', () => {
  test('gets one event before and one after a call, with who asked and what it cost', () => inHome(async () => {
    const answer = await withSpendRun({ id: 'job:7', job: 'autopilot-cycle', source: 'notes', limitUsd: 5, remote: true, client: 'guest-1' },
      () => withAIAttribution({ phase: 'cycle:propose_takes' }, () => pay()));
    expect(answer).toBe('answer');
    const [before, after] = hook.events();
    expect(hook.events()).toHaveLength(2);
    expect(before).toEqual({ v: 1, event: 'before', id: before!.id, feature: 'propose_takes', kind: 'chat', model: CALL.model, input_tokens: 1000, max_output_tokens: 500,
      estimate_usd: 0.0105, run: { id: 'job:7', command: null, job: 'autopilot-cycle', source: 'notes', limit_usd: 5 }, caller: { remote: true, client: 'guest-1' } });
    expect(after).toEqual({ ...before!, event: 'after', outcome: 'ok', ms: after!.ms!, cost_usd: expect.closeTo(0.0039, 6) as never,
      usage: { input_tokens: 800, output_tokens: 100, cache_read_tokens: null, cache_write_tokens: null } });
  }));

  test('unknown numbers are null, never 0', () => inHome(async () => {
    await pay({ model: 'openai:unlisted-model-x', estimatedInputTokens: undefined, maxInputTokens: 200_000 });
    expect(hook.events()[0]).toMatchObject({ input_tokens: null, estimate_usd: null, feature: 'test.op', run: { id: null } });
    expect(hook.events()[1]).toMatchObject({ cost_usd: null });
  }));

  test('sees no provider key', () => inHome(async () => {
    hook.write(`env > '${join(hook.home, 'env')}'`);
    await pay();
    const env = await Bun.file(join(hook.home, 'env')).text();
    expect(env).toContain('PATH=');
    expect(env).not.toContain('sk-ant-secret');
  }));

  test('"stop" holds for that feature in that run; another feature and the next run ask again', () => inHome(async () => {
    await withSpendRun({ id: 'cycle:1' }, async () => {
      const takes = () => withAIAttribution({ phase: 'cycle:propose_takes' }, () => pay());
      hook.stop();
      const error = await refusal(takes());
      expect(error).toBeInstanceOf(BudgetExhausted);
      expect(isAIInvocationPolicyError(error)).toBe(true);
      expect(isSpendHookStop(new Error('wrapped', { cause: error }))).toBe(true);
      expect(error.message).toContain('Your spending hook stopped propose_takes: the day is full.');
      expect(toAgentError(error, { transport: 'cli', render: cliRenderContext() })).toMatchObject({ code: 'spend_hook_stop' });
      hook.answer('');
      expect(await refusal(takes())).toBe(error);
      expect(hook.events()).toHaveLength(1);
      expect(sent).toBe(0);
      await withAIAttribution({ phase: 'cycle:synthesize' }, () => pay());
      expect(sent).toBe(1);
    });
    await withSpendRun({ id: 'cycle:2' }, () => withAIAttribution({ phase: 'cycle:propose_takes' }, () => pay()));
    expect(sent).toBe(2);
  }));

  test('a guest reads that the owner stopped it, not the reason', () => inHome(async () => {
    hook.stop('acme-example used $4.10');
    const error = await refusal(withSpendRun({ id: 'call:1', remote: true, client: 'guest-1' }, () => pay()));
    expect(error.message).toContain("Stopped by the owner's rule");
    expect(error.message).not.toContain('4.10');
  }));

  test.each([
    ['crashes', 'echo boom >&2; exit 3', 'exit code 3: boom'],
    ['prints source lines before its error', 'for i in 1 2 3 4 5 6 7 8 9; do echo "$i | const error = a line of the program that says nothing about what went wrong"; done >&2; echo "SQLiteError: database is locked" >&2; exit 1', 'exit code 1: SQLiteError: database is locked'],
    ['prints something that is not JSON', 'echo yes', "isn't JSON: yes"],
    ['prints a list', "echo '[]'", "isn't a JSON object"],
    ['answers stop with a word', `echo '{"stop":"yes"}'`, '"stop" must be true or false'],
  ])('a program that %s is asked twice, then counts as "stop"', (_, body, why) => inHome(async () => {
    hook.write(`echo x >> '${join(hook.home, 'tries')}'\n${body}`);
    writeFileSync(join(hook.home, 'tries'), '');
    const error = await refusal(pay());
    expect(error.message).toContain(why);
    expect(error.message).toContain('gbrain config unset spend.hook');
    expect((await Bun.file(join(hook.home, 'tries')).text()).trim().split('\n')).toHaveLength(2);
    expect(sent).toBe(0);
  }));

  test('one failure alone does not stop a call', () => inHome(async () => {
    hook.write(`[ -e '${join(hook.home, 'once')}' ] || { touch '${join(hook.home, 'once')}'; exit 1; }`);
    await pay();
    expect(sent).toBe(1);
  }));

  test('a program that hangs is stopped after two seconds, twice', () => inHome(async () => {
    hook.write('sleep 30');
    const started = Date.now();
    expect((await refusal(pay())).message).toContain('no answer within 2 seconds');
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(sent).toBe(0);
  }), 20_000);

  test('a missing program and a setting nobody can read stop paid calls', () => inHome(async () => {
    hook.set([join(hook.home, 'gone')]);
    expect((await refusal(pay())).message).toContain("couldn't be started");
    for (const bad of ['relative', ['relative'], [], [1], { argv: ['/bin/true'] }]) {
      hook.set(bad);
      expect(isSpendHookStop(await refusal(pay()))).toBe(true);
    }
    writeFileSync(join(hook.home, '.gbrain/config.json'), '{"spend": {"hook"');
    expect((await refusal(pay())).message).toContain('is not valid JSON');
    expect(sent).toBe(0);
  }));

  test('a free model asks nobody, and neither does a brain without a hook', () => inHome(async () => {
    hook.stop();
    await pay({ model: 'ollama:llama3' });
    hook.set(undefined);
    await pay();
    expect(hook.events()).toEqual([]);
    expect(sent).toBe(2);
  }));

  test('a call that fails, or that a guard refuses after the hook said go, still gets its "after"', () => inHome(async () => {
    await refusal(invokeAI(CALL, async () => { throw new Error('provider down'); }, () => USED));
    expect(hook.events()[1]).toMatchObject({ event: 'after', outcome: 'error', usage: null, cost_usd: null });
    hook.reset();
    await refusal(withAIInvocationGuard(async () => { throw new Error('over the cap'); }, () => pay()));
    expect(hook.events()[1]).toMatchObject({ event: 'after', outcome: 'error', usage: { input_tokens: 0, output_tokens: 0 }, cost_usd: 0 });
    expect(sent).toBe(0);
  }));

  test('an "after" the program fails on changes nothing', () => inHome(async () => {
    hook.write(`read -r line; case "$line" in *'"event":"after"'*) exit 1;; esac`);
    expect(await pay()).toBe('answer');
  }));

  test('the gateway asks it without a guard, keeps the provider retries and tells it the size of the request, not its text', () => inHome(async () => {
    configureGateway({ chat_model: CALL.model, env: { ANTHROPIC_API_KEY: 'k' } });
    let retries: unknown = 'unset';
    __setGenerateTextTransportForTests((async (args: { maxRetries?: number }) => { retries = args.maxRetries; return { text: 'ok', content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 40, outputTokens: 4 } }; }) as never);
    try {
      await chat({ messages: [{ role: 'user', content: 'a secret plan '.repeat(100) }] });
      const [before] = hook.events();
      expect(before!.input_tokens).toBeGreaterThan(200);
      expect(before!.input_tokens).toBeLessThan(2000);
      expect(JSON.stringify(hook.events())).not.toContain('secret plan');
      expect(retries).toBeUndefined();
      hook.stop();
      expect(isSpendHookStop(await refusal(chat({ messages: [{ role: 'user', content: 'again' }] })))).toBe(true);
    } finally { __setGenerateTextTransportForTests(null); resetGateway(); }
  }));

  test('a call that gives the model tools goes out, and the tools count toward its size, with a hook or under a guard', () => inHome(async () => {
    configureGateway({ chat_model: CALL.model, env: { ANTHROPIC_API_KEY: 'k' } });
    let toolNames: string[] = [];
    __setGenerateTextTransportForTests((async (args: { tools?: object }) => { toolNames = Object.keys(args.tools ?? {}); return { text: 'ok', content: [{ type: 'text', text: 'ok' }], finishReason: 'stop', usage: { inputTokens: 40, outputTokens: 4 } }; }) as never);
    const messages = [{ role: 'user' as const, content: 'find lighthouses' }];
    const inputSchema = { type: 'object', properties: { query: { type: 'string', description: 'x'.repeat(4000) } } };
    const tools = [{ name: 'search', description: 'search notes', inputSchema }];
    try {
      await chat({ messages });
      await chat({ messages, tools });
      expect(toolNames).toEqual(['search']);
      const [plain, , withTools] = hook.events();
      const added = JSON.stringify(inputSchema).length + 'search'.length + 'search notes'.length;
      expect(Math.abs(withTools!.input_tokens! - plain!.input_tokens! - added / 4)).toBeLessThanOrEqual(1);

      hook.set(null);
      toolNames = [];
      let size: number | undefined;
      await withAIInvocationGuard(async call => { size = call.estimatedInputTokens; return { settle: async () => {} }; }, () => chat({ messages, tools }));
      expect(toolNames).toEqual(['search']);
      expect(size).toBe(withTools!.input_tokens!);
    } finally { __setGenerateTextTransportForTests(null); resetGateway(); }
  }));

  test('doctor shows what waits and since when, until the hook lets it through or is removed', () => inHome(async () => {
    expect(await doctor()).toEqual([]);
    hook.stop();
    await refusal(pay());
    const since = readSpendHookWaits()[0]!.since;
    await refusal(pay());
    expect(readSpendHookWaits()).toMatchObject([{ feature: 'test.op', since, reason: 'the day is full', broken: false }]);
    expect(await doctor()).toMatchObject([{ status: 'warn', message: expect.stringContaining('test.op since') }]);
    hook.answer('{"stop":false}');
    await pay();
    expect(await doctor()).toEqual([]);
    hook.write('exit 1');
    await refusal(pay());
    expect((await doctor())[0]!.message).toContain("doesn't work");
    hook.set(undefined);
    expect(await doctor()).toEqual([]);
  }));

  test('a setting another command saves while the program is tried stays', () => inHome(async () => {
    const file = join(hook.home, '.gbrain', 'config.json');
    const cfg = JSON.parse(readFileSync(file, 'utf8'));
    hook.write(`read -r line\nprintf '%s' '{"engine":"pglite","chat_model":"example:saved-meanwhile"}' > '${file}'`);
    await setSpendHookConfig(cfg, JSON.stringify([hook.script]), saveConfig);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ chat_model: 'example:saved-meanwhile', spend: { hook: [hook.script] } });
  }));

  test('config set runs the program once and refuses one that fails', () => inHome(async () => {
    await testSpendHook([hook.script]);
    expect(hook.events()).toMatchObject([{ event: 'test' }]);
    expect(existsSync(join(hook.home, '.gbrain/spend-hook-stops'))).toBe(false);
    hook.write('exit 1');
    await expect(testSpendHook([hook.script])).rejects.toThrow('exit code 1');
  }));

  test('the setting is a JSON list with a full path; the typed amount is read from every spelling', () => {
    expect(parseSpendHook('["/bin/x","--a b"]')).toEqual(['/bin/x', '--a b']);
    for (const bad of ['/bin/x', '["x"]', '[]', '{}', '["/x",1]']) expect(() => parseSpendHook(bad)).toThrow('spend.hook');
    expect(typedLimitUsd(['enrich', '--max-usd', '5'])).toBe(5);
    expect(typedLimitUsd(['--max-cost-usd=2.50'])).toBe(2.5);
    expect(typedLimitUsd(['--max-usd', 'off'])).toBeNull();
    expect(typedLimitUsd(['--limit', '5'])).toBeNull();
  });
});
