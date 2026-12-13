#!/usr/bin/env bun
/**
 * Deterministic local OpenAI-compatible embeddings endpoint for C1.
 * It makes no network calls and accepts no credentials beyond a non-empty
 * Authorization header so gbrain can use its normal OpenAI provider wiring.
 */
const port = Number(process.env.C1_EMBED_PORT ?? '0');
const dims = Number(process.env.C1_EMBED_DIMS ?? '1536');
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('C1_EMBED_PORT must be a TCP port');
if (!Number.isInteger(dims) || dims < 1) throw new Error('C1_EMBED_DIMS must be a positive integer');

function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function embedding(input: string): number[] {
  const vector = new Array<number>(dims).fill(0);
  for (const word of input.toLowerCase().match(/[a-z0-9]+/g) ?? []) vector[fnv1a(word) % dims]! += 1;
  const norm = Math.hypot(...vector) || 1;
  return vector.map(value => value / norm);
}

const server = Bun.serve({
  port,
  hostname: '127.0.0.1',
  fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/health') return Response.json({ status: 'ok', dims });
    if (request.method !== 'POST' || url.pathname !== '/v1/embeddings') return Response.json({ error: { message: 'not found' } }, { status: 404 });
    if (!request.headers.get('authorization')) return Response.json({ error: { message: 'authorization required' } }, { status: 401 });
    return request.json().then((body: { input?: string | string[]; model?: string }) => {
      const inputs = Array.isArray(body.input) ? body.input : typeof body.input === 'string' ? [body.input] : null;
      if (!inputs) return Response.json({ error: { message: 'input must be a string or string array' } }, { status: 400 });
      return Response.json({
        object: 'list',
        data: inputs.map((input, index) => ({ object: 'embedding', index, embedding: embedding(input) })),
        model: body.model ?? 'deterministic-c1',
        usage: { prompt_tokens: inputs.reduce((sum, input) => sum + input.length, 0), total_tokens: inputs.reduce((sum, input) => sum + input.length, 0) },
      });
    }).catch(error => Response.json({ error: { message: String(error) } }, { status: 400 }));
  },
});
console.log(JSON.stringify({ status: 'ready', url: `http://127.0.0.1:${server.port}/v1`, dims }));
