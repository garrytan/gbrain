/**
 * #13291: a brain where several notes state one fact about one person, for tests of what happens to the fact when notes
 * are deleted, restored, purged and read again. The extractor is stubbed: a note states the claims its text contains.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { __setChatTransportForTests, configureGateway } from '../../src/core/ai/gateway.ts';
import { runExtractFacts } from '../../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { importFromContent } from '../../src/core/import-file.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { withCoordinatedWrite } from '../../src/core/persistence/context.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { purgeDeletedPagesCoordinated } from '../../src/core/persistence/purge-deleted.ts';
import { durableGitRepo } from './git-publication.ts';
import { LEGACY_EMBEDDING_CONFIG } from './legacy-embedding-config.ts';
import { managedBrain, settleManagedGitEffects } from './managed-brain.ts';
import { isolatedSharedSkillsEngine } from './shared-skills-engine.ts';
import { withEnv } from './with-env.ts';
import { TEST_WRITE_ATTRIBUTION } from './write-attribution.ts';

/**
 * `managed`: a coordinated Git worktree. `files`: an unmanaged working tree, written by import and sync alone (a page
 * operation would claim it), so it has no `purge`. `database`: no working tree.
 */
export type NotesWorld = 'managed' | 'files' | 'database';
export const NOTES_WORLDS: readonly NotesWorld[] = ['managed', 'files', 'database'];
const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
const PAD = ' The remaining time covered the quarterly budget review and the open invoices in some detail.';

export interface NotesBrain {
  engine: BrainEngine; ctx: OperationContext; world: NotesWorld;
  op(name: string, params: Record<string, unknown>, ctx?: OperationContext): Promise<any>;
  person(slug: string): Promise<void>;
  /** Saves the note and reads its facts, as a page write or a sync does. */
  write(slug: string, claims: string[], opts?: { visibility?: 'world' | 'private'; extra?: string }): Promise<any>;
  /** Reads the stored note again. */
  read(slug: string, opts?: { visibility?: 'world' | 'private' }): Promise<any>;
  del(slug: string): Promise<void>;
  restore(slug: string): Promise<void>;
  /** The owner's `gbrain delete <slug> --purge`. */
  purge(slug: string): Promise<void>;
  /** The 72-hour cleanup, for this note only. */
  expire(slug: string): Promise<void>;
  /** Reads the stored note again; `meanwhile` runs after the model got the text and before its answer is saved. */
  readWhile(slug: string, meanwhile: () => Promise<void>): Promise<any>;
  /** `extract_facts` on a turn that names the note as its source; `meanwhile` as above. */
  turnWhile(slug: string, turn: string, meanwhile: () => Promise<void>): Promise<any>;
  dream(person: string): Promise<void>;
  /** How often `recall` states the claim, and whether a purge blocks it. */
  seen(person: string, claim: string): Promise<{ recall: number; blocked: number }>;
}

let meanwhile: (() => Promise<void>) | null = null;

function stubExtractor(person: (claim: string) => string): void {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, embedding_disabled: true, env } as never);
  meanwhile = null;
  __setChatTransportForTests((async (request: unknown) => {
    const run = meanwhile; meanwhile = null;
    await run?.();
    const claims = [...new Set([...JSON.stringify(request).matchAll(/CLAIM ([^.]+)\./g)].map(m => m[1]!))];
    return { text: JSON.stringify({ facts: claims.map(fact => ({ fact, kind: 'fact', entity: person(fact), confidence: 0.95, notability: 'high' })) }), blocks: [], stopReason: 'end',
      model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } };
  }) as never);
}

/** The notes API over an open brain. `person` names the page a claim is about; the caller restores the chat transport. */
export async function notesBrain(world: NotesWorld, person: (claim: string) => string, engine: BrainEngine, ctx: OperationContext, root: string | null): Promise<NotesBrain> {
  const sourceId = ctx.sourceId ?? 'default';
  stubExtractor(person);
  await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
  await engine.setConfig('embedding_disabled', 'true');
  const managed = world === 'managed';
  const op: NotesBrain['op'] = (name, params, as = ctx) => Promise.resolve(operationsByName[name]!.handler(as, { request_id: randomUUID(), ...params }));
  const settle = async () => { if (managed) await settleManagedGitEffects(engine); };
  const put = async (slug: string, content: string) => {
    if (managed) { await op('put_page', { slug, content }); return settle(); }
    if (root) { mkdirSync(dirname(join(root, `${slug}.md`)), { recursive: true }); writeFileSync(join(root, `${slug}.md`), content); }
    await importFromContent(engine, slug, content, { noEmbed: true, sourceId });
  };
  const brain: NotesBrain = {
    engine, ctx, world, op,
    person: slug => put(slug, `---\ntitle: ${slug.split('/').pop()}\ntype: person\n---\nShort.\n`),
    async write(slug, claims, opts = {}) {
      await put(slug, `---\ntitle: ${slug.split('/').pop()}\ntype: meeting\ndate: 2026-03-02\n${opts.visibility === 'private' ? 'visibility: private\n' : ''}---\n${claims.map(c => `CLAIM ${c}.`).join(' ')}${PAD}${opts.extra ?? ''}\n`);
      return brain.read(slug, opts);
    },
    async read(slug, opts = {}) {
      const page = (await engine.getPage(slug, { sourceId }))!;
      const result = await runFactsBackstop({ slug, type: 'meeting', compiled_truth: page.compiled_truth, frontmatter: page.frontmatter } as never,
        { engine, sourceId, sessionId: `put_page:${slug}`, source: 'mcp:put_page', mode: 'inline', notabilityFilter: 'high-only', visibility: opts.visibility ?? 'world',
          requestId: managed ? randomUUID() : undefined, ...(managed ? { operationContext: ctx, remote: false } : {}) } as never);
      await settle();
      return result;
    },
    readWhile(slug, run) { meanwhile = run; return brain.read(slug); },
    turnWhile(slug, turn, run) { meanwhile = run; return op('extract_facts', { turn_text: turn, source_slug: slug, visibility: 'world' }); },
    async del(slug) {
      if (world === 'files') { rmSync(join(root!, `${slug}.md`), { force: true }); await engine.softDeletePages([slug], { sourceId }); return; }
      await op('delete_page', { slug, force: true }); await settle();
    },
    async restore(slug) {
      if (world === 'files') { await engine.restorePage(slug, { sourceId }); return; }
      const at = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
      await op('restore_page', { slug, ...(at?.revision ? { expected_revision: at.revision } : {}) }); await settle();
    },
    async purge(slug) {
      const at = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
      await op('delete_page', { slug, force: true, purge: true, ...(at?.revision ? { expected_revision: at.revision } : {}) }); await settle();
    },
    async expire(slug) {
      await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.executeRaw(
        "UPDATE pages SET deleted_at = CASE WHEN slug=$1 THEN now() - interval '96 hours' ELSE now() END WHERE deleted_at IS NOT NULL", [slug]), TEST_WRITE_ATTRIBUTION));
      await purgeDeletedPagesCoordinated(engine, 72);
      await settle();
    },
    async dream(slug) { await runExtractFacts(engine, { sourceId, slugs: [slug] } as never); await settle(); },
    async seen(slug, claim) {
      const recall = (await op('recall', { entity: slug })).facts.filter((f: { fact: string }) => f.fact === claim).length;
      const [{ n }] = await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM fact_purges WHERE fact_hash=gbrain_fact_fingerprint($1)', [claim]) as [{ n: number }];
      return { recall, blocked: Number(n) };
    },
  };
  return brain;
}

/** Runs `run` on a fresh brain. */
export async function withNotesBrain(world: NotesWorld, person: (claim: string) => string, run: (brain: NotesBrain) => Promise<void>, databaseUrl?: string): Promise<void> {
  const go = async (engine: BrainEngine, ctx: OperationContext, root: string | null) => run(await notesBrain(world, person, engine, ctx, root));
  await withEnv(env, async () => {
    try {
      if (world === 'managed') {
        await managedBrain(({ engine, ctx, root }) => go(engine, ctx, root), { databaseUrl,
          setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example.\n'); durableGitRepo(root, ['README.md']); } });
        return;
      }
      const home = mkdtempSync(join(tmpdir(), 'gbrain-notes-'));
      try {
        await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
          const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
          try {
            await registerLocalWriter(engine, 'cli');
            const root = world === 'files' ? join(home, 'content') : null;
            if (root) { mkdirSync(root); await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='default'", [root]); }
            await go(engine, { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
              logger: { info() {}, warn() {}, error() {} } } as OperationContext, root);
          } finally { await close(); }
        });
      } finally { rmSync(home, { recursive: true, force: true }); }
    } finally { __setChatTransportForTests(null); }
  });
}
