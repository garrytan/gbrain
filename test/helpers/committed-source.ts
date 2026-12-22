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

export const buildRevisionReceipt: typeof adapter.buildRevisionReceipt = async (engine, req) => {
  await commitSource(engine, req.source_id);
  return adapter.buildRevisionReceipt(engine, req);
};

export const replayRevisionEffects: typeof replay.replayRevisionEffects = async (engine, req, opts) => {
  await commitSource(engine, req.source_id);
  return replay.replayRevisionEffects(engine, req, opts);
};
