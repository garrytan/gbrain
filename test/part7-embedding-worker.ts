import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as gateway from '../src/core/ai/gateway.ts';
import * as caller from '../src/core/embed-facts.ts';
const engine = new PGLiteEngine(); const calls: unknown[][] = [];
try {
  await engine.connect({}); await engine.initSchema();
  const sourceId = 'embedding-caller';
  await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]);
  gateway.configureGateway({ embedding_model: 'openai:text-embedding-3-small', embedding_dimensions: 1024, env: { OPENAI_API_KEY: 'test-key' } });
  await engine.setConfig('embedding_model', 'openai:text-embedding-3-small'); await engine.setConfig('embedding_dimensions', '1024'); await engine.setConfig('embedding_disabled', 'false');
  gateway.__setEmbedTransportForTests(async ({ values }: { values: string[] }) => ({ values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(1024).fill(0.25)) }) as never);
  const fact = await engine.insertFact({ fact: 'Embed this caller output fact', source: 'caller', kind: 'fact', visibility: 'world' }, { source_id: sourceId });
  {
    let censusCalls = 0;
    const intercepted = engine as unknown as Record<string, (...args: unknown[]) => unknown>;
    const census = intercepted.readStaleFactEmbeddingCensus.bind(engine);
    intercepted.readStaleFactEmbeddingCensus = async (...args: unknown[]) => ++censusCalls === 1 ? census(...args) : { count: 0, lastId: '0' };
    intercepted.installFactEmbeddings = async (...args: unknown[]) => { calls.push(args); return { installed: 1 }; };
  }
  const output = await caller.embedStaleFacts(engine as never, { sourceId, yes: true, maxCostUsd: 1, maxFacts: 1 }, { engine: 'pglite', embedding_disabled: false } as never);
  console.log(`PART7_EMBED_CAPTURE:${JSON.stringify({ output, calls, factId: fact.id })}`);
} catch (error) { console.error(error); process.exitCode = 1; }
finally { gateway.__setEmbedTransportForTests(null); gateway.resetGateway(); await engine.disconnect().catch(() => {}); setTimeout(() => process.exit(process.exitCode ?? 0), 0); }
