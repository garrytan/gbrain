/**
 * A stand-in OpenClaw host: loads the assembled plugin under Node, runs the steps on stdin, prints what each returned.
 * Steps: { call, args, context, abortAfter }, sessions read after `sessionDelay` ms, { parallel: [step] }, { wait: ms }, { stop: true }, { start: true }.
 */
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { runCommandWithTimeout, startedHere } from './openclaw-command-runner.mjs';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { packageDir, config = {}, pluginConfig, sessions = {}, sessionDelay = 0, steps, mode = 'full' } = JSON.parse(input);

// The plugin closes an idle GBrain after a minute; the test does not wait that long.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 60_000 ? 300 : ms, ...rest);

const tools = new Map();
const logs = [];
const failures = [];
let service;
const log = (level) => (message) => logs.push(`${level}: ${message}`);
const plugin = (await import(pathToFileURL(join(packageDir, 'index.js')).href)).default;
plugin.register({
  registrationMode: mode,
  config,
  pluginConfig,
  logger: { info: log('info'), warn: log('warn'), error: log('error') },
  runtime: { system: { runCommandWithTimeout }, agent: { session: { getSessionEntryAsync: ({ sessionKey }) => new Promise((resolve) => realSetTimeout(() => resolve(sessions[sessionKey]), sessionDelay)) } } },
  registerTool: (tool, options) => tools.set(options.name, { tool, options }),
  registerService: (value) => { service = value; },
});
const serviceContext = { serviceHealth: { clearFailure() {}, reportFailure: (error) => failures.push(error.message) } };

async function step(value) {
  if (value.parallel) return Promise.all(value.parallel.map(step));
  if (value.wait) return new Promise((resolve) => realSetTimeout(resolve, value.wait));
  if (value.stop) return service.stop();
  if (value.start) return service.start(serviceContext);
  const context = { agentId: 'main', sessionId: 's1', assertInvocationCurrent() {}, ...value.context };
  const controller = new AbortController();
  if (value.abortAfter) realSetTimeout(() => controller.abort(), value.abortAfter);
  try {
    return { ok: await tools.get(value.call).tool.create(context).execute('call-1', value.args ?? {}, controller.signal) };
  } catch (error) {
    return { error: error.message };
  }
}

service?.start(serviceContext);
const results = [];
for (const value of steps) results.push(await step(value) ?? null);
await service?.stop();
process.stdout.write(JSON.stringify({
  results, logs, failures, startedHere, service: service !== undefined, tools: [...tools.keys()],
  guidance: [...tools.values()].map((t) => t.options.promptGuidance).filter(Boolean),
}));
