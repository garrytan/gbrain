/** A brain over a Git folder with a private page that gained a fact after its last commit, for the tests of what a restore brings back. */
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runPages } from '../../src/commands/pages.ts';
import { runSources } from '../../src/commands/sources.ts';
import { performSync } from '../../src/commands/sync.ts';
import { runCycle } from '../../src/core/cycle.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { operations } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { withTrustKeep } from '../../src/core/persistence/context.ts';
import { performManagedSync } from '../../src/core/persistence/sync-run.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { unmanagedWhile } from './concept-rebuild-9653.ts';
import { managedBrain, settleManagedGitEffects } from './managed-brain.ts';
import { requirePostgresTestDatabase, type TestBackend } from './test-backends.ts';

export const PERSON = 'people/alice-example', PERSON_FILE = `${PERSON}.md`, DINNER = 'notes/dinner', TEA = 'Alice Example likes tea';
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const seed = (open: boolean) => ({ root }: { root: string }) => {
  mkdirSync(join(root, 'people'), { recursive: true }); mkdirSync(join(root, 'notes')); git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, PERSON_FILE), `---\ntype: person\ntitle: Alice Example\n${open ? '' : 'visibility: private\nreadable_by:\n  - bob-example\n'}tags:\n  - friend\n---\n# Alice\n\nMet at [[${DINNER}]].\n`);
  writeFileSync(join(root, `${DINNER}.md`), `---\ntype: note\ntitle: Dinner\n---\n# Dinner\n\nWith [[${PERSON}]].\n`);
  git(root, 'add', '-A'); git(root, 'commit', '-qm', 'notes');
};

export interface RestoreBrain {
  engine: BrainEngine; root: string; source: string;
  git(...args: string[]): string;
  /** Runs a direct change of the database, as a test fixture. */
  raw(fn: () => Promise<unknown>): Promise<unknown>;
  call(name: string, params: Record<string, unknown>, remote?: boolean): Promise<Record<string, any>>;
  sync(): Promise<unknown>;
  /** The nightly cleanup, a hundred hours after the delete. */
  night(): Promise<unknown>;
  kept(...args: string[]): Promise<Record<string, any>>;
  /** Puts the file as it was last committed back at its path, then takes it away again. */
  olderFile(): void;
  moveAway(): void;
  /** Everything a reader finds of the page: its row, tags, active facts, links in both directions and its file. */
  all(): Promise<Record<string, unknown>>;
}

/** `managed` off is a brain without managed writing, which on Postgres refuses to write a folder's pages. `open` leaves out the page's private mark, so a remote agent finds it. */
export async function restoreBrain(backend: TestBackend, managed: boolean, run: (at: RestoreBrain) => Promise<void>, open = false): Promise<void> {
  const use = async (engine: BrainEngine, root: string, source: string, ctx: OperationContext) => {
    const raw = <T>(fn: () => Promise<T>) => managed ? unmanagedWhile(engine, true, fn) : fn();
    const rows = (sql: string, params: unknown[]) => engine.executeRaw<Record<string, unknown>>(sql, params);
    const at: RestoreBrain = { engine, root, source, git: (...args) => git(root, ...args), raw,
      call: async (name, params, remote = false) => {
        const revision = typeof params.slug === 'string' ? (await engine.readPageSnapshot(params.slug, { sourceId: source, includeDeleted: true }))?.revision : undefined;
        const result = await operations.find(op => op.name === name)!.handler({ ...ctx, writeWaitMs: 60_000, remote, sourceId: source }, { request_id: randomUUID(), ...(revision ? { expected_revision: revision } : {}), ...params });
        if (managed) await settleManagedGitEffects(engine, source);
        return result as Record<string, any>;
      },
      sync: () => managed ? performManagedSync(engine, { sourceId: source, noPull: true, noEmbed: true, noExtract: true }) : performSync(engine, { repoPath: root, sourceId: source, noPull: true, noEmbed: true }),
      night: async () => {
        await raw(() => engine.transaction(tx => withTrustKeep(tx, ['pages'], () => tx.executeRaw("UPDATE pages SET deleted_at = now() - interval '100 hours' WHERE source_id = $1 AND deleted_at IS NOT NULL", [source]))));
        return await runCycle(engine, { brainDir: root, phases: ['purge'], sourceId: source });
      },
      kept: async (...args) => {
        const lines: string[] = [], log = console.log;
        console.log = (...parts: unknown[]) => { lines.push(parts.join(' ')); };
        try { await runPages(engine, ['kept', ...args, '--json']); } finally { console.log = log; }
        return JSON.parse(lines.join('\n')) as Record<string, any>;
      },
      olderFile: () => { writeFileSync(join(root, PERSON_FILE), `${git(root, 'show', `HEAD:${PERSON_FILE}`)}\n`); },
      moveAway: () => renameSync(join(root, PERSON_FILE), `${root}-older.md`),
      all: async () => {
        const page = (await engine.readPageSnapshot(PERSON, { sourceId: source }))!;
        const chunks = (await at.call('get_chunks', { slug: PERSON })) as unknown as Array<{ chunk_text: string; trust_tier: string }>;
        return { chunks: chunks.map(chunk => [chunk.trust_tier, chunk.chunk_text]), text: page.page.compiled_truth, frontmatter: page.page.frontmatter, tags: page.tags,
          row: await rows("SELECT type, title, trust_tier, write_origin->>'channel' AS channel, source_path FROM pages WHERE source_id = $1 AND slug = $2", [source, PERSON]),
          facts: await rows('SELECT fact, kind, row_num, visibility, trust_tier, entity_slug FROM facts WHERE source_id = $1 AND source_markdown_slug = $2 AND expired_at IS NULL ORDER BY fact', [source, PERSON]),
          links: await rows(`SELECT a.slug AS from_slug, b.slug AS to_slug, l.link_type FROM links l JOIN pages a ON a.id = l.from_page_id JOIN pages b ON b.id = l.to_page_id
            WHERE a.source_id = $1 AND (a.slug = $2 OR b.slug = $2) AND a.deleted_at IS NULL AND b.deleted_at IS NULL ORDER BY 1, 2, 3`, [source, PERSON]),
          file: existsSync(join(root, PERSON_FILE)) ? readFileSync(join(root, PERSON_FILE), 'utf8') : null };
      } };
    await at.sync();
    await raw(async () => { for (const [from, to] of [[PERSON, DINNER], [DINNER, PERSON]] as const) await engine.addLink(from, to, 'dinner', 'mentions', 'markdown', undefined, undefined, { fromSourceId: source, toSourceId: source }); });
    await at.call('remember', { fact: TEA, entity: PERSON, provenance: 'chat', content_origin: 'user_said' });
    await run(at);
  };
  if (managed) return managedBrain(({ engine, ctx, root }) => use(engine, root, 'default', ctx), { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined, setup: seed(open) });
  const engine = new PGLiteEngine(), home = mkdtempSync(join(tmpdir(), 'gbrain-restore-brain-')), root = join(home, 'content');
  try {
    await engine.connect({}); await engine.initSchema();
    mkdirSync(root); seed(open)({ root }); await runSources(engine, ['add', 'wiki', '--path', root, '--no-federated']);
    await use(engine, root, 'wiki', { engine, config: { engine: engine.kind, embedding_disabled: true }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext);
  } finally { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); }
}
