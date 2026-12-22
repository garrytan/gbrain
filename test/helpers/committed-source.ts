/**
 * Receipts for pages a test wrote straight into the database. A receipt compares each page with its committed file, so
 * these wrappers first commit the source's live pages as files and give that commit the name the test put in
 * `sources.last_commit`: the state of a source whose every page is committed and synced. Uncommitted pages are covered by
 * test/revision-receipt-git-proof.test.ts, which imports real files with sync.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { inlineExportMarkdown, readExportPages } from '../../src/core/export-snapshot.ts';
import type { RevisionReceiptRequest } from '../../src/core/receipts/types.ts';
import * as adapter from '../../src/core/receipts/sql-adapter.ts';
import * as replay from '../../src/core/receipts/replay-plan.ts';

const checkouts = new Map<string, string>();
process.on('exit', () => {
  for (const root of checkouts.values()) rmSync(root, { recursive: true, force: true });
});

const git = (root: string, ...args: string[]) =>
  execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', '-c', 'commit.gpgsign=false', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });

export async function commitSource(engine: BrainEngine, sourceId: string): Promise<void> {
  const [source] = await engine.executeRaw<{ last_commit: string | null; local_path: string | null; incarnation: string }>(
    `SELECT last_commit, local_path, incarnation::text AS incarnation FROM sources WHERE id = $1`,
    [sourceId],
  );
  if (!source?.last_commit) return;
  let root = checkouts.get(source.incarnation);
  if (!root) {
    root = mkdtempSync(join(tmpdir(), 'gbrain-committed-source-'));
    checkouts.set(source.incarnation, root);
    git(root, 'init', '-q');
  }
  if (source.local_path !== root) await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = $2`, [root, sourceId]);
  for (const name of readdirSync(root)) if (name !== '.git') rmSync(join(root, name), { recursive: true, force: true });
  const keys = await engine.executeRaw<{ id: string; source_id: string; slug: string }>(
    `SELECT id::text AS id, source_id, slug FROM pages p WHERE source_id = $1 AND deleted_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM needs_rederive n WHERE n.derived_table = 'pages' AND n.derived_id = p.id::text)`,
    [sourceId],
  );
  for (const snapshot of await readExportPages(engine, keys, [])) {
    const path = snapshot.page.source_path ?? `${snapshot.page.slug}.md`;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), /\.mdx?$/i.test(path) ? inlineExportMarkdown(snapshot) : snapshot.page.compiled_truth);
  }
  git(root, 'add', '-A', '-f');
  git(root, 'commit', '-q', '--allow-empty', '-m', 'pages');
  git(root, 'tag', '-f', source.last_commit);
}

const recording = new Map<BrainEngine, number>();

/**
 * Runs `run` as on a brain that has recorded every removal. These fixtures write rows directly, which managed writing
 * refuses, so it is on only while the receipt is read.
 */
export async function withRemovalsRecorded<T>(engine: BrainEngine, run: () => Promise<T>): Promise<T> {
  recording.set(engine, (recording.get(engine) ?? 0) + 1);
  await engine.executeRaw(`UPDATE persistence_brain SET enabled = true, activated_at = (SELECT min(created_at) - interval '1 hour' FROM sources)`);
  try {
    return await run();
  } finally {
    const left = recording.get(engine)! - 1;
    recording.set(engine, left);
    if (left === 0) await engine.executeRaw(`UPDATE persistence_brain SET enabled = false, activated_at = NULL`);
  }
}

/** The model and width of the vectors the fixture wrote, as the configured ones. */
async function fixtureSignature(engine: BrainEngine, sourceId: string): Promise<string | null> {
  const [row] = await engine.executeRaw<{ signature: string }>(
    `SELECT cc.model || ':' || vector_dims(cc.embedding) AS signature FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE p.source_id = $1 AND cc.embedding IS NOT NULL LIMIT 1`,
    [sourceId],
  );
  return row?.signature ?? null;
}

const configured = async <R extends RevisionReceiptRequest>(engine: BrainEngine, req: R): Promise<R> =>
  req.embedding_enabled && req.embedding_signature === undefined ? { ...req, embedding_signature: await fixtureSignature(engine, req.source_id) } : req;

export const buildRevisionReceipt: typeof adapter.buildRevisionReceipt = async (engine, req) => {
  await commitSource(engine, req.source_id);
  const request = await configured(engine, req);
  const run = () => adapter.buildRevisionReceipt(engine, request);
  return req.paths?.length ? run() : withRemovalsRecorded(engine, run);
};

export const replayRevisionEffects: typeof replay.replayRevisionEffects = async (engine, req, opts) => {
  await commitSource(engine, req.source_id);
  return replay.replayRevisionEffects(engine, await configured(engine, req), opts);
};
