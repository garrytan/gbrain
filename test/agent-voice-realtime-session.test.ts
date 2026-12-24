/**
 * The voice recipe's /session asks OpenAI for a model and voice it accepts.
 * OpenAI shut down `gpt-4o-realtime-preview` on 2026-05-07 (404) and refuses
 * Gemini's voice names (400), so the shipped defaults could not connect.
 *
 * Spawns the real server with `fetch` replaced: it records the session config
 * and answers a stub SDP, so nothing reaches OpenAI.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { freePort } from './helpers/serve-http.ts';

const SERVER_SCRIPT = join(import.meta.dir, '..', 'recipes', 'agent-voice', 'code', 'server.mjs');
/** The voices OpenAI's /v1/realtime/calls lists in its 400 answer (2026-12-23). */
const OPENAI_VOICES = ['alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse', 'marin', 'cedar'];

const dir = mkdtempSync(join(tmpdir(), 'gbrain-voice-session-'));
const preload = join(dir, 'stub-fetch.mjs');
writeFileSync(preload, `globalThis.fetch = async (url, init) => new Response(JSON.stringify({ url: String(url), session: JSON.parse(init.body.get('session')) }));\n`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function sessions(personas: string[], extraEnv: Record<string, string> = {}) {
  const port = await freePort();
  const env = { ...(process.env as Record<string, string>), PORT: String(port), OPENAI_API_KEY: 'test-key' };
  for (const name of ['HOST', 'OPENAI_REALTIME_MODEL', 'AGENT_VOICE_CORS_ORIGIN', 'BRAIN_ROOT']) delete (env as Record<string, string>)[name];
  const proc = Bun.spawn([process.execPath, '--preload', preload, SERVER_SCRIPT], { env: { ...env, ...extraEnv }, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  try {
    const base = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && !(await fetch(`${base}/health`).then(r => r.ok, () => false))) await Bun.sleep(100);
    return await Promise.all(personas.map(async persona => {
      const res = await fetch(`${base}/session?persona=${persona}`, { method: 'POST', body: 'v=0' });
      expect(res.status).toBe(200);
      return await res.json() as { url: string; session: { model: string; audio: { output: { voice: string } } } };
    }));
  } finally {
    proc.kill('SIGKILL');
    await proc.exited;
  }
}

describe('agent-voice /session defaults', () => {
  test('both personas ask for a current model and an OpenAI voice', async () => {
    const [mars, venus] = await sessions(['mars', 'venus']);
    for (const call of [mars!, venus!]) {
      expect(call.url).toBe('https://api.openai.com/v1/realtime/calls');
      expect(call.session.model).toBe('gpt-realtime-2.1');
      expect(OPENAI_VOICES).toContain(call.session.audio.output.voice);
    }
    expect(mars!.session.audio.output.voice).not.toBe(venus!.session.audio.output.voice);
  }, 60_000);

  test('OPENAI_REALTIME_MODEL still overrides the model', async () => {
    const [call] = await sessions(['venus'], { OPENAI_REALTIME_MODEL: 'gpt-realtime-2.1-mini' });
    expect(call!.session.model).toBe('gpt-realtime-2.1-mini');
  }, 60_000);
});
