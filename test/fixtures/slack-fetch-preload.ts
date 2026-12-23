/**
 * `bun --preload` for a spawned CLI or serve: a synthetic Slack behind fetch. SLACK_STUB_FILE holds the workspace,
 * SLACK_STUB_LOG gets one line per call, and while SLACK_STUB_GATE names a file that does not exist a history call hangs.
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { slackFetch } from '../helpers/slack-fixture.ts';

const real = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith('https://slack.com/')) return real(input, init);
  const method = new URL(url).pathname.replace('/api/', '');
  appendFileSync(process.env.SLACK_STUB_LOG!, `${process.pid} ${method}\n`);
  const gate = process.env.SLACK_STUB_GATE;
  while (gate && method === 'conversations.history' && !existsSync(gate)) {
    init?.signal?.throwIfAborted();
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return slackFetch({ ...JSON.parse(readFileSync(process.env.SLACK_STUB_FILE!, 'utf8')), calls: [] })(url, init ?? {});
}) as typeof fetch;
