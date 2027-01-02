/**
 * GBrain asks before it embeds only above one amount, `sync.cost_gate_min_usd`.
 *
 * 1. Protects: an embedding run at or below the amount starts without a question; above it, or without a price, it asks,
 *    and with nobody there it stops and names the setting. A model change counts: every vector it re-embeds is in the
 *    estimate, so re-embedding a whole brain still asks. `--all`, held pages, queued jobs, `doctor --remediate` and `onboard --auto` always ask.
 * 2. Fails when the estimate leaves out what `--stale` really embeds, when an unknown price counts as cheap, or when
 *    "don't ask again" is not saved.
 * 3. consent.test.ts pins the consent matrix without the amount; sync-cost-gate.serial.test.ts pins sync without a terminal.
 * 4. No new seam: the embedding transport stub counts provider calls.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run as runEmbedCli } from '../src/cli/commands/embed.ts';
import { remediateConsent, remediateFlags } from '../src/commands/doctor/remediate-consent.ts';
import { runFeatures } from '../src/commands/features.ts';
import { runJobs } from '../src/commands/jobs.ts';
import { runOnboard } from '../src/commands/onboard.ts';
import { agentContractCheck } from '../src/commands/doctor/checks/agent-contract.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests } from '../src/core/ai/gateway.ts';
import { ASK_ABOVE_KEY, askAboveFor, askToSpend } from '../src/core/ask-above.ts';
import { _resetCliExitVerdictForTests, currentExitCode } from '../src/core/cli-force-exit.ts';
import { isConsentRefusal, requireConsent, type ConsentEnv, type ConsentRefusal, type ConsentRequest } from '../src/core/consent.ts';
import { estimateEmbedBackfillUsd, planEmbedBackfill } from '../src/core/embed-consent.ts';
import { readReleaseAsk, RELEASE_ASK_KEY, RELEASED_USD_KEY } from '../src/core/embedding-release.ts';
import { currentEmbeddingSignature } from '../src/core/embedding.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runOversizedBackfill } from '../src/core/oversized-backfill.ts';
import { holdPageEmbedding } from '../src/core/page-embedding-budget.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { makeRemediationStep } from '../src/core/remediation-step.ts';
import type { RemediationPlan } from '../src/core/remediation/types.ts';
import { runInlineCostGate } from '../src/core/sync-cost-gate.ts';
import { withEnv } from './helpers/with-env.ts';

const DIMS = 1536;
const CHEAP = 'openai:text-embedding-3-small';

let engine: PGLiteEngine;
let home: string;
let embedCalls = 0;

function useModel(model: string) {
  configureGateway({ embedding_model: model, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test' } });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-ask-above-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});
beforeEach(async () => {
  _resetCliExitVerdictForTests();
  embedCalls = 0;
  useModel(CHEAP);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embedCalls++;
    return { embeddings: values.map(() => Array.from({ length: DIMS }, () => 0.01)), usage: { tokens: 1 } };
  }) as never);
  for (const key of [ASK_ABOVE_KEY, 'pricing.overrides', RELEASED_USD_KEY, RELEASE_ASK_KEY]) await engine.unsetConfig(key);
  await engine.executeRaw('DELETE FROM minion_jobs');
  await engine.executeRaw('DELETE FROM content_chunks');
  await engine.executeRaw('DELETE FROM pages');
  await importFromContent(engine, 'notes/one', '---\ntype: note\ntitle: One\n---\n# One\n\nA synthetic paragraph about a garden.\n', { noEmbed: true });
});
afterEach(() => {
  __setEmbedTransportForTests(null);
  resetGateway();
  _resetCliExitVerdictForTests();
  process.exitCode = 0;
});

/** One command with nobody at the terminal: the exit code it ends with and everything it printed. */
async function outcome(run: () => Promise<unknown>): Promise<{ exit: string; text: string }> {
  _resetCliExitVerdictForTests();
  const { log, error } = console;
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  const exit = process.exit;
  let text = '';
  const take = (chunk: unknown) => { text += `${String(chunk)}\n`; return true; };
  console.log = console.error = (...parts: unknown[]) => { take(parts.join(' ')); };
  process.stdout.write = process.stderr.write = take as typeof process.stdout.write;
  process.exit = ((code?: number) => { throw Object.assign(new Error('exit'), { exitCode: code }); }) as typeof process.exit;
  try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_NON_INTERACTIVE: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, run);
    return { exit: String(currentExitCode()), text };
  } catch (e) {
    const code = (e as { exitCode?: number }).exitCode;
    if (code === undefined) throw e;
    return { exit: String(code), text };
  } finally {
    console.log = log;
    console.error = error;
    process.stdout.write = out;
    process.stderr.write = err;
    process.exit = exit;
  }
}
const embed = (...args: string[]) => outcome(() => runEmbedCli(engine, args, { SELECTED_CONFIG_BY_ENGINE: new WeakMap() } as never));

/** Below what re-embedding the page of `embeddedWithOldModel` costs. */
const TINY_USD = 0.0005;

/** The page as a brain that was embedded with another model has it: 200,000 characters whose vectors are now stale. */
async function embeddedWithOldModel() {
  await engine.setConfig(ASK_ABOVE_KEY, String(TINY_USD));
  await engine.executeRaw(`UPDATE content_chunks SET chunk_text = repeat('a ', 100000), model = 'openai:old-model', embedding = ('[' || array_to_string(array_fill(0.01, ARRAY[${DIMS}]), ',') || ']')::vector`);
  await engine.executeRaw(`UPDATE pages SET embedding_signature = 'openai:old-model:${DIMS}'`);
}

const paid = (est_usd: number | null, over: Partial<ConsentRequest> = {}): ConsentRequest => ({
  command: 'demo', effects: ['paid'], actor: 'agent', what: 'Demo', why: 'Demo.', risk: 'Demo.', user_message: 'Run it?', argv: ['gbrain', 'demo'], args: [], est_usd, ...over,
});
const env = async (over: ConsentEnv = {}): Promise<ConsentEnv> => ({ interactive: false, preapprovals: {}, note: () => {}, askAbove: await askAboveFor(engine), ...over });
const ask = async (req: ConsentRequest, over?: ConsentEnv) => requireConsent(req, await env(over)).then(a => a.via as string, (e: unknown) => {
  if (!isConsentRefusal(e)) throw e;
  return 'asks';
});

describe('the amount', () => {
  test('$0.50 by default: at the amount a run starts, above it or without a price it asks', async () => {
    expect([await ask(paid(0.5)), await ask(paid(0.51)), await ask(paid(null))]).toEqual(['below_ask_amount', 'asks', 'asks']);
    await engine.setConfig(ASK_ABOVE_KEY, '3');
    expect([await ask(paid(3)), await ask(paid(3.01))]).toEqual(['below_ask_amount', 'asks']);
  });

  test('0 asks for every paid run, off never asks', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, '0');
    expect([await ask(paid(0.01)), await ask(paid(null))]).toEqual(['asks', 'asks']);
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    expect([await ask(paid(900)), await ask(paid(null))]).toEqual(['below_ask_amount', 'below_ask_amount']);
  });

  test('a setting that cannot be read asks', async () => {
    const broken = await askAboveFor({ getConfig: async () => { throw new Error('down'); }, setConfig: async () => {} });
    expect(await ask(paid(0.01), { askAbove: broken })).toBe('asks');
  });

  test('it never approves deleting, an amount GBrain cannot read, or a command that did not opt in', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    expect(await ask(paid(0.01, { effects: ['paid', 'destructive'], plan_hash: 'ph_1' }))).toBe('asks');
    expect(await ask(paid(0.01, { args: ['--max-usd', '1,50'] }))).toBe('asks');
    expect(await ask(paid(0.01), { askAbove: undefined })).toBe('asks');
  });
});

describe('the question', () => {
  const answer = (text: string | null, prompts: string[] = []): ConsentEnv => ({ interactive: true, readLine: async ({ prompt }) => {
    prompts.push(prompt);
    return text === null ? { kind: 'timeout' } : { kind: 'line', text };
  } });

  test('offers "don\'t ask again" and saves it only on that answer', async () => {
    const prompts: string[] = [];
    expect(await ask(paid(4), answer('y', prompts))).toBe('tty_prompt');
    expect(prompts[0]).toContain("[y/N, a = yes and don't ask again]");
    expect(await ask(paid(4), answer('n'))).toBe('asks');
    expect(await ask(paid(4), answer(null))).toBe('asks');
    expect(await engine.getConfig(ASK_ABOVE_KEY)).toBeNull();
    expect(await ask(paid(4), answer('a'))).toBe('tty_prompt');
    expect(await engine.getConfig(ASK_ABOVE_KEY)).toBe('off');
    expect(await ask(paid(4))).toBe('below_ask_amount');
  });

  test('a command that always asks does not offer it, and "a" is no yes there', async () => {
    const prompts: string[] = [];
    expect(await ask(paid(4), { ...answer('a', prompts), askAbove: undefined })).toBe('asks');
    expect(prompts[0]).toEndWith('[y/N] ');
  });

  test('a choice that cannot be saved still runs this time and says so', async () => {
    const notes: string[] = [];
    const stopAsking = async () => { throw new Error('read-only brain'); };
    expect(await askToSpend('Proceed?', { stopAsking, readLine: async () => ({ kind: 'line', text: 'a' }), note: l => notes.push(l) })).toBe('yes');
    expect(notes.join()).toContain('read-only brain');
  });

  test('with nobody there the refusal names the setting and how to stop the questions', async () => {
    const refusal = await requireConsent(paid(4), await env()).then(() => null, (e: ConsentRefusal) => e);
    expect(refusal?.consent.message).toContain('above $0.50');
    expect(refusal?.consent.message).toContain(ASK_ABOVE_KEY);
    expect(refusal?.consent.suggestion).toContain(`gbrain config set ${ASK_ABOVE_KEY} off`);
  });

  test('gbrain sync asks the same way', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, '0');
    const tty = [process.stdin.isTTY, process.stdout.isTTY];
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-ask-above-sync-'));
    await Bun.write(join(dir, 'a.md'), '# A\n\nSome text to embed.\n');
    const gate = async (text: string | null, agent = false) => {
      let action = '';
      const { text: printed } = await outcome(async () => {
        process.stdin.isTTY = process.stdout.isTTY = true;
        action = await withEnv({ GBRAIN_NON_INTERACTIVE: undefined, ...(agent ? { GBRAIN_INTERACTIVE: undefined, CI: 'true' } : { GBRAIN_INTERACTIVE: '1' }) }, async () => (await runInlineCostGate(engine, {
          sources: [{ local_path: dir, config: {}, last_commit: null, chunker_version: null }], mode: 'inline', dryRun: false, jsonOut: false, yesFlag: false, full: false,
          label: 'sync', workerSurface: { status: 'no_worker_surface' } as never, autoSubmitEnabled: true, readLine: answer(text).readLine,
        })).action);
      });
      return { action, printed };
    };
    try {
      expect((await gate('n')).action).toBe('stop');
      const silent = await gate(null);
      expect(silent.action).toBe('stop');
      expect(silent.printed).toContain(`gbrain config set ${ASK_ABOVE_KEY} off`);
      expect((await gate(null, true)).action).toBe('proceed');
      expect((await gate('a')).action).toBe('proceed');
      expect(await engine.getConfig(ASK_ABOVE_KEY)).toBe('off');
    } finally {
      [process.stdin.isTTY, process.stdout.isTTY] = tty as [boolean, boolean];
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gbrain embed', () => {
  test('a small backlog is embedded without a question', async () => {
    const r = await embed('--stale');
    expect(r.exit).toBe('0');
    expect(embedCalls).toBeGreaterThan(0);
  });

  test('a model change asks when re-embedding everything costs more, though no vector is missing', async () => {
    await embeddedWithOldModel();
    expect(await estimateEmbedBackfillUsd(engine, {})).toBeGreaterThan(TINY_USD);
    const r = await embed('--stale');
    expect(r.exit).toBe('3');
    expect(r.text).toContain(ASK_ABOVE_KEY);
    expect(embedCalls).toBe(0);
  }, 60_000);

  test('the estimate counts what --stale embeds: no held page, no embed_skip page, unstamped pages only when asked for', async () => {
    await embeddedWithOldModel();
    await engine.executeRaw(`UPDATE pages SET embedding_signature = NULL`);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
    expect(await estimateEmbedBackfillUsd(engine, { includeNullSignature: true })).toBeGreaterThan(TINY_USD);
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{"embed_skip":true}'::jsonb`);
    expect(await estimateEmbedBackfillUsd(engine, { includeNullSignature: true })).toBe(0);
    await engine.executeRaw(`UPDATE pages SET frontmatter = '{}'::jsonb, embedding_signature = $1`, [currentEmbeddingSignature()]);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
  }, 60_000);

  test('--all and --held always ask, also when the setting is off', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    for (const args of [['--all'], ['--held']]) {
      const r = await embed(...args);
      expect({ args, exit: r.exit }).toEqual({ args, exit: '3' });
      expect(r.text).not.toContain(ASK_ABOVE_KEY);
    }
    expect(embedCalls).toBe(0);
  });

  test('the estimate counts takes without a vector and a long page that has no chunks yet', async () => {
    await engine.executeRaw(`UPDATE content_chunks SET embedding = ('[' || array_to_string(array_fill(0.01, ARRAY[${DIMS}]), ',') || ']')::vector`);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
    await engine.executeRaw(`INSERT INTO takes (page_id, row_num, claim, kind, holder) SELECT id, 1, repeat('a claim ', 25000), 'take', 'world' FROM pages`);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBeGreaterThan(TINY_USD);
    await engine.setConfig(ASK_ABOVE_KEY, String(TINY_USD));
    expect((await embed('--stale')).exit).toBe('3');
    expect(embedCalls).toBe(0);
    await engine.executeRaw('DELETE FROM takes');
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
    await engine.executeRaw('DELETE FROM content_chunks');
    await engine.executeRaw(`UPDATE pages SET body_bytes = 2000000`);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBeGreaterThan(0.01);
  });

  /** Text changed under its vectors: the plan sees nothing to embed, the run finds it. */
  async function changedUnderItsVectors() {
    await embeddedWithOldModel();
    await engine.executeRaw(`UPDATE content_chunks SET model = 'text-embedding-3-small', embedded_at = now(), embedded_text_hash = md5('older')`);
    await engine.executeRaw(`UPDATE pages SET embedding_signature = $1`, [currentEmbeddingSignature()]);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
  }

  test('a run that finds more than it first counted asks before it sends anything', async () => {
    await changedUnderItsVectors();
    const r = await embed('--stale');
    expect(r.exit).toBe('3');
    expect(r.text).toContain('More text needs embedding than first counted');
    expect(r.text).toContain(ASK_ABOVE_KEY);
    expect(embedCalls).toBe(0);
    expect((await embed('--stale', '--yes')).exit).toBe('0');
    expect(embedCalls).toBeGreaterThan(0);
  }, 60_000);

  /** A long page of an earlier gbrain (between $0.50 and $5 at this rate; a note costs cents), then what a nightly run without a terminal does. */
  async function longPage(over: { mark?: boolean; hold?: boolean }) {
    await engine.setConfig('pricing.overrides', JSON.stringify({ [CHEAP]: { input: 1000, output: 0 } }));
    await engine.executeRaw(`UPDATE content_chunks SET embedding = ('[' || array_to_string(array_fill(0.01, ARRAY[${DIMS}]), ',') || ']')::vector, model = 'text-embedding-3-small', embedded_at = now(), embedded_text_hash = md5(chunk_text)`);
    await importFromContent(engine, 'chats/long', `---\ntype: note\ntitle: Long\n---\n# Long\n\n${'alice-example met acme-example. '.repeat(250)}\n`, { noEmbed: true });
    const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'chats/long'");
    if (over.mark) {
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"embed_skip":{"reason":"oversized","bytes":1500000}}'::jsonb WHERE id = $1`, [page!.id]);
      await engine.executeRaw('UPDATE pages SET text_projection_revision = knowledge_revision WHERE id = $1', [page!.id]);
    }
    if (over.hold) await holdPageEmbedding(engine, page!.id, 'archive_backfill');
    const missing = async () => (await engine.executeRaw<{ slug: string }>('SELECT DISTINCT p.slug FROM pages p JOIN content_chunks c ON c.page_id = p.id WHERE c.embedding IS NULL ORDER BY 1')).map(row => row.slug);
    let night = 0;
    const nightly = async () => {
      night++;
      await importFromContent(engine, `notes/night-${night}`, `---\ntype: note\ntitle: Night\n---\n# Night\n\nNote ${night}.\n`, { noEmbed: true });
      return { exit: (await embed('--stale')).exit, missing: await missing() };
    };
    return { nightly, missing };
  }
  const EMBEDDED = { exit: '0', missing: [] }, WAITS = { exit: '0', missing: ['chats/long'] };

  for (const how of [{ hold: true }, { mark: true }]) {
    test(`a nightly run goes on, and embeds a long page that opened without a question (${Object.keys(how)[0]})`, async () => {
      const { nightly } = await longPage(how);
      expect([await nightly(), await nightly(), await nightly()]).toEqual([WAITS, EMBEDDED, EMBEDDED]);
      expect(await estimateEmbedBackfillUsd(engine, {})).toBe(0);
    }, 120_000);
  }

  test('what was not waiting when the page opened counts again: another model, and text added later', async () => {
    const { nightly } = await longPage({ hold: true });
    expect([await nightly(), await nightly()]).toEqual([WAITS, EMBEDDED]);
    await engine.executeRaw("UPDATE pages SET embedding_signature = 'other:model:3' WHERE slug = 'chats/long'");
    await engine.executeRaw("UPDATE content_chunks SET model = 'other-model' WHERE page_id = (SELECT id FROM pages WHERE slug = 'chats/long')");
    expect((await nightly()).exit).toBe('3');

    await engine.executeRaw('DELETE FROM pages');
    const grown = await longPage({ hold: true });
    expect(await grown.nightly()).toEqual(WAITS);
    await importFromContent(engine, 'chats/long', `---\ntype: note\ntitle: Long\n---\n# Long\n\n${'charlie-example met widget-co. '.repeat(250)}\n`, { noEmbed: true });
    expect((await grown.nightly()).exit).toBe('3');
  }, 120_000);

  test('a page whose embedding failed, or that waited for weeks after it opened, does not stop the next nights', async () => {
    const { nightly } = await longPage({ hold: true });
    expect(await nightly()).toEqual(WAITS);
    const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'chats/long'");
    await engine.executeRaw("UPDATE content_chunks SET embedding_pending_since = embedding_pending_since - interval '20 days' WHERE page_id = $1", [page!.id]);
    await engine.executeRaw("UPDATE page_embedding_budget SET updated_at = updated_at - interval '19 days' WHERE page_id = $1", [page!.id]);
    const started = await engine.reservePageEmbedding(page!.id, { approved: false, approvedCapUsd: null, configuredCapUsd: 10, signature: null, chunks: [{ chunkIndex: 0, costUsd: 0.1 }], junk: { reason: null } });
    expect(started.kind).toBe('grant');
    expect(await nightly()).toEqual(EMBEDDED);
  }, 120_000);

  test('a page cut into passages only after it opened does not stop the next nights either, before or after its first call', async () => {
    const { nightly } = await longPage({ hold: true });
    expect(await nightly()).toEqual(WAITS);
    const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'chats/long'");
    await engine.executeRaw('UPDATE content_chunks SET embedding_pending_since = now() WHERE page_id = $1', [page!.id]);
    const asks = async () => (await planEmbedBackfill(engine, { sourceId: undefined })).ask_usd ?? 0;
    expect(await asks()).toBeLessThan(0.01);
    await engine.reservePageEmbedding(page!.id, { approved: false, approvedCapUsd: null, configuredCapUsd: 10, signature: null, chunks: [{ chunkIndex: 0, costUsd: 0.1 }], junk: { reason: null } });
    expect(await asks()).toBeLessThan(0.01);
    expect(await nightly()).toEqual(EMBEDDED);
  }, 120_000);

  test('another model counts again for what had not begun, and for the rest of a page that had', async () => {
    const { nightly } = await longPage({ hold: true });
    expect(await nightly()).toEqual(WAITS);
    const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = 'chats/long'");
    const signature = currentEmbeddingSignature()!;
    const ask = async () => (await planEmbedBackfill(engine, { sourceId: undefined })).ask_usd ?? 0;
    const row = (sig: string) => engine.executeRaw('UPDATE page_embedding_budget SET embedding_signature = $2 WHERE page_id = $1', [page!.id, sig]);
    const both = async () => { await row('other:model:3'); const other = await ask(); await row(signature); return [other > 0.5, await ask() < 0.01]; };
    const [opened] = await engine.executeRaw<{ embedding_signature: string }>('SELECT embedding_signature FROM page_embedding_budget WHERE page_id = $1', [page!.id]);
    expect(opened!.embedding_signature).toBe(signature);
    expect(await both()).toEqual([true, true]);
    await engine.reservePageEmbedding(page!.id, { approved: false, approvedCapUsd: null, configuredCapUsd: 10, signature, chunks: [{ chunkIndex: 0, costUsd: 0.1 }], junk: { reason: null } });
    expect(await both()).toEqual([true, true]);
    expect(await nightly()).toEqual(EMBEDDED);
  }, 120_000);

  test('text added later, and another model, still count after a run with a limit embedded a part of them', async () => {
    const part = (id: number, signature: string) => engine.reservePageEmbedding(id, { approved: false, approvedCapUsd: null, configuredCapUsd: 10, signature, chunks: [{ chunkIndex: 0, costUsd: 0.1 }], junk: { reason: null } });
    const { nightly } = await longPage({ hold: true });
    expect([await nightly(), await nightly()]).toEqual([WAITS, EMBEDDED]);
    const [page] = await engine.executeRaw<{ id: number; signature: string }>("SELECT p.id, b.embedding_signature AS signature FROM pages p JOIN page_embedding_budget b ON b.page_id = p.id WHERE p.slug = 'chats/long'");
    await importFromContent(engine, 'chats/long', `---\ntype: note\ntitle: Long\n---\n# Long\n\n${'charlie-example met widget-co. '.repeat(250)}\n`, { noEmbed: true });
    expect((await part(page!.id, page!.signature)).kind).toBe('grant');
    expect((await nightly()).exit).toBe('3');

    await engine.executeRaw('UPDATE content_chunks SET embedding = NULL, embedding_pending_since = now() WHERE page_id = $1', [page!.id]);
    expect((await part(page!.id, 'other:model:3')).kind).toBe('grant');
    expect((await nightly()).exit).toBe('3');

    // A page of up to 1 MiB takes no reservation, so its row still says when it opened.
    await engine.executeRaw("UPDATE page_embedding_budget SET reason = 'released', updated_at = now() - interval '1 day' WHERE page_id = $1", [page!.id]);
    await engine.executeRaw("UPDATE pages SET updated_at = now() - interval '2 days' WHERE id = $1", [page!.id]);
    expect((await nightly()).exit).toBe('3');
  }, 120_000);

  test('the same after gbrain reindex --oversized', async () => {
    const { nightly, missing } = await longPage({ mark: true });
    expect((await runOversizedBackfill(engine)).reindexed).toBe(1);
    expect(await missing()).toEqual(['chats/long']);
    expect(await estimateEmbedBackfillUsd(engine, {})).toBeGreaterThan(0.5);
    expect([await nightly(), await nightly()]).toEqual([EMBEDDED, EMBEDDED]);
  }, 120_000);

  test('an amount the owner set holds for a page with an old mark too: it waits, the agent is asked, new notes go on', async () => {
    for (const reindex of [false, true]) {
      await engine.executeRaw('DELETE FROM pages');
      const { nightly } = await longPage({ mark: true });
      await engine.setConfig(ASK_ABOVE_KEY, '0.4');
      if (reindex) await runOversizedBackfill(engine);
      expect([await nightly(), await nightly()]).toEqual([WAITS, WAITS]);
      expect(await readReleaseAsk(engine)).toMatchObject({ pages: 1 });
      await engine.setConfig(ASK_ABOVE_KEY, '0');
      expect((await nightly()).exit).toBe('3');
      await engine.setConfig(ASK_ABOVE_KEY, '5');
      expect([await nightly(), await nightly()]).toEqual([WAITS, EMBEDDED]);
    }
  }, 120_000);

  test('features --auto-fix stops there too', async () => {
    await importFromContent(engine, 'notes/two', '---\ntype: note\ntitle: Two\n---\n# Two\n\nAnother synthetic paragraph.\n', { noEmbed: true });
    await engine.executeRaw(`UPDATE content_chunks SET embedding = ('[' || array_to_string(array_fill(0.01, ARRAY[${DIMS}]), ',') || ']')::vector, chunk_text = repeat('a ', 100000),
      model = 'text-embedding-3-small', embedded_at = now(), embedded_text_hash = md5('older') WHERE page_id = (SELECT id FROM pages WHERE slug = 'notes/one')`);
    await engine.executeRaw(`UPDATE pages SET embedding_signature = $1`, [currentEmbeddingSignature()]);
    await engine.setConfig(ASK_ABOVE_KEY, String(TINY_USD));
    const r = await outcome(() => runFeatures(engine, ['--auto-fix', '--json']));
    expect(r.text).toContain('More text needs embedding than first counted');
    expect(embedCalls).toBe(0);
  }, 60_000);

  test('an option after -- is refused, so nothing runs that the estimate left out', async () => {
    await embeddedWithOldModel();
    await expect(embed('--stale', '--', '--include-null-signature')).rejects.toMatchObject({ code: 'invalid_params' });
    expect(embedCalls).toBe(0);
  });

  test('a queued run always asks: it embeds what waits when a worker takes it', async () => {
    await engine.setConfig(ASK_ABOVE_KEY, 'off');
    for (const params of ['{"stale":true}', '{"all":1}']) {
      expect((await outcome(() => runJobs(engine, ['submit', 'embed', '--params', params]))).exit).toBe('3');
    }
    expect(await engine.executeRaw('SELECT id FROM minion_jobs')).toEqual([]);
  });
});

test('doctor --remediate and onboard --auto always ask: their plan can grow while it runs', async () => {
  await engine.setConfig(ASK_ABOVE_KEY, 'off');
  expect((await outcome(() => runOnboard(engine, ['--auto', '--target-score', '0']))).exit).toBe('2');
  const free = { brain_score_current: 50, est_total_seconds: 1, est_total_usd_cost: 0, plan: [{ step: 1, ...makeRemediationStep({
    id: 'x.extract-ner', job: 'extract-ner', params: {}, severity: 'medium', est_seconds: 1, est_usd_cost: 0, rationale: 'synthetic', status: 'remediable' }) }] } as unknown as RemediationPlan;
  let auth: unknown;
  expect((await outcome(async () => { auth = await remediateConsent(engine, ['--remediate'], remediateFlags([]), free); })).exit).toBe('3');
  expect(auth).toBeNull();
  expect(embedCalls).toBe(0);
});

test('doctor does not report a paid run that stopped to ask, and still reports a refused install', () => {
  const ts = new Date().toISOString();
  const refused = (effects: ['paid'] | ['persistent_install'] | ['paid', 'destructive']) => ({ ts, command: 'embed', transport: 'cli' as const, code: 'confirmation_required', effects, outcome: 'refused' as const });
  expect(agentContractCheck([refused(['paid'])])).toMatchObject({ status: 'ok', details: { consent_refused: 0 } });
  for (const effects of [['persistent_install'], ['paid', 'destructive']] as const) {
    expect(agentContractCheck([refused(effects as never)])).toMatchObject({ status: 'warn', details: { consent_refused: 1 } });
  }
});
