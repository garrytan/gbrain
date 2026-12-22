/** A local stand-in for the extraction model. It returns the "Claim about X: Y" lines it is shown and nothing else. */
import { claimsIn } from '../pages.ts';

export function startModelStub(): { url: string; calls(): number; stop(): void } {
  let calls = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    async fetch(request) {
      const body = await request.json() as { model: string; messages?: { role: string; content: unknown }[] };
      calls++;
      const said = (role: (r: string) => boolean) => (body.messages ?? []).filter(m => role(m.role)).map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content).replaceAll('\\n', '\n'))).join('\n');
      const facts = said(r => r !== 'user').includes('"facts"')
        ? { facts: claimsIn(said(r => r === 'user')).map(({ entity, claim }) => ({ fact: claim, kind: 'fact', entity, confidence: 1, notability: 'high', metric: null, value: null, unit: null, period: null })) }
        : {};
      return Response.json({
        id: `stub-${calls}`, object: 'chat.completion', created: 1767571200, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(facts) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    },
  });
  return { url: `http://127.0.0.1:${server.port}/v1`, calls: () => calls, stop: () => { void server.stop(true); } };
}
