/**
 * The connection to the owner's Aside browser: its MCP server and the `repl` tool, over the private network or on this
 * computer. Aside's own relay is not used, because it isn't encrypted end to end. What Aside answers is only searched
 * for the browser program's own line and picture. Its texts and errors can hold the content of a field, so none is
 * passed on, logged or thrown.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { VERSION } from '../../version.ts';
import { ANSWER } from './answer.ts';

export interface BrowserAnswer { code: string; picture: Buffer | null; [field: string]: unknown }
export interface PaymentBrowser { run(program: string): Promise<BrowserAnswer>; close(): Promise<void> }
export type ConnectBrowser = (url: string, token: string | null) => Promise<PaymentBrowser>;

/** Aside ends a call after 120 seconds. */
const CALL_MS = 125_000;

export function readAnswer(content: unknown): BrowserAnswer {
  const blocks = Array.isArray(content) ? content as { type?: string; text?: string; data?: string }[] : [];
  const line = blocks.filter(block => block.type === 'text').flatMap(block => (block.text ?? '').split('\n')).filter(text => text.startsWith(ANSWER)).pop();
  const image = blocks.filter(block => block.type === 'image' && typeof block.data === 'string').pop();
  let answer: Record<string, unknown> = {};
  try { answer = line ? JSON.parse(line.slice(ANSWER.length)) as Record<string, unknown> : {}; } catch { /* no answer */ }
  return { ...answer, code: typeof answer.code === 'string' && /^[a-z_]{1,40}$/.test(answer.code) ? answer.code : 'browser_failed', picture: image ? Buffer.from(image.data!, 'base64') : null };
}

export const connectAside: ConnectBrowser = async (url, token) => {
  const client = new Client({ name: 'gbrain-payments', version: VERSION });
  client.onerror = () => {};
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: token ? { Authorization: `Bearer ${token}` } : {} } }), { timeout: 15_000 });
  return {
    run: async program => {
      try {
        const result = await client.callTool({ name: 'repl', arguments: { title: 'Card payment for GBrain', code: program } }, undefined, { timeout: CALL_MS });
        return readAnswer(result.content);
      } catch { return { code: 'no_answer', picture: null }; } // silent-read-ok: the caller treats it as an unclear end
    },
    close: async () => { try { await client.close(); } catch { /* gone already */ } // silent-read-ok: a connection that is already gone is closed
      },
  };
};
