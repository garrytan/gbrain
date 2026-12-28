/**
 * GST-5451 — Auto-mention common-word/stopword gate, ignore-list enforcement on
 * existing pages, and safe batched dry-run-first pruning of noisy plain-text
 * auto-mention edges.
 *
 * Red-first coverage:
 *   1. Single-word common English words / stopwords / generic nouns (including
 *      punctuated "this." and capitalized sentence/heading starts like "## Status"
 *      and "**Source:**") are suppressed from plain-text auto-mentions.
 *   2. Multi-word titles ("Acme Corp", "Open Source Initiative") and distinctive
 *      single-word titles ("Kubernetes", "Anthropic") continue to auto-link.
 *   3. Config allowlist (`mentions.allow`) opts a single-word common word or
 *      built-in ignore-list brand back in; explicit `mentions.ignore` still wins.
 *   4. `DEFAULT_IGNORE_LIST` and `mentions.ignore` override existing pages.
 *   5. Explicit `[[wikilinks]]`, `[markdown](links)`, manual `add_link`,
 *      `mcp-remote-mention`, and `typed_ner` edges are unaffected.
 *   6. `gbrain repair prune-noisy-mentions` is dry-run by default, mutates only
 *      with `--apply`, strictly targets `link_type='mentions' AND link_source='mentions'`
 *      plain edges whose targets fail the updated gate, deletes in bounded batches
 *      (`--batch-size`), resumes safely after interruption, preserves targets with
 *      surviving aliases, works on repo-less and git-backed brains without modifying
 *      files, and is `explicit_only` (never run by `--all`).
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { buildGazetteer, findMentionedEntities, type DroppedName } from '../src/core/by-mention.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';
import { explainMention } from '../src/commands/extract-mentions-explain.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { AUTO_REPAIR_REGISTRY, EXPLICIT_REPAIR_REGISTRY } from '../src/core/repair/registry.ts';
import { REPAIR_KINDS, resolveRepairScope, runRepair } from '../src/core/repair/core.ts';
import { runMentionPass } from '../src/core/mentions/pass.ts';
import { withEnv } from './helpers/with-env.ts';

let engine: PGLiteEngine;
const home = mkdtempSync(join(tmpdir(), 'gbrain-noisy-mentions-'));

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
  rmSync(home, { recursive: true, force: true });
});

beforeEach(async () => {
  await engine.executeRaw('DELETE FROM links');
  await engine.executeRaw('DELETE FROM page_aliases');
  await engine.executeRaw('DELETE FROM mention_gazetteer_entries');
  await engine.executeRaw('DELETE FROM page_mention_state');
  await engine.executeRaw('DELETE FROM mention_index_status');
  await engine.executeRaw('DELETE FROM op_checkpoints');
  await engine.executeRaw('DELETE FROM pages');
  for (const key of ['mentions.ignore', 'mentions.allow', 'mentions.exclude_slugs', 'mentions.auto_link', 'auto_link']) {
    await engine.unsetConfig(key);
  }
});

async function seedEntity(slug: string, title: string, type = 'company', extra: { frontmatter?: Record<string, unknown>; body?: string } = {}): Promise<void> {
  await engine.putPage(slug, {
    type,
    title,
    compiled_truth: extra.body ?? `Profile for ${title}.`,
    timeline: '',
    frontmatter: extra.frontmatter ?? {},
  });
}

async function captureRepairCli(args: string[]): Promise<string> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
  try {
    await withEnv({ GBRAIN_HOME: home }, () => runRepairCommand(engine, args));
  } finally {
    console.log = orig;
  }
  return lines.join('\n');
}

describe('Deliverable 1: common-word, stopword & punctuation gate on single-word titles', () => {
  test('suppresses common English words, punctuated tokens, and pure numbers even when capitalized in headings/sentences', async () => {
    const noisyTitles: Array<[string, string]> = [
      ['companies/status', 'Status'],
      ['companies/source', 'Source'],
      ['companies/type', 'Type'],
      ['companies/just', 'Just'],
      ['companies/time', 'Time'],
      ['companies/first', 'FIRST'],
      ['companies/when', 'When'],
      ['companies/every', 'Every'],
      ['companies/here', 'Here'],
      ['companies/same', 'Same'],
      ['companies/batch', 'Batch'],
      ['companies/better', 'Better'],
      ['companies/around', 'Around'],
      ['companies/open', 'Open'],
      ['companies/today', 'TODAY'],
      ['companies/this-dot', 'this.'],
      ['companies/onboarding', 'onboarding'],
      ['people/father', 'father'],
      ['people/mother', 'mother'],
      ['companies/year-2026', '2026'],
      ['companies/punct-only', '---.'],
      ['companies/contraction', "don't"],
    ];
    for (const [slug, title] of noisyTitles) {
      await seedEntity(slug, title, slug.startsWith('people/') ? 'person' : 'company');
    }
    // Control entities that MUST still auto-link:
    await seedEntity('companies/acme-corp', 'Acme Corp');
    await seedEntity('companies/open-source-init', 'Open Source Initiative');
    await seedEntity('companies/kubernetes', 'Kubernetes');
    await seedEntity('companies/anthropic', 'Anthropic');

    const dropped: DroppedName[] = [];
    const gazetteer = await buildGazetteer(engine, { dropped });

    const body = [
      '## Status',
      '**Source:** internal brief. Type of update: First pass.',
      'When every team is here around the same time, today feels better.',
      'Just open this batch during onboarding with my father and mother.',
      "We don't expect 2026 to slip.",
      'Acme Corp and Open Source Initiative deployed Kubernetes and Anthropic.',
    ].join('\n');

    const mentions = findMentionedEntities(body, gazetteer, {
      fromSlug: 'notes/weekly-brief',
      fromSourceId: 'default',
    });

    expect(mentions.map(m => m.slug).sort()).toEqual([
      'companies/acme-corp',
      'companies/anthropic',
      'companies/kubernetes',
      'companies/open-source-init',
    ]);

    const droppedSlugs = new Set(dropped.filter(d => d.origin === 'title').map(d => d.slug));
    for (const [slug] of noisyTitles) {
      expect(droppedSlugs.has(slug)).toBe(true);
    }
  });

  test('mentions.allow opts a single-word common word back in; mentions.ignore still wins over mentions.allow', async () => {
    await seedEntity('companies/status', 'Status');
    await seedEntity('companies/open', 'Open');
    const before = await buildGazetteer(engine);
    expect(before.has('status')).toBe(false);
    expect(before.has('open')).toBe(false);
    await engine.setConfig('mentions.allow', 'Status, Open');
    await engine.setConfig('mentions.ignore', 'Open');

    const g = await buildGazetteer(engine);
    expect(g.has('status')).toBe(true);
    expect(g.has('open')).toBe(false);

    const mentions = findMentionedEntities('Check Status and Open issues.', g, {
      fromSlug: 'notes/n1',
      fromSourceId: 'default',
    });
    expect(mentions.map(m => m.slug)).toEqual(['companies/status']);
  });

  test('multi-word aliases on a common-word-titled page still auto-link while the bare title is suppressed', async () => {
    await seedEntity('companies/status', 'Status', 'company', {
      frontmatter: { aliases: ['Status Cloud Technologies'] },
    });
    await engine.setPageAliases('companies/status', 'default', ['Status Cloud Technologies']);

    const g = await buildGazetteer(engine);
    const bare = findMentionedEntities('## Status\nEverything is on track.', g, {
      fromSlug: 'notes/n1',
      fromSourceId: 'default',
    });
    expect(bare).toEqual([]);

    const aliasHit = findMentionedEntities('Met with Status Cloud Technologies today.', g, {
      fromSlug: 'notes/n2',
      fromSourceId: 'default',
    });
    expect(aliasHit.map(m => m.slug)).toEqual(['companies/status']);
  });

  test('extract mentions --explain reports common_word for suppressed common-word single-word titles', async () => {
    await seedEntity('companies/status', 'Status');
    const r = await explainMention(engine, 'Status');
    expect(r.reason).toBe('common_word');
    expect(r.message).toContain('mentions.allow');
  });
});

describe('Deliverable 2: DEFAULT_IGNORE_LIST and custom denylist override existing pages', () => {
  test('DEFAULT_IGNORE_LIST suppresses existing pages unless opted in via mentions.allow', async () => {
    for (const brand of ['Apple', 'Amazon', 'Square', 'Stripe', 'Box', 'Meta', 'Target', 'Oracle']) {
      await seedEntity(`companies/${brand.toLowerCase()}`, brand);
    }
    await seedEntity('companies/acme-example', 'Acme Example');

    const dropped: DroppedName[] = [];
    const g = await buildGazetteer(engine, { dropped });
    for (const brand of ['apple', 'amazon', 'square', 'stripe', 'box', 'meta', 'target', 'oracle']) {
      expect(g.has(brand)).toBe(false);
    }
    expect(g.has('acme')).toBe(true);

    const mentions = findMentionedEntities(
      'Apple, Amazon, Square, Stripe, Box, Meta, Target, Oracle, and Acme Example met.',
      g,
      { fromSlug: 'notes/brands', fromSourceId: 'default' },
    );
    expect(mentions.map(m => m.slug)).toEqual(['companies/acme-example']);

    // Opting one brand in via mentions.allow enables plain-text auto-linking for that brand only.
    await engine.setConfig('mentions.allow', 'Stripe');
    const gAllowed = await buildGazetteer(engine);
    expect(gAllowed.has('stripe')).toBe(true);
    expect(gAllowed.has('apple')).toBe(false);
  });

  test('explicit [[wikilinks]] and [markdown](links) to ignored/common-word pages remain unaffected', async () => {
    await seedEntity('companies/apple', 'Apple');
    await seedEntity('companies/status', 'Status');
    const resolver = makeResolver(engine, { mode: 'live', sourceId: 'default' });
    const body = 'See [[companies/apple]] and [Status](companies/status) for details.';
    const extracted = await extractPageLinks('notes/doc', body, {}, 'note', resolver);
    expect(extracted.candidates.map(c => c.targetSlug).sort()).toEqual(['companies/apple', 'companies/status']);
  });
});

describe('Deliverable 3: safe, batched, dry-run-first prune-noisy-mentions repair', () => {
  test('registered as explicit_only and never runs under --all', () => {
    expect(REPAIR_KINDS as readonly string[]).toContain('prune-noisy-mentions');
    expect(EXPLICIT_REPAIR_REGISTRY.map(s => s.kind)).toContain('prune-noisy-mentions');
    expect(AUTO_REPAIR_REGISTRY.map(s => s.kind)).not.toContain('prune-noisy-mentions');
  });

  test('dry-run reports candidate counts and top noisy targets without mutating; --apply deletes in batches while preserving all other edges', async () => {
    // Seed noisy target pages + clean target pages + source notes (repo-less brain).
    await seedEntity('companies/status', 'Status');
    await seedEntity('companies/this-dot', 'this.');
    await seedEntity('companies/apple', 'Apple');
    await seedEntity('companies/kubernetes', 'Kubernetes');
    await seedEntity('companies/status-aliased', 'Status', 'company', {
      frontmatter: { aliases: ['Status Cloud Technologies'] },
    });
    await engine.setPageAliases('companies/status-aliased', 'default', ['Status Cloud Technologies']);

    for (let i = 1; i <= 5; i++) {
      await engine.putPage(`notes/n${i}`, {
        type: 'note', title: `Note ${i}`, compiled_truth: 'body', timeline: '', frontmatter: {},
      });
    }

    // Seed polluted plain-text auto-mentions (5 to Status, 4 to this., 3 to Apple).
    const polluted: Array<{ from_slug: string; to_slug: string }> = [];
    for (let i = 1; i <= 5; i++) polluted.push({ from_slug: `notes/n${i}`, to_slug: 'companies/status' });
    for (let i = 1; i <= 4; i++) polluted.push({ from_slug: `notes/n${i}`, to_slug: 'companies/this-dot' });
    for (let i = 1; i <= 3; i++) polluted.push({ from_slug: `notes/n${i}`, to_slug: 'companies/apple' });
    await engine.addLinksBatch(polluted.map(e => ({
      from_slug: e.from_slug, to_slug: e.to_slug, link_type: 'mentions', link_source: 'mentions', context: 'auto',
      from_source_id: 'default', to_source_id: 'default',
    })));

    // Seed edges that MUST NEVER BE DELETED:
    // 1. Valid auto-mention to distinctive entity ("Kubernetes")
    // 2. Explicit markdown link to "Status"
    // 3. Explicit wikilink-resolved link to "Apple"
    // 4. Manual add_link to "this."
    // 5. Remote explicit link (mcp-remote-mention) to "Status"
    // 6. Typed edge (non-mentions link_type) with link_source='mentions' + typed_ner to "Apple"
    // 7. Auto-mention to "status-aliased" (target has surviving multi-word alias in gazetteer)
    await engine.addLinksBatch([
      { from_slug: 'notes/n1', to_slug: 'companies/kubernetes', link_type: 'mentions', link_source: 'mentions', context: 'Kubernetes', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/n1', to_slug: 'companies/status', link_type: 'mentions', link_source: 'markdown', context: '[[companies/status]]', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/n2', to_slug: 'companies/apple', link_type: 'mentions', link_source: 'wikilink-resolved', context: '[[apple]]', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/n3', to_slug: 'companies/this-dot', link_type: 'mentions', link_source: 'manual', context: 'manual', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/n4', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mcp-remote-mention', context: 'remote', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/n5', to_slug: 'companies/apple', link_type: 'works_at', link_source: 'mentions', link_kind: 'typed_ner', context: 'works at', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/n5', to_slug: 'companies/status-aliased', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'default' },
    ]);

    const countAllLinks = async () => Number((await engine.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n);
    expect(await countAllLinks()).toBe(12 + 7);

    // 1. Dry-run (default): mutates nothing, reports candidate_edges=12, candidate_targets=3, top_targets sorted desc.
    const dryJson = JSON.parse(await captureRepairCli(['prune-noisy-mentions', '--batch-size', '2', '--json']));
    expect(dryJson.mode).toBe('dry_run');
    expect(dryJson.results).toHaveLength(1);
    const dryRes = dryJson.results[0];
    expect(dryRes.affected).toBe(3);
    expect(dryRes.residuals.targets_with_surviving_aliases).toBe(1);
    expect(dryRes.details.candidate_edges).toBe(12);
    expect(dryRes.details.candidate_targets).toBe(3);
    expect(dryRes.details.batch_size).toBe(2);
    expect(dryRes.details.top_targets.map((t: { slug: string; edge_count: number }) => [t.slug, t.edge_count])).toEqual([
      ['companies/status', 5],
      ['companies/this-dot', 4],
      ['companies/apple', 3],
    ]);
    expect(await countAllLinks()).toBe(19);

    // 2. Apply with --batch-size 2 (forces multiple short batch transactions per target).
    const applyJson = JSON.parse(await captureRepairCli(['prune-noisy-mentions', '--batch-size', '2', '--apply', '--json']));
    expect(applyJson.mode).toBe('apply');
    const applyRes = applyJson.results[0];
    expect(applyRes.applied).toBe(3);
    expect(applyRes.details.deleted_edges).toBe(12);
    expect(applyRes.details.batches).toBeGreaterThanOrEqual(7); // 3+2+2 = 7 batches at batch_size=2
    expect(applyRes.details.remaining_edges).toBe(0);

    // Only the 7 preserved non-noisy/explicit/typed/aliased links remain!
    const remaining = await engine.executeRaw<{ from_slug: string; to_slug: string; link_type: string; link_source: string | null }>(
      `SELECT f.slug AS from_slug, t.slug AS to_slug, l.link_type, l.link_source
       FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
       ORDER BY t.slug, l.link_source`,
    );
    expect(remaining).toEqual([
      { from_slug: 'notes/n5', to_slug: 'companies/apple', link_type: 'works_at', link_source: 'mentions' },
      { from_slug: 'notes/n2', to_slug: 'companies/apple', link_type: 'mentions', link_source: 'wikilink-resolved' },
      { from_slug: 'notes/n1', to_slug: 'companies/kubernetes', link_type: 'mentions', link_source: 'mentions' },
      { from_slug: 'notes/n1', to_slug: 'companies/status', link_type: 'mentions', link_source: 'markdown' },
      { from_slug: 'notes/n4', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mcp-remote-mention' },
      { from_slug: 'notes/n5', to_slug: 'companies/status-aliased', link_type: 'mentions', link_source: 'mentions' },
      { from_slug: 'notes/n3', to_slug: 'companies/this-dot', link_type: 'mentions', link_source: 'manual' },
    ]);

    // 3. Second --apply is an idempotent no-op.
    const secondJson = JSON.parse(await captureRepairCli(['prune-noisy-mentions', '--apply', '--json']));
    expect(secondJson.results[0].affected).toBe(0);
    expect(secondJson.results[0].applied).toBe(0);
    expect(secondJson.results[0].details.deleted_edges).toBe(0);
  });

  test('respects mentions.allow parity, --limit resumability, and leaves git files untouched', async () => {
    const repoDir = mkdtempSync(join(tmpdir(), 'gbrain-git-backed-prune-'));
    try {
      const sentinelFile = join(repoDir, 'status.md');
      writeFileSync(sentinelFile, '# Status\nOriginal file content.\n');
      await engine.executeRaw("UPDATE sources SET local_path = $1 WHERE id = 'default'", [repoDir]);

      await seedEntity('companies/status', 'Status');
      await seedEntity('companies/source', 'Source');
      await seedEntity('companies/apple', 'Apple');
      await engine.putPage('notes/a', { type: 'note', title: 'A', compiled_truth: 'Status Source Apple', timeline: '', frontmatter: {} });
      await engine.putPage('notes/b', { type: 'note', title: 'B', compiled_truth: 'Status Source Apple', timeline: '', frontmatter: {} });
      await engine.addLinksBatch([
        { from_slug: 'notes/a', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'default' },
        { from_slug: 'notes/b', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'default' },
        { from_slug: 'notes/a', to_slug: 'companies/source', link_type: 'mentions', link_source: 'mentions', context: 'Source', from_source_id: 'default', to_source_id: 'default' },
        { from_slug: 'notes/a', to_slug: 'companies/apple', link_type: 'mentions', link_source: 'mentions', context: 'Apple', from_source_id: 'default', to_source_id: 'default' },
      ]);

      // Allow "Apple": prune must NOT touch companies/apple edges.
      await engine.setConfig('mentions.allow', 'Apple');

      // Apply with --limit 1 (simulates interrupted/bounded run): deletes 1 of 2 noisy targets.
      const run1 = JSON.parse(await captureRepairCli(['prune-noisy-mentions', '--limit', '1', '--batch-size', '1', '--apply', '--json']));
      expect(run1.results[0].applied).toBe(1);
      expect(run1.results[0].complete).toBe(false);

      // Resume without --limit: finishes the remaining target.
      const run2 = JSON.parse(await captureRepairCli(['prune-noisy-mentions', '--batch-size', '1', '--apply', '--json']));
      expect(run2.results[0].applied).toBe(1);
      expect(run2.results[0].complete).toBe(true);

      // Only the allowed Apple mention survives.
      const remaining = await engine.executeRaw<{ to_slug: string }>(
        "SELECT t.slug AS to_slug FROM links l JOIN pages t ON t.id = l.to_page_id WHERE l.link_source = 'mentions'",
      );
      expect(remaining.map(r => r.to_slug)).toEqual(['companies/apple']);

      // Git-backed file on disk was NEVER modified.
      expect(readFileSync(sentinelFile, 'utf8')).toBe('# Status\nOriginal file content.\n');
    } finally {
      await engine.executeRaw("UPDATE sources SET local_path = NULL WHERE id = 'default'");
      rmSync(repoDir, { recursive: true, force: true });
    }
  });

  test('pruning cleans stale single-token mention_gazetteer_entries so subsequent mention pass stays clean', async () => {
    await seedEntity('companies/status', 'Status');
    await seedEntity('companies/kubernetes', 'Kubernetes');
    await engine.putPage('notes/n1', {
      type: 'note', title: 'N1', compiled_truth: '## Status\nKubernetes cluster healthy.', timeline: '', frontmatter: {},
    });
    // Simulate legacy polluted state (edge + stale gazetteer entry).
    await engine.addLinksBatch([
      { from_slug: 'notes/n1', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'default' },
    ]);
    await engine.executeRaw(
      "INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug, case_sensitive) VALUES ('default', 'status', 'companies/status', false) ON CONFLICT DO NOTHING",
    );

    await captureRepairCli(['prune-noisy-mentions', '--apply']);

    const staleEntries = await engine.executeRaw<{ target_slug: string }>(
      "SELECT target_slug FROM mention_gazetteer_entries WHERE source_id = 'default' AND target_slug = 'companies/status'",
    );
    expect(staleEntries).toEqual([]);

    // Running the mention pass links Kubernetes and never re-creates Status.
    await runMentionPass(engine);
    const links = await engine.executeRaw<{ to_slug: string }>(
      "SELECT t.slug AS to_slug FROM links l JOIN pages t ON t.id = l.to_page_id WHERE l.link_source = 'mentions' ORDER BY t.slug",
    );
    expect(links.map(r => r.to_slug)).toEqual(['companies/kubernetes']);
  });

  test('mid-target interruption via AbortSignal stops cleanly between batches and resumes idempotently', async () => {
    const { pruneNoisyMentionsRepair } = await import('../src/core/repair/prune-noisy-mentions.ts');
    await seedEntity('companies/status', 'Status');
    for (let i = 1; i <= 5; i++) {
      await engine.putPage(`notes/m${i}`, { type: 'note', title: `M${i}`, compiled_truth: 'body', timeline: '', frontmatter: {} });
    }
    await engine.addLinksBatch(Array.from({ length: 5 }, (_, idx) => ({
      from_slug: `notes/m${idx + 1}`, to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status',
      from_source_id: 'default', to_source_id: 'default',
    })));

    const scope = await resolveRepairScope(engine);
    const controller = new AbortController();
    // Wrap transaction to abort right after the first batch commits.
    let txCount = 0;
    const origTx = engine.transaction.bind(engine);
    const wrapped = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T>(fn: (tx: import('../src/core/engine.ts').BrainEngine) => Promise<T>): Promise<T> => {
            const res = await origTx(fn);
            txCount++;
            if (txCount >= 2) controller.abort('SIGINT');
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as PGLiteEngine;

    const ctx = { engine: wrapped, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const partial = await runRepair(ctx, pruneNoisyMentionsRepair, scope, {
      apply: true, explicit: true, batchSize: 2, stop: controller.signal,
    });
    expect(partial.stopped?.reason).toBe('interrupted');
    expect((partial.details as { deleted_edges: number }).deleted_edges).toBe(2);
    expect((partial.details as { remaining_edges: number }).remaining_edges).toBe(3);

    // Resume on clean engine finishes the remaining 3 edges cleanly.
    const ctx2 = { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const resumed = await runRepair(ctx2, pruneNoisyMentionsRepair, scope, {
      apply: true, explicit: true, batchSize: 2,
    });
    expect(resumed.stopped).toBeUndefined();
    expect(resumed.complete).toBe(true);
    expect((resumed.details as { deleted_edges: number }).deleted_edges).toBe(3);
    expect((resumed.details as { remaining_edges: number }).remaining_edges).toBe(0);
  });

  test('Pass-1 review regressions: multi-word common-token aliases stay captured; single-word declared alias respects mentions.allow', async () => {
    const { captureName } = await import('../src/core/mentions/aliases.ts');
    expect(captureName('Public Health', { multiword: true })).toBe('Public Health');
    expect(captureName('Open Source Initiative', { multiword: true })).toBe('Open Source Initiative');
    expect(captureName('Main Street', { multiword: true })).toBe('Main Street');
    expect(captureName('Big Blue', { multiword: true })).toBe('Big Blue');
    expect(captureName('First Round', { multiword: true })).toBe('First Round');
    expect(captureName('Monday', { multiword: true })).toBeNull();
    // Single-word declared alias "Cloud" stays captured so mentions.allow can opt it back in at gazetteer admission.
    expect(captureName('Cloud', { multiword: true })).toBe('Cloud');

    await engine.putPage('companies/acme-cloud', {
      type: 'company',
      title: 'Acme Platform',
      compiled_truth: 'Acme Platform, also known as Cloud, builds tools.',
      timeline: '',
      frontmatter: { type: 'company', title: 'Acme Platform', aliases: ['Cloud'] },
    });
    await engine.executeRaw(
      "INSERT INTO page_aliases (source_id, slug, alias_norm, alias_text, origin) VALUES ('default', 'companies/acme-cloud', 'cloud', 'Cloud', 'declared') ON CONFLICT DO NOTHING",
    );
    const droppedDefault: DroppedName[] = [];
    const gazDefault = await buildGazetteer(engine, { dropped: droppedDefault });
    expect(gazDefault.has('cloud')).toBe(false);
    expect(droppedDefault.some(d => d.name.toLowerCase() === 'cloud' && d.reason === 'common_word')).toBe(true);

    await engine.setConfig('mentions.allow', '["cloud"]');
    const gazAllowed = await buildGazetteer(engine);
    expect(gazAllowed.has('cloud')).toBe(true);
  });

  test('Pass-1 review regression: policyFingerprint stays identical when mentions.allow is unset (no upgrade full-corpus rescan)', async () => {
    const { createHash } = await import('node:crypto');
    const { policyFingerprint } = await import('../src/core/mentions/pass.ts');
    const basePolicy = {
      enabled: true,
      disabledBy: null as null,
      typeAdds: [] as string[],
      typeRemoves: [] as string[],
      ignore: [] as string[],
      allow: [] as string[],
      excludeSlugs: [] as string[],
      aliasDeny: [] as string[],
      multiwordAliases: true,
      siblingMerge: true,
    };
    const types = ['company', 'entity', 'organization', 'person'];
    const preUpgradeHash = createHash('sha256').update(JSON.stringify({
      types, crossSource: false, ignore: [], aliasDeny: [], multiword: true, siblings: true,
    })).digest('hex').slice(0, 16);
    expect(policyFingerprint(types, false, basePolicy)).toBe(preUpgradeHash);
    const withAllow = { ...basePolicy, allow: ['apple'] };
    expect(policyFingerprint(types, false, withAllow)).not.toBe(preUpgradeHash);
  });

  test('Pass-1 review regression: --source scope isolates pruning to originating source and preserves other sources', async () => {
    const { pruneNoisyMentionsRepair } = await import('../src/core/repair/prune-noisy-mentions.ts');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('src-b', 'Source B') ON CONFLICT (id) DO NOTHING");
    await engine.setConfig('mentions.cross_source', 'true');
    await seedEntity('companies/status', 'Status');
    await engine.putPage('notes/from-a', { type: 'note', title: 'A', compiled_truth: 'Status', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.putPage('notes/from-b', { type: 'note', title: 'B', compiled_truth: 'Status', timeline: '', frontmatter: {} }, { sourceId: 'src-b' });
    await engine.addLinksBatch([
      { from_slug: 'notes/from-a', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'default' },
      { from_slug: 'notes/from-b', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'src-b', to_source_id: 'default' },
    ]);

    const scopeA = await resolveRepairScope(engine, 'default');
    const ctx = { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const res = await runRepair(ctx, pruneNoisyMentionsRepair, scopeA, { apply: true, explicit: true });
    expect((res.details as { deleted_edges: number }).deleted_edges).toBe(1);

    const remaining = await engine.executeRaw<{ from_source: string; from_slug: string }>(
      "SELECT f.source_id AS from_source, f.slug AS from_slug FROM links l JOIN pages f ON f.id = l.from_page_id WHERE l.link_source = 'mentions'",
    );
    expect(remaining).toEqual([{ from_source: 'src-b', from_slug: 'notes/from-b' }]);
  });

  test('Pass-1 review regression: strict alias read failure aborts plan; TOCTOU drift aborts mid-target; multi-word gazetteer entries survive cleanup', async () => {
    const { pruneNoisyMentionsRepair } = await import('../src/core/repair/prune-noisy-mentions.ts');
    await seedEntity('companies/status', 'Status');
    for (let i = 1; i <= 4; i++) {
      await engine.putPage(`notes/t${i}`, { type: 'note', title: `T${i}`, compiled_truth: 'Status', timeline: '', frontmatter: {} });
    }
    await engine.addLinksBatch(Array.from({ length: 4 }, (_, idx) => ({
      from_slug: `notes/t${idx + 1}`, to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status',
      from_source_id: 'default', to_source_id: 'default',
    })));

    // 1) Failed page_aliases read MUST reject plan() (strict: true), never authorize deletion.
    const failingEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'executeRaw') {
          return async function (this: PGLiteEngine, sql: string, params?: unknown[]) {
            if (/FROM\s+page_aliases/i.test(sql)) throw new Error('simulated page_aliases read timeout');
            return PGLiteEngine.prototype.executeRaw.call(this === failingEngine ? target : this, sql, params);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as PGLiteEngine;
    const scope = await resolveRepairScope(engine);
    await expect(pruneNoisyMentionsRepair.plan(failingEngine, scope, null)).rejects.toThrow(/page_aliases/);

    // 2) TOCTOU fence: opting 'status' into mentions.allow after batch 1 stops remaining deletion cleanly.
    let txCount = 0;
    const origTx = engine.transaction.bind(engine);
    const driftEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T>(fn: (tx: import('../src/core/engine.ts').BrainEngine) => Promise<T>): Promise<T> => {
            const res = await origTx(fn);
            txCount++;
            if (txCount === 2) await engine.setConfig('mentions.allow', '["status"]');
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as PGLiteEngine;
    const ctxDrift = { engine: driftEngine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const drifted = await runRepair(ctxDrift, pruneNoisyMentionsRepair, scope, { apply: true, explicit: true, batchSize: 2 });
    expect((drifted.details as { deleted_edges: number }).deleted_edges).toBe(2);
    expect((drifted.details as { remaining_edges: number }).remaining_edges).toBe(2);
    await engine.unsetConfig('mentions.allow');

    // 3) Single-token gazetteer cleanup removes ONLY 'status', keeping any multi-word saved entry intact and bumping generation.
    await engine.executeRaw(
      "INSERT INTO mention_index_status (source_id, generation, state, pending, counted_at, updated_at) VALUES ('default', 5, 'complete', 0, NOW(), NOW()) ON CONFLICT (source_id) DO UPDATE SET generation = 5",
    );
    await engine.executeRaw(
      "INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug, case_sensitive) VALUES ('default', 'status', 'companies/status', false), ('default', 'status corp', 'companies/status', false) ON CONFLICT DO NOTHING",
    );
    const ctxClean = { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const clean = await runRepair(ctxClean, pruneNoisyMentionsRepair, scope, { apply: true, explicit: true, batchSize: 10 });
    expect((clean.details as { deleted_edges: number }).deleted_edges).toBe(2);
    const savedNames = (await engine.executeRaw<{ name_norm: string }>(
      "SELECT name_norm FROM mention_gazetteer_entries WHERE source_id = 'default' AND target_slug = 'companies/status' ORDER BY name_norm",
    )).map(r => r.name_norm);
    expect(savedNames).toEqual(['status corp']);
    const gen = Number((await engine.executeRaw<{ generation: string }>(
      "SELECT generation::text AS generation FROM mention_index_status WHERE source_id = 'default'",
    ))[0]!.generation);
    expect(gen).toBe(6);

    // 4) apply_command preserves --limit and --batch-size on prune-noisy-mentions preview.
    const { repairRunner } = await import('../src/core/repair/registry.ts');
    const runner = await repairRunner(engine, { apply: false, logger: { info() {}, warn() {}, error() {} } });
    const prev = await runner.run('prune-noisy-mentions', scope, { explicit: true, limit: 1, batchSize: 500 });
    expect(prev.apply_command).toContain('--limit 1');
    expect(prev.apply_command).toContain('--batch-size 500');
  });

  test('Pass-2 review regressions: excluded_slug preserves gazetteer entry, --source guards target index, slug/handle edits halt batches', async () => {
    const { pruneNoisyMentionsRepair } = await import('../src/core/repair/prune-noisy-mentions.ts');
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('src-b', 'Source B') ON CONFLICT (id) DO NOTHING");
    await engine.setConfig('mentions.cross_source', 'true');

    // 1) excluded_slug MUST NOT delete mention_gazetteer_entries so saveEntries can retarget notes to a surviving same-name sibling.
    await seedEntity('companies/cedar-old', 'Cedar');
    await engine.setConfig('mentions.exclude_slugs', '["companies/cedar-old"]');
    await engine.putPage('notes/c1', { type: 'note', title: 'C1', compiled_truth: 'Cedar', timeline: '', frontmatter: {} });
    await engine.addLinksBatch([
      { from_slug: 'notes/c1', to_slug: 'companies/cedar-old', link_type: 'mentions', link_source: 'mentions', context: 'Cedar', from_source_id: 'default', to_source_id: 'default' },
    ]);
    await engine.executeRaw(
      "INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug, case_sensitive) VALUES ('default', 'cedar', 'companies/cedar-old', false) ON CONFLICT DO NOTHING",
    );
    const scopeAll = await resolveRepairScope(engine);
    const ctx = { engine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    await runRepair(ctx, pruneNoisyMentionsRepair, scopeAll, { apply: true, explicit: true });
    const cedarSaved = await engine.executeRaw<{ name_norm: string }>(
      "SELECT name_norm FROM mention_gazetteer_entries WHERE source_id = 'default' AND target_slug = 'companies/cedar-old'",
    );
    expect(cedarSaved.map(r => r.name_norm)).toEqual(['cedar']);
    await engine.unsetConfig('mentions.exclude_slugs');

    // 2) --source default pruning the last cross-source edge to src-b:companies/status MUST NOT write src-b's gazetteer or generation.
    await engine.putPage('companies/status', { type: 'company', title: 'Status', compiled_truth: '# Status', timeline: '', frontmatter: { type: 'company', title: 'Status' } }, { sourceId: 'src-b' });
    await engine.putPage('notes/a1', { type: 'note', title: 'A1', compiled_truth: 'Status', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await engine.addLinksBatch([
      { from_slug: 'notes/a1', to_slug: 'companies/status', link_type: 'mentions', link_source: 'mentions', context: 'Status', from_source_id: 'default', to_source_id: 'src-b' },
    ]);
    await engine.executeRaw(
      "INSERT INTO mention_index_status (source_id, generation, state, pending, counted_at, updated_at) VALUES ('src-b', 10, 'complete', 0, NOW(), NOW()) ON CONFLICT (source_id) DO UPDATE SET generation = 10",
    );
    await engine.executeRaw(
      "INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug, case_sensitive) VALUES ('src-b', 'status', 'companies/status', false) ON CONFLICT DO NOTHING",
    );
    const scopeDefaultOnly = await resolveRepairScope(engine, 'default');
    const crossRes = await runRepair(ctx, pruneNoisyMentionsRepair, scopeDefaultOnly, { apply: true, explicit: true });
    expect((crossRes.details as { deleted_edges: number }).deleted_edges).toBe(1);
    const srcBSaved = await engine.executeRaw<{ name_norm: string }>(
      "SELECT name_norm FROM mention_gazetteer_entries WHERE source_id = 'src-b' AND target_slug = 'companies/status'",
    );
    expect(srcBSaved.map(r => r.name_norm)).toEqual(['status']);
    const srcBGen = Number((await engine.executeRaw<{ generation: string }>(
      "SELECT generation::text AS generation FROM mention_index_status WHERE source_id = 'src-b'",
    ))[0]!.generation);
    expect(srcBGen).toBe(10);

    // 3) Adding a frontmatter handle mid-target stops remaining batch deletion via in-tx TOCTOU fence.
    await seedEntity('companies/today', 'Today');
    for (let i = 1; i <= 4; i++) {
      await engine.putPage(`notes/h${i}`, { type: 'note', title: `H${i}`, compiled_truth: 'Today', timeline: '', frontmatter: {} });
    }
    await engine.addLinksBatch(Array.from({ length: 4 }, (_, idx) => ({
      from_slug: `notes/h${idx + 1}`, to_slug: 'companies/today', link_type: 'mentions', link_source: 'mentions', context: 'Today',
      from_source_id: 'default', to_source_id: 'default',
    })));
    let applyTxCount = 0;
    const origTx = engine.transaction.bind(engine);
    const handleDriftEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T>(fn: (tx: import('../src/core/engine.ts').BrainEngine) => Promise<T>): Promise<T> => {
            const res = await origTx(fn);
            applyTxCount++;
            // tx #1 is plan() REPEATABLE READ; tx #2 is batch #1 delete -> mutate x_handle before batch #2.
            if (applyTxCount === 2) {
              await engine.executeRaw(
                "UPDATE pages SET frontmatter = jsonb_set(COALESCE(frontmatter, '{}'::jsonb), '{x_handle}', to_jsonb('todayhq'::text)) WHERE source_id = 'default' AND slug = 'companies/today'",
              );
            }
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as PGLiteEngine;
    const ctxHandle = { engine: handleDriftEngine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const handleRes = await runRepair(ctxHandle, pruneNoisyMentionsRepair, scopeDefaultOnly, { apply: true, explicit: true, batchSize: 2 });
    expect((handleRes.details as { deleted_edges: number }).deleted_edges).toBe(2);
    expect((handleRes.details as { remaining_edges: number }).remaining_edges).toBe(2);

    // 4) Adding a surviving alias mid-target (between batch #1 and batch #2) aborts remaining batch deletion.
    await seedEntity('companies/update', 'Update');
    for (let i = 1; i <= 4; i++) {
      await engine.putPage(`notes/u${i}`, { type: 'note', title: `U${i}`, compiled_truth: 'Update', timeline: '', frontmatter: {} });
    }
    await engine.addLinksBatch(Array.from({ length: 4 }, (_, idx) => ({
      from_slug: `notes/u${idx + 1}`, to_slug: 'companies/update', link_type: 'mentions', link_source: 'mentions', context: 'Update',
      from_source_id: 'default', to_source_id: 'default',
    })));
    let aliasTxCount = 0;
    const aliasDriftEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T>(fn: (tx: import('../src/core/engine.ts').BrainEngine) => Promise<T>): Promise<T> => {
            const res = await origTx(fn);
            aliasTxCount++;
            // tx #1 is plan() REPEATABLE READ; tx #2 is batch #1 delete -> add surviving alias before batch #2.
            if (aliasTxCount === 2) {
              await engine.setPageAliases('companies/update', 'default', ['update corp']);
            }
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as PGLiteEngine;
    const ctxAlias = { engine: aliasDriftEngine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const aliasRes = await runRepair(ctxAlias, pruneNoisyMentionsRepair, scopeDefaultOnly, { apply: true, explicit: true, batchSize: 2 });
    expect((aliasRes.details as { deleted_edges: number }).deleted_edges).toBe(2);
    expect((aliasRes.details as { remaining_edges: number }).remaining_edges).toBe(2);

    // 5) Archiving target source after final batch commits MUST prevent gazetteer cleanup and generation bump.
    await engine.executeRaw("INSERT INTO sources (id, name) VALUES ('src-c', 'Source C') ON CONFLICT (id) DO NOTHING");
    await engine.putPage('companies/notes', { type: 'company', title: 'Notes', compiled_truth: '# Notes', timeline: '', frontmatter: { type: 'company', title: 'Notes' } }, { sourceId: 'src-c' });
    await engine.putPage('notes/c1', { type: 'note', title: 'C1', compiled_truth: 'Notes', timeline: '', frontmatter: {} }, { sourceId: 'src-c' });
    await engine.addLinksBatch([
      { from_slug: 'notes/c1', to_slug: 'companies/notes', link_type: 'mentions', link_source: 'mentions', context: 'Notes', from_source_id: 'src-c', to_source_id: 'src-c' },
    ]);
    await engine.executeRaw(
      "INSERT INTO mention_index_status (source_id, generation, state, pending, counted_at, updated_at) VALUES ('src-c', 7, 'complete', 0, NOW(), NOW()) ON CONFLICT (source_id) DO UPDATE SET generation = 7",
    );
    await engine.executeRaw(
      "INSERT INTO mention_gazetteer_entries (source_id, name_norm, target_slug, case_sensitive) VALUES ('src-c', 'notes', 'companies/notes', false) ON CONFLICT DO NOTHING",
    );
    let archiveTxCount = 0;
    const archiveRaceEngine = new Proxy(engine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return async <T>(fn: (tx: import('../src/core/engine.ts').BrainEngine) => Promise<T>): Promise<T> => {
            const res = await origTx(fn);
            archiveTxCount++;
            // tx #1 is plan(), tx #2 is the batch delete; archive src-c right before tx #3 (gazetteer cleanup).
            if (archiveTxCount === 2) {
              await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'src-c'");
            }
            return res;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as PGLiteEngine;
    const scopeC = await resolveRepairScope(engine, 'src-c');
    const ctxArchive = { engine: archiveRaceEngine, config: { engine: 'pglite' }, logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false } as never;
    const archiveRes = await runRepair(ctxArchive, pruneNoisyMentionsRepair, scopeC, { apply: true, explicit: true });
    expect((archiveRes.details as { deleted_edges: number }).deleted_edges).toBe(1);
    const srcCSaved = await engine.executeRaw<{ name_norm: string }>(
      "SELECT name_norm FROM mention_gazetteer_entries WHERE source_id = 'src-c' AND target_slug = 'companies/notes'",
    );
    expect(srcCSaved.map(r => r.name_norm)).toEqual(['notes']);
    const srcCGen = Number((await engine.executeRaw<{ generation: string }>(
      "SELECT generation::text AS generation FROM mention_index_status WHERE source_id = 'src-c'",
    ))[0]!.generation);
    expect(srcCGen).toBe(7);
  });
});
