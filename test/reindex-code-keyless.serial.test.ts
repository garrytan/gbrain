/**
 * A brain set up keyless (`init --no-embedding`) has no embedding model, so
 * `gbrain reindex-code` used to stop on "This brain has no explicit embedding
 * model" and every caller that runs it after a code sync (a sync orchestrator
 * pinning the checkout afterwards) failed with it. On such a brain the rebuild
 * is the free text-and-symbol one (--no-embed); a brain with embeddings on
 * keeps the paid embed path and its consent gate.
 *
 * Serial: configureGateway/resetGateway mutate module-level gateway state.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runReindexCode, runReindexCodeCli } from '../src/commands/reindex-code.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';

let engine: PGLiteEngine;

async function capture(fn: () => Promise<void>): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = [], err: string[] = [];
  const log = console.log, error = console.error, write = process.stderr.write.bind(process.stderr);
  console.log = (...a: unknown[]) => { out.push(a.join(' ')); };
  console.error = (...a: unknown[]) => { err.push(a.join(' ')); };
  process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
  try { await fn(); } finally { console.log = log; console.error = error; process.stderr.write = write; }
  return { stdout: out.join('\n'), stderr: err.join('\n') };
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  configureGateway({ embedding_identity_unverified: true, env: {} });
  await engine.putPage('src-alpha-ts', {
    type: 'code', page_kind: 'code', title: 'src/alpha.ts (typescript)',
    compiled_truth: 'export function alpha(name: string) {\n  return name;\n}\n', timeline: '',
    frontmatter: { language: 'typescript', file: 'src/alpha.ts' },
  });
}, 30_000);

afterAll(async () => {
  await engine.disconnect();
  resetGateway();
});

describe('reindex-code on a keyless brain', () => {
  test('a keyless brain rebuilds code pages for free instead of refusing', async () => {
    await engine.setConfig('embedding_disabled', 'true');
    const result = await runReindexCode(engine, { yes: true, force: true });
    expect(result.status).toBe('ok');
    expect(result.failed).toBe(0);
    expect(result.reindexed + result.skipped).toBe(1);
  });

  test('a brain with embeddings on keeps the paid embed path and its consent gate', async () => {
    await engine.setConfig('embedding_disabled', 'false');
    const { stdout, stderr } = await capture(() => runReindexCodeCli(engine, ['--force', '--yes']));
    expect(stderr).toContain('[consent] reindex-code');
    expect(stderr).not.toContain('Embeddings are disabled on this brain');
    expect(stdout).toContain('1 failed');
  });

  test('the CLI says so and skips the paid confirmation', async () => {
    await engine.setConfig('embedding_disabled', 'true');
    const { stdout, stderr } = await capture(() => runReindexCodeCli(engine, ['--force']));
    expect(stdout).toContain('reindex-code: ');
    expect(stdout).toContain('0 failed');
    expect(stderr).toContain('Embeddings are disabled on this brain');
    expect(stderr).not.toContain('confirmation_required');
  });
});
