/** A made-up embedding model that costs nothing. It answers as an OpenAI one does, with the places that `vectorOf` gives. Usage: bun scripts/rust-next-scale/model.ts <port> */
import { vectorOf } from './brain.ts';

export function serveModel(port = 0) {
  return Bun.serve({
    port, hostname: '127.0.0.1', idleTimeout: 0,
    async fetch(request) {
      const { input, model } = await request.json() as { input: string | string[]; model: string };
      const texts = typeof input === 'string' ? [input] : input;
      return Response.json({ object: 'list', model, usage: { prompt_tokens: 0, total_tokens: 0 }, data: texts.map((t, index) => ({ object: 'embedding', index, embedding: Array.from(vectorOf(t), x => Math.round(x * 1e6) / 1e6) })) });
    },
  });
}

if (import.meta.main) console.log(`http://127.0.0.1:${serveModel(Number(process.argv[2] ?? 0)).port}/v1`);
