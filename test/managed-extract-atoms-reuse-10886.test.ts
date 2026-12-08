/**
 * #10886: reuse unchanged input_sha256 atom extraction on managed sources (PGLite + Postgres).
 *
 * 1. Accepting takes (gbrain takes propose --accept) on a managed source changes content_hash
 *    without changing the prose the model sees (input_sha256): extract_atoms reuses the prior
 *    completion with 0 model calls, 0 retired/replaced atoms, backlog = 0, and records a
 *    completion checkpoint for the new content_hash so subsequent runs hit the exact-hash fast path.
 * 2. Repeated takes-only edits (20+ edits) stay at 0 model calls and leave doctor's
 *    atom_provenance_drift at 0 drifted.
 * 3. Honest zero-yield pages and pre-upgrade v0.60.791.0-shaped checkpoints reuse cleanly;
 *    pre-digest checkpoints without inputSha256 do not.
 * 4. Negative invariants: genuine prose edits, world withdrawals (including post-withdrawal empty
 *    rescans with surviving atoms), soft-deleted/missing atoms, visibility/date frontmatter edits,
 *    and reverts after a newer prose/partial extraction all refuse reuse and re-extract.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { ChatOpts, ChatResult } from '../src/core/ai/gateway.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { existsSync } from 'node:fs';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { countExtractAtomsBacklog, runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { extractAtomsInput, legacyAtomInputDigest } from '../src/core/cycle/extract-atoms-input.ts';
import { EXTRACTION_PIPELINE_VERSION, planExtraction } from '../src/core/extraction-watermark.ts';
import { managedAtomSession, publishManagedAtoms, readAtomOrigin, reuseManagedAtomCompletion } from '../src/core/persistence/atom-maintenance.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { sanitizeRemoteBody } from '../src/core/remote-body.ts';
import { acceptProposal } from '../src/core/take-proposals.ts';
import { renderFactsTable, type ParsedFact } from '../src/core/facts-fence.ts';
import { computeAtomProvenanceDriftCheck } from '../src/commands/doctor/checks/extraction-sync.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { put as putManaged } from './helpers/wave-fixture.ts';
import { withEnv } from './helpers/with-env.ts';
import { HIDDEN_TAKE_ROW, WORLD_PAGE_BODY } from './helpers/world-fence-page.ts';

const SLUG = 'notes/launch-review';
const PROSE = (marker: string) =>
  `# Launch review\n\n${`The review of ${marker} found that the team measures every launch against clear exit criteria. `.repeat(10)}`;
const fact = (rowNum: number, claim: string, visibility = 'world'): ParsedFact =>
  ({ rowNum, claim, visibility, kind: 'fact', confidence: 1, notability: 'medium', active: true }) as ParsedFact;
const CANARIES = ['canaryalpha10886', 'canarybeta10886', 'canarywithdrawn10886', 'canaryretained10886'];
const WITHDRAWN = 'Acme-example withdrawn launch claim canarywithdrawn10886';
const RETAINED = 'Acme-example retained launch claim canaryretained10886';

function copyingChat(empty = false) {
  const prompts: string[] = [];
  const chat = async (opts: ChatOpts): Promise<ChatResult> => {
    const last = opts.messages[opts.messages.length - 1]!;
    const prompt = typeof last.content === 'string' ? last.content : JSON.stringify(last.content);
    prompts.push(prompt);
    const seen = CANARIES.filter(c => prompt.includes(c));
    const atoms = empty
      ? []
      : [
          { title: 'Measure every launch', body: 'Measure every launch against clear exit criteria.', atom_type: 'insight' },
          ...seen.map(c => ({ title: `Recorded ${c}`, body: `The page records ${c}.`, atom_type: 'insight', source_quote: c })),
        ];
    const text = JSON.stringify(atoms);
    return {
      text,
      blocks: [{ type: 'text', text }],
      stopReason: 'end',
      usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-haiku-4-5',
      providerId: 'anthropic',
    };
  };
  return { prompts, chat };
}

const withExtraTake = (body: string, row: number) =>
  body.replace(
    `| 1 | ${HIDDEN_TAKE_ROW} | take | brain | 0.6 | 2026-01 | test |`,
    `| 1 | ${HIDDEN_TAKE_ROW} | take | brain | 0.6 | 2026-01 | test |\n| ${row} | Acme-example will hire reviewer ${row} | take | brain | 0.7 | 2026-02 | test |`,
  );

const run = (engine: BrainEngine, sourceId: string, chat: ReturnType<typeof copyingChat>['chat']) =>
  runPhaseExtractAtoms(engine, { sourceId, _chat: chat, _transcripts: [] });

const liveAtoms = (engine: BrainEngine, sourceId: string) =>
  engine.executeRaw<{
    slug: string;
    created_at: string;
    revision: string;
    visibility: string | null;
    date: string | null;
    text: string;
  }>(
    `SELECT slug, created_at::text AS created_at, knowledge_revision::text AS revision,
            frontmatter->>'visibility' AS visibility, frontmatter->>'date' AS date,
            title || ' ' || compiled_truth || ' ' || COALESCE(frontmatter->>'source_quote', '') AS text
       FROM pages
      WHERE source_id=$1 AND type='atom' AND deleted_at IS NULL
      ORDER BY slug`,
    [sourceId],
  );

const retiredAtomCount = async (engine: BrainEngine, sourceId: string) => {
  const [row] = await engine.executeRaw<{ n: number | string }>(
    `SELECT count(*)::int AS n FROM pages WHERE source_id=$1 AND type='atom' AND deleted_at IS NOT NULL`,
    [sourceId],
  );
  return Number(row?.n ?? 0);
};

async function insertProposal(engine: BrainEngine, sourceId: string, slug: string, claim: string): Promise<number> {
  const rows = await engine.executeRaw<{ id: number }>(
    `INSERT INTO take_proposals (source_id, page_slug, content_hash, prompt_version, proposal_run_id,
       claim_text, kind, holder, weight, domain, model_id, status)
     VALUES ($1, $2, md5($3), 'test-v1', 'run-10886', $3, 'bet', 'world', 0.7, NULL, 'test-model', 'pending')
     RETURNING id`,
    [sourceId, slug, claim],
  );
  return Number(rows[0]!.id);
}

for (const backend of testBackends()) {
  test(`${backend}: #10886 takes propose --accept on a managed worktree reuses atoms with 0 model calls and 0 churn`, async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    try {
      await managedBrain(async ({ engine, ctx, root }) => {
        const slug = 'sources/acme-paper';
        await putManaged(ctx, slug, PROSE('canaryalpha10886'), 'source');

        const first = copyingChat();
        expect((await run(engine, 'default', first.chat)).status).toBe('ok');
        expect(first.prompts.length).toBe(1);
        expect(await countExtractAtomsBacklog(engine, 'default')).toBe(0);

        const pageBefore = (await engine.getPage(slug, { sourceId: 'default' }))!;
        const atomsBefore = await liveAtoms(engine, 'default');
        expect(atomsBefore.length).toBe(2);
        expect(await retiredAtomCount(engine, 'default')).toBe(0);

        const p1 = await insertProposal(engine, 'default', slug, 'Acme-example ships release 2 in Q3');
        await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, p1);
        const pageAfter1 = (await engine.getPage(slug, { sourceId: 'default' }))!;
        expect(pageAfter1.content_hash).not.toBe(pageBefore.content_hash);
        expect(await countExtractAtomsBacklog(engine, 'default')).toBe(1);

        const afterAccept1 = copyingChat();
        expect((await run(engine, 'default', afterAccept1.chat)).status).toBe('ok');
        expect(afterAccept1.prompts.length).toBe(0);
        expect(await retiredAtomCount(engine, 'default')).toBe(0);
        expect(await liveAtoms(engine, 'default')).toEqual(atomsBefore);
        expect(await countExtractAtomsBacklog(engine, 'default')).toBe(0);

        const checkpoints1 = await engine.executeRaw<{ h: string }>(
          `SELECT completed_keys->0->>'contentHash' AS h FROM op_checkpoints
            WHERE op='managed-atoms' AND completed_keys->0->>'sourceId'='default'
              AND completed_keys->0->>'pageId'=$1 AND completed_keys->0->>'contentHash'=$2`,
          [String(pageAfter1.id), pageAfter1.content_hash],
        );
        expect(checkpoints1.length).toBe(1);

        // Subsequent run discovers 0 pages (exact-hash fast path) with 0 model calls.
        const fastPath = copyingChat();
        expect((await run(engine, 'default', fastPath.chat)).status).toBe('skipped');
        expect(fastPath.prompts.length).toBe(0);

        // Second accepted take changes content_hash again; still 0 model calls and 0 churn.
        const p2 = await insertProposal(engine, 'default', slug, 'Acme-example expands EU support in Q4');
        await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, p2);
        const pageAfter2 = (await engine.getPage(slug, { sourceId: 'default' }))!;
        expect(pageAfter2.content_hash).not.toBe(pageAfter1.content_hash);

        const afterAccept2 = copyingChat();
        expect((await run(engine, 'default', afterAccept2.chat)).status).toBe('ok');
        expect(afterAccept2.prompts.length).toBe(0);
        expect(await retiredAtomCount(engine, 'default')).toBe(0);
        expect(await liveAtoms(engine, 'default')).toEqual(atomsBefore);
        expect(await countExtractAtomsBacklog(engine, 'default')).toBe(0);

        const drift = await computeAtomProvenanceDriftCheck(engine);
        expect(drift.status).toBe('ok');
        expect((drift.details as { health?: string }).health).toBeUndefined();
        expect((drift.details as { drifted?: number }).drifted).toBe(0);
      }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
    } finally {
      resetGateway();
    }
  }, 180_000);
}

describe('#10886 managed extract_atoms reuse invariants (PGLite + Postgres)', () => {
  const backends: Array<{ backend: string; engine: BrainEngine; home: string; databaseUrl?: string; close?: () => Promise<void> }> = [];
  let seq = 0;

  beforeAll(async () => {
    configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
    for (const backend of testBackends()) {
      const home = mkdtempSync(join(tmpdir(), `gbrain-10886-${backend}-`));
      if (backend === 'pglite') {
        const engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        backends.push({ backend, engine, home });
      } else {
        const isolated = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        await isolated.engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        backends.push({ backend, engine: isolated.engine, home, databaseUrl: isolated.databaseUrl, close: isolated.close });
      }
    }
  }, 180_000);

  afterAll(async () => {
    for (const entry of backends) {
      await disposePersistenceConsumer(entry.engine);
      await entry.engine.disconnect();
      await entry.close?.();
      rmSync(entry.home, { recursive: true, force: true });
    }
    resetGateway();
  });

  const unmanaged = async <T>(engine: BrainEngine, write: () => Promise<T>): Promise<T> => {
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try {
      return await write();
    } finally {
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
  };

  const putPage = (engine: BrainEngine, sourceId: string, body: string, frontmatter: Record<string, unknown> = {}, slug = SLUG) =>
    unmanaged(engine, () =>
      engine.putPage(slug, { type: 'note', title: 'Launch review', compiled_truth: body, timeline: '', frontmatter }, { sourceId }),
    );

  const withdraw = (engine: BrainEngine, sourceId: string, claim: string, subject = SLUG) =>
    engine.executeRaw(
      'INSERT INTO fact_withdrawals(source_id, visibility, subject, fact_hash) VALUES($1,$2,$3,gbrain_fact_fingerprint($4))',
      [sourceId, 'world', subject, claim],
    );

  const forEachBackend = async (body: (engine: BrainEngine, sourceId: string, backend: string) => Promise<void>) => {
    for (const entry of backends) {
      const sourceId = `reuse10886-${entry.backend}-${++seq}`;
      await unmanaged(entry.engine, () => entry.engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]));
      try {
        await withEnv({ GBRAIN_HOME: entry.home }, () => body(entry.engine, sourceId, entry.backend));
      } finally {
        await disposePersistenceConsumer(entry.engine);
      }
    }
  };

  test('22 consecutive takes-only edits make 0 model calls and keep atom_provenance_drift at 0', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, WORLD_PAGE_BODY);
      const first = copyingChat();
      expect((await run(engine, sourceId, first.chat)).status, backend).toBe('ok');
      expect(first.prompts.length, backend).toBe(1);
      const before = await liveAtoms(engine, sourceId);
      expect(before.length, backend).toBeGreaterThan(0);

      for (let i = 2; i <= 23; i++) {
        await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, i));
        expect(await countExtractAtomsBacklog(engine, sourceId), `${backend} edit ${i}`).toBe(1);
        const again = copyingChat();
        expect((await run(engine, sourceId, again.chat)).status, `${backend} edit ${i}`).toBe('ok');
        expect(again.prompts.length, `${backend} edit ${i}`).toBe(0);
        expect(await countExtractAtomsBacklog(engine, sourceId), `${backend} edit ${i}`).toBe(0);
      }

      expect(await liveAtoms(engine, sourceId), backend).toEqual(before);
      expect(await retiredAtomCount(engine, sourceId), backend).toBe(0);
      const drift = await computeAtomProvenanceDriftCheck(engine);
      expect(drift.status, backend).toBe('ok');
      expect((drift.details as { health?: string }).health, backend).toBeUndefined();
      expect((drift.details as { drifted?: number }).drifted, backend).toBe(0);
    }), 240_000);

  test('honest zero-yield page reuses across a takes-only edit with 0 model calls', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, WORLD_PAGE_BODY);
      const first = copyingChat(true);
      expect((await run(engine, sourceId, first.chat)).status, backend).toBe('ok');
      expect(first.prompts.length, backend).toBe(1);
      expect(await liveAtoms(engine, sourceId), backend).toHaveLength(0);

      await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, 2));
      const again = copyingChat();
      expect((await run(engine, sourceId, again.chat)).status, backend).toBe('ok');
      expect(again.prompts.length, backend).toBe(0);
      expect(await countExtractAtomsBacklog(engine, sourceId), backend).toBe(0);
    }), 120_000);

  test('v0.60.791.0-shaped checkpoints reuse immediately on upgrade; pre-digest checkpoints re-extract', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, WORLD_PAGE_BODY);
      await run(engine, sourceId, copyingChat().chat);
      const before = await liveAtoms(engine, sourceId);

      // Simulate exact v0.60.791.0 checkpoint shape: no atomCount/activationId/atomsContentHash/destination,
      // and pre-#10886 inputSha256 computed over raw sanitizeRemoteBody (with dangling empty ## Takes).
      const preFixDigest = legacyAtomInputDigest(sanitizeRemoteBody(WORLD_PAGE_BODY));
      await engine.executeRaw(
        `UPDATE op_checkpoints
            SET completed_keys = jsonb_build_array(((completed_keys->0) - 'atomCount' - 'activationId' - 'atomsContentHash' - 'destination') || jsonb_build_object('inputSha256', $2::text))
          WHERE op='managed-atoms' AND completed_keys->0->>'sourceId'=$1`,
        [sourceId, preFixDigest],
      );
      await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, 2));
      const upgraded = copyingChat();
      expect((await run(engine, sourceId, upgraded.chat)).status, backend).toBe('ok');
      expect(upgraded.prompts.length, backend).toBe(0);
      expect(await liveAtoms(engine, sourceId), backend).toEqual(before);

      // Strip inputSha256 (pre-digest legacy checkpoint): must re-extract.
      await engine.executeRaw(
        `UPDATE op_checkpoints
            SET completed_keys = jsonb_build_array((completed_keys->0) - 'inputSha256')
          WHERE op='managed-atoms' AND completed_keys->0->>'sourceId'=$1`,
        [sourceId],
      );
      await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, 3));
      const legacy = copyingChat();
      expect((await run(engine, sourceId, legacy.chat)).status, backend).toBe('ok');
      expect(legacy.prompts.length, backend).toBe(1);
    }), 120_000);

  test('genuine prose edit re-extracts instead of reusing', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, PROSE('canaryalpha10886'));
      const first = copyingChat();
      await run(engine, sourceId, first.chat);
      expect(first.prompts.length, backend).toBe(1);

      await putPage(engine, sourceId, PROSE('canarybeta10886'));
      const edited = copyingChat();
      await run(engine, sourceId, edited.chat);
      expect(edited.prompts.length, backend).toBe(1);
      expect((await liveAtoms(engine, sourceId)).map(a => a.text).join('\n'), backend).toContain('canarybeta10886');
    }), 120_000);

  test('world withdrawal invalidates reuse; post-withdrawal empty rescan with surviving atom also re-extracts on takes edit', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      const body = `${WORLD_PAGE_BODY}\n\n${renderFactsTable([fact(1, WITHDRAWN), fact(2, RETAINED)])}`;
      await putPage(engine, sourceId, body);
      await run(engine, sourceId, copyingChat().chat);

      // Unrelated source-wide withdrawal + takes edit: both reuse (0 calls).
      await withdraw(engine, sourceId, 'Acme-example unrelated claim canaryunrel10886', '*');
      const unrel = copyingChat();
      await run(engine, sourceId, unrel.chat);
      expect(unrel.prompts.length, backend).toBe(0);
      await putPage(engine, sourceId, withExtraTake(body, 2));
      const takesAfterUnrel = copyingChat();
      await run(engine, sourceId, takesAfterUnrel.chat);
      expect(takesAfterUnrel.prompts.length, backend).toBe(0);

      // Real withdrawal of a claim on this page + takes edit: must re-extract (inputSha256 changed).
      await withdraw(engine, sourceId, WITHDRAWN);
      await putPage(engine, sourceId, withExtraTake(body, 3));
      const emptyRescan = copyingChat(true);
      await run(engine, sourceId, emptyRescan.chat);
      expect(emptyRescan.prompts.length, backend).toBe(1);
      // Empty rescan retired the withdrawn-quote atom, leaving unquoted/retained atoms live from before the withdrawal.
      expect((await liveAtoms(engine, sourceId)).length, backend).toBeGreaterThan(0);

      // A subsequent takes-only edit must NOT reuse that zero-atom rescan while earlier atoms survive.
      await putPage(engine, sourceId, withExtraTake(body, 4));
      const afterEmpty = copyingChat();
      await run(engine, sourceId, afterEmpty.chat);
      expect(afterEmpty.prompts.length, backend).toBe(1);
      expect(afterEmpty.prompts[0], backend).not.toContain('canarywithdrawn10886');
      expect((await liveAtoms(engine, sourceId)).map(a => a.text).join('\n'), backend).not.toContain('canarywithdrawn10886');
    }), 180_000);

  test('soft-deleted or missing atoms refuse reuse on takes-only edit', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, PROSE('canaryalpha10886') + '\n\n' + WORLD_PAGE_BODY);
      await run(engine, sourceId, copyingChat().chat);
      const atoms = await liveAtoms(engine, sourceId);
      expect(atoms.length, backend).toBeGreaterThanOrEqual(2);

      // Delete one previously extracted atom -> takes edit must re-extract.
      await unmanaged(engine, () =>
        engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id=$1 AND slug=$2`, [sourceId, atoms[0]!.slug]),
      );
      await putPage(engine, sourceId, PROSE('canaryalpha10886') + '\n\n' + withExtraTake(WORLD_PAGE_BODY, 2));
      const afterOneDeleted = copyingChat();
      await run(engine, sourceId, afterOneDeleted.chat);
      expect(afterOneDeleted.prompts.length, backend).toBe(1);

      // Delete all atoms -> takes edit must re-extract.
      await unmanaged(engine, () =>
        engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE source_id=$1 AND type='atom' AND deleted_at IS NULL`, [sourceId]),
      );
      await putPage(engine, sourceId, PROSE('canaryalpha10886') + '\n\n' + withExtraTake(WORLD_PAGE_BODY, 3));
      const afterAllDeleted = copyingChat();
      await run(engine, sourceId, afterAllDeleted.chat);
      expect(afterAllDeleted.prompts.length, backend).toBe(1);
    }), 180_000);

  test('visibility or frontmatter date change with unchanged prose refuses reuse', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, WORLD_PAGE_BODY, { date: '2026-01-15' });
      await run(engine, sourceId, copyingChat().chat);
      for (const atom of await liveAtoms(engine, sourceId)) expect(atom.visibility, backend).toBe('world');

      // Frontmatter date change with unchanged prose: must re-extract.
      await putPage(engine, sourceId, WORLD_PAGE_BODY, { date: '2026-06-01' });
      const dateChange = copyingChat();
      await run(engine, sourceId, dateChange.chat);
      expect(dateChange.prompts.length, backend).toBe(1);
      for (const atom of await liveAtoms(engine, sourceId)) {
        expect(String(atom.date), backend).toContain('2026-06-01');
      }

      // Visibility change (world -> confidential/private) with unchanged prose: must re-extract.
      await putPage(engine, sourceId, WORLD_PAGE_BODY, { date: '2026-06-01', access: 'confidential' });
      const visChange = copyingChat();
      await run(engine, sourceId, visChange.chat);
      expect(visChange.prompts.length, backend).toBe(1);
      for (const atom of await liveAtoms(engine, sourceId)) expect(atom.visibility, backend).toBe('private');
    }), 180_000);

  test('revert after a partial extraction of newer prose refuses reuse of the older matching checkpoint', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, PROSE('canaryalpha10886') + '\n\n' + WORLD_PAGE_BODY);
      await run(engine, sourceId, copyingChat().chat);

      await engine.setConfig('cycle.extract_atoms.max_input_chars', '1000');
      try {
        await putPage(engine, sourceId, `${PROSE('canarybeta10886')}\n\n${PROSE('longer review text')}`);
        const partial = copyingChat();
        await run(engine, sourceId, partial.chat);
        expect(partial.prompts.length, backend).toBe(1);
      } finally {
        await engine.setConfig('cycle.extract_atoms.max_input_chars', '0');
      }

      // Revert prose back to alpha (with a takes edit so content_hash is brand new, matching alpha's inputSha256):
      // newest completion is partial, so it must NOT reuse alpha's older checkpoint.
      await putPage(engine, sourceId, PROSE('canaryalpha10886') + '\n\n' + withExtraTake(WORLD_PAGE_BODY, 2));
      const reverted = copyingChat();
      await run(engine, sourceId, reverted.chat);
      expect(reverted.prompts.length, backend).toBe(1);
    }), 180_000);

  test('deactivating managed mode leaves extract_atoms_page_state digest null so classic mode re-extracts on date change', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, WORLD_PAGE_BODY, { date: '2026-01-15' });
      const first = copyingChat();
      await run(engine, sourceId, first.chat);
      expect(first.prompts.length, backend).toBe(1);

      // Deactivate managed persistence (switch back to classic mode) and simulate a pre-existing
      // legacy input_sha256 left in extract_atoms_page_state; classic reuse still refuses while managed atoms exist.
      const [pageRow] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, SLUG]);
      await engine.executeRaw(
        `UPDATE extract_atoms_page_state SET input_sha256=$2 WHERE page_id=$1`,
        [pageRow!.id, legacyAtomInputDigest(sanitizeRemoteBody(WORLD_PAGE_BODY))],
      );
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      try {
        await engine.putPage(SLUG, { type: 'note', title: 'Launch review', compiled_truth: WORLD_PAGE_BODY, timeline: '', frontmatter: { date: '2026-07-01' } }, { sourceId });
        const classic = copyingChat();
        await run(engine, sourceId, classic.chat);
        expect(classic.prompts.length, backend).toBe(1);
      } finally {
        await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
      }
    }), 120_000);

  test('post-upgrade bare ## Takes heading followed by a takes fence does not falsely match legacyInputSha256', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      const bareHeading = `${WORLD_PAGE_BODY}\n\n## Takes`;
      await putPage(engine, sourceId, bareHeading);
      const first = copyingChat();
      await run(engine, sourceId, first.chat);
      expect(first.prompts.length, backend).toBe(1);

      const withFenceUnderHeading = `${WORLD_PAGE_BODY}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | Acme-example added EU billing. | take | brain | 0.7 | 2026-02 | test |\n<!--- gbrain:takes:end -->`;
      await putPage(engine, sourceId, withFenceUnderHeading);
      const second = copyingChat();
      await run(engine, sourceId, second.chat);
      expect(second.prompts.length, backend).toBe(1);
    }), 120_000);

  test('concurrent reuse race settles cleanly when a sibling drain already committed the same drainKey', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      await putPage(engine, sourceId, WORLD_PAGE_BODY, { date: '2026-01-15' });
      await run(engine, sourceId, copyingChat().chat);

      await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, 2), { date: '2026-01-15' });
      const session = await managedAtomSession(engine, sourceId);
      expect(session, backend).toBeTruthy();
      const page = (await engine.getPage(SLUG, { sourceId }))!;
      const input = extractAtomsInput({ kind: 'page', slug: SLUG, content: page.compiled_truth, contentHash: page.content_hash! }, 50_000);
      const origin = (await readAtomOrigin(engine, session!, { kind: 'page', slug: SLUG, content: page.compiled_truth, contentHash: page.content_hash! }))!;
      origin.inputSha256 = input.inputSha256;

      // First caller wins the insert; second caller hits ON CONFLICT against the clean completion and still settles true.
      const item = { slug: SLUG, content: page.compiled_truth, contentHash: page.content_hash! };
      const firstReuse = await reuseManagedAtomCompletion(engine, session!, origin, item, input.promptContent, { visibility: 'world', date: '2026-01-15', legacyInputSha256s: input.legacyInputSha256s });
      expect(firstReuse, backend).toBe(true);
      const racingReuse = await reuseManagedAtomCompletion(engine, session!, origin, item, input.promptContent, { visibility: 'world', date: '2026-01-15', legacyInputSha256s: input.legacyInputSha256s });
      expect(racingReuse, backend).toBe(true);
    }), 120_000);

  test('connector database-only completion does not skip file materialization after a canonical worktree claims the source', async () => {
    for (const backend of testBackends()) {
      await managedBrain(async ({ engine }) => {
        const sourceId = 'conn-claim-10886';
        const claimDir = mkdtempSync(join(tmpdir(), `gbrain-10886-claim-${backend}-`));
        try {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          try {
            await engine.executeRaw(
              `INSERT INTO sources(id, name, local_path, config) VALUES($1, $1, $2, '{"kind":"slack"}'::jsonb)`,
              [sourceId, claimDir],
            );
            await engine.putPage(SLUG, { type: 'note', title: 'Launch review', compiled_truth: WORLD_PAGE_BODY, timeline: '', frontmatter: {} }, { sourceId });
          } finally {
            await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          }

          // Unbound connector extracts database-only (no worktree binding yet -> no atom files on disk).
          const dbOnly = copyingChat();
          expect((await run(engine, sourceId, dbOnly.chat)).status, backend).toBe('ok');
          expect(dbOnly.prompts.length, backend).toBe(1);
          const atomsAfterDb = await liveAtoms(engine, sourceId);
          expect(atomsAfterDb.length, backend).toBeGreaterThan(0);
          for (const atom of atomsAfterDb) {
            expect(existsSync(join(claimDir, `${atom.slug}.md`)), backend).toBe(false);
          }

          // Claim a canonical worktree for this connector source (keeping the same source incarnation)
          // and apply a takes-only edit. Reuse MUST NOT settle the owner run from the DB-only checkpoint.
          await claimWorktree(engine, sourceId, claimDir);
          await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
          try {
            await engine.putPage(SLUG, { type: 'note', title: 'Launch review', compiled_truth: withExtraTake(WORLD_PAGE_BODY, 2), timeline: '', frontmatter: {} }, { sourceId });
          } finally {
            await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
          }

          const afterClaim = copyingChat();
          expect((await run(engine, sourceId, afterClaim.chat)).status, backend).toBe('ok');
          expect(afterClaim.prompts.length, backend).toBe(1);
          const atomsAfterClaim = await liveAtoms(engine, sourceId);
          expect(atomsAfterClaim.length, backend).toBeGreaterThan(0);
          for (const atom of atomsAfterClaim) {
            expect(existsSync(join(claimDir, `${atom.slug}.md`)), `${backend} atom file materialized`).toBe(true);
          }
        } finally {
          rmSync(claimDir, { recursive: true, force: true });
        }
      }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
    }
  }, 180_000);



  test('sanitizeAtomPageBody stays linear on long blank-line runs with many takes fences (headed and headingless)', () => {
    const blanks = '\n'.repeat(20_000);
    const headedFences = Array.from({ length: 50 }, (_, i) => `\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| ${i + 1} | Take ${i + 1} | take | brain | 0.7 | 2026-02 | test |\n<!--- gbrain:takes:end -->`).join('');
    const headinglessFences = Array.from({ length: 200 }, (_, i) => `\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| ${i + 1} | Take ${i + 1} | take | brain | 0.7 | 2026-02 | test |\n<!--- gbrain:takes:end -->`).join('');
    const baseline = extractAtomsInput({ kind: 'page', slug: SLUG, content: WORLD_PAGE_BODY, contentHash: 'b'.repeat(64) }, 50_000);
    const t0 = performance.now();
    const r1 = extractAtomsInput({ kind: 'page', slug: SLUG, content: `${WORLD_PAGE_BODY}${blanks}${headedFences}`, contentHash: 'a'.repeat(64) }, 50_000);
    const r2 = extractAtomsInput({ kind: 'page', slug: SLUG, content: `${WORLD_PAGE_BODY}${blanks}${headinglessFences}`, contentHash: 'c'.repeat(64) }, 50_000);
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect(r1.inputSha256).toBe(baseline.inputSha256);
    expect(r2.inputSha256).toBe(baseline.inputSha256);
  });

  test('pre-upgrade prose-only page reuses with 0 model calls when its first ## Takes section is added after upgrade', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      const proseOnly = `${PROSE('canaryalpha10886')}\n`;
      await putPage(engine, sourceId, proseOnly);
      await run(engine, sourceId, copyingChat().chat);
      const before = await liveAtoms(engine, sourceId);
      expect(before.length, backend).toBeGreaterThan(0);

      // Simulate pre-#10886 checkpoint: old v1 digest over plain proseOnly (no ## Takes yet).
      await engine.executeRaw(
        `UPDATE op_checkpoints
            SET completed_keys = jsonb_build_array(((completed_keys->0) - 'atomCount' - 'activationId' - 'atomsContentHash' - 'destination') || jsonb_build_object('inputSha256', $2::text))
          WHERE op='managed-atoms' AND completed_keys->0->>'sourceId'=$1`,
        [sourceId, legacyAtomInputDigest(sanitizeRemoteBody(proseOnly))],
      );
      const withFirstTake = `${proseOnly}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | Acme-example expands EU support. | take | brain | 0.7 | 2026-02 | test |\n<!--- gbrain:takes:end -->`;
      await putPage(engine, sourceId, withFirstTake);
      const upgraded = copyingChat();
      expect((await run(engine, sourceId, upgraded.chat)).status, backend).toBe('ok');
      expect(upgraded.prompts.length, backend).toBe(0);
      expect(await liveAtoms(engine, sourceId), backend).toEqual(before);
    }), 120_000);

  test('legacy checkpoint without destination or receipt refuses reuse under a worktree binding', async () => {
    for (const backend of testBackends()) {
      await managedBrain(async ({ engine, root, ctx }) => {
        const slug = 'notes/legacy-worktree-check';
        await putManaged(ctx, slug, PROSE('canaryalpha10886'));
        expect((await run(engine, 'default', copyingChat().chat)).status, backend).toBe('ok');
        await engine.executeRaw(
          `UPDATE op_checkpoints
              SET completed_keys = jsonb_build_array((completed_keys->0) - 'destination' - 'requestId')
            WHERE op='managed-atoms' AND completed_keys->0->>'locator'=$1`,
          [slug],
        );
        const proposal = await insertProposal(engine, 'default', slug, 'Acme-example opens EU office');
        await acceptProposal({ engine, brainDir: root, sourceId: 'default', config: ctx.config }, proposal);
        const again = copyingChat();
        expect((await run(engine, 'default', again.chat)).status, backend).toBe('ok');
        expect(again.prompts.length, backend).toBe(1);
      }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
    }
  }, 180_000);

  test('pre-upgrade large-page watermark keeps reading appended tail instead of skipping it after upgrade', () => {
    const cap = 1000;
    const prefix = `${PROSE('canaryalpha10886')}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | ${HIDDEN_TAKE_ROW} | take | brain | 0.6 | 2026-01 | test |\n<!--- gbrain:takes:end -->\n\n${'Additional context paragraph for launch review. '.repeat(25)}`;
    const preUpgradeBody = sanitizeRemoteBody(prefix);
    expect(preUpgradeBody.length).toBeGreaterThan(cap);
    const oldPlan = planExtraction(preUpgradeBody, null, { cap, pipeline: 'extract_atoms', emptyTail: 'head' });
    const storedWatermark = { pipelineVersion: EXTRACTION_PIPELINE_VERSION.extract_atoms, bytes: oldPlan.next.bytes, sha256: oldPlan.next.sha256 };

    const appended = `${prefix}\n\n## New Decision\n\nAcme-example approved the Q4 rollout gate.`;
    const input = extractAtomsInput({ kind: 'page', slug: SLUG, content: appended, contentHash: 'c'.repeat(64) }, cap, storedWatermark);
    expect(input.plan?.mode).toBe('tail');
    expect(input.promptContent).toContain('Acme-example approved the Q4 rollout gate.');
  });

  test('## Takes heading followed by hidden fence and visible prose keeps its heading in model input and digest', () => {
    const withHeadingAndProse = `${PROSE('canaryalpha10886')}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | ${HIDDEN_TAKE_ROW} | take | brain | 0.6 | 2026-01 | test |\n<!--- gbrain:takes:end -->\n\nManual opinion paragraph kept outside the fence.`;
    const withSecondTake = withExtraTake(withHeadingAndProse, 2);
    const withoutHeading = `${PROSE('canaryalpha10886')}\n\nManual opinion paragraph kept outside the fence.`;

    const a = extractAtomsInput({ kind: 'page', slug: SLUG, content: withHeadingAndProse, contentHash: '1'.repeat(64) }, 50_000);
    const b = extractAtomsInput({ kind: 'page', slug: SLUG, content: withSecondTake, contentHash: '2'.repeat(64) }, 50_000);
    const c = extractAtomsInput({ kind: 'page', slug: SLUG, content: withoutHeading, contentHash: '3'.repeat(64) }, 50_000);

    expect(a.promptContent).toContain('## Takes');
    expect(a.promptContent).toContain('Manual opinion paragraph kept outside the fence.');
    expect(a.inputSha256).toBe(b.inputSha256);
    expect(a.inputSha256).not.toBe(c.inputSha256);
  });

  test('sanitizeAtomPageBody stays strictly linear across internal blank lines, long lines with empty fences, and 4k/8k headed fences', () => {
    const emptyTakesFence = `<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | ${HIDDEN_TAKE_ROW} | take | brain | 0.6 | 2026-01 | test |\n<!--- gbrain:takes:end -->`;
    // 1. Internal run of blank lines before trailing prose (catches unanchored /[\r\n]+$/ backtracking).
    const internalBlanks = `# Heading\n${'\n'.repeat(120_000)}Trailing prose after blank lines.`;
    const tBlanks0 = performance.now();
    const outBlanks = extractAtomsInput({ kind: 'page', slug: SLUG, content: internalBlanks, contentHash: '4'.repeat(64) }, 50_000);
    const blanksMs = performance.now() - tBlanks0;
    expect(outBlanks.inputSha256).toBeTruthy();
    expect(blanksMs).toBeLessThan(500);

    // 2. Very long line followed by many headingless empty fences (catches repeated backward lastIndexOf).
    const longLineFences = `${'x'.repeat(250_000)}\n${`${emptyTakesFence}\n`.repeat(4_000)}`;
    const tLong0 = performance.now();
    const outLong = extractAtomsInput({ kind: 'page', slug: SLUG, content: longLineFences, contentHash: '5'.repeat(64) }, 50_000);
    const longMs = performance.now() - tLong0;
    expect(outLong.inputSha256).toBeTruthy();
    expect(longMs).toBeLessThan(500);

    // 3. Scaling check on headed empty takes fences (4k vs 8k; catches rope flattening).
    const mkHeaded = (n: number) => `# Title\n\n${`## Takes\n\n${emptyTakesFence}\n\n`.repeat(n)}Closing prose.`;
    const headed4k = mkHeaded(4_000);
    const headed8k = mkHeaded(8_000);
    const t4k0 = performance.now();
    extractAtomsInput({ kind: 'page', slug: SLUG, content: headed4k, contentHash: '6'.repeat(64) }, 50_000);
    const ms4k = performance.now() - t4k0;
    const t8k0 = performance.now();
    extractAtomsInput({ kind: 'page', slug: SLUG, content: headed8k, contentHash: '7'.repeat(64) }, 50_000);
    const ms8k = performance.now() - t8k0;
    expect(ms8k).toBeLessThan(500);
    expect(ms8k).toBeLessThan(Math.max(ms4k * 3.5, 100));
  });

  test('retained-generation unchanged completion and identical-atom prose edit preserve reuse with 0 model calls', () =>
    forEachBackend(async (engine, sourceId, backend) => {
      // (a) Prose edit that produces the exact same atom title + body still records actual atomCount so a takes-only edit reuses with 0 calls.
      const prose1 = `# Launch review\n\n${'The team measures every launch against clear exit criteria. '.repeat(10)}`;
      const prose2 = `# Launch review\n\n${'The team measures every launch against clear exit criteria. '.repeat(10)}\n\nMinor prose note that yields the same atom.`;
      await putPage(engine, sourceId, prose1);
      await run(engine, sourceId, copyingChat().chat);
      const atomsAfter1 = await liveAtoms(engine, sourceId);
      expect(atomsAfter1.length, backend).toBe(1);

      await putPage(engine, sourceId, prose2);
      const onProseEdit = copyingChat();
      await run(engine, sourceId, onProseEdit.chat);
      expect(onProseEdit.prompts.length, backend).toBe(1);
      const atomsAfter2 = await liveAtoms(engine, sourceId);
      expect(atomsAfter2.length, backend).toBe(1);

      const withTake = `${prose2}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | Acme-example keeps clear exit criteria. | take | brain | 0.7 | 2026-02 | test |\n<!--- gbrain:takes:end -->`;
      await putPage(engine, sourceId, withTake);
      const afterTake = copyingChat();
      await run(engine, sourceId, afterTake.chat);
      expect(afterTake.prompts.length, backend).toBe(0);
      expect(await liveAtoms(engine, sourceId), backend).toEqual(atomsAfter2);

      // (b) Direct retained-generation unchanged completion (no children, no activationId) stamps live atomCount, activationId, and atomsContentHash.
      const prose3 = `${prose2}\n\nSecond prose note keeping the retained generation.`;
      await putPage(engine, sourceId, prose3);
      const session = (await managedAtomSession(engine, sourceId))!;
      const page3 = (await engine.getPage(SLUG, { sourceId }))!;
      const input3 = extractAtomsInput({ kind: 'page', slug: SLUG, content: page3.compiled_truth, contentHash: page3.content_hash! }, 50_000);
      const origin3 = (await readAtomOrigin(engine, session, { kind: 'page', slug: SLUG, content: page3.compiled_truth, contentHash: page3.content_hash! }))!;
      origin3.inputSha256 = input3.inputSha256;
      await publishManagedAtoms(engine, session, origin3, [], undefined, undefined, undefined, { kind: 'atom', sourceId, ownerKey: `source_slug:${SLUG}` });

      const withTake3 = `${prose3}\n\n## Takes\n\n<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | Acme-example expands retained coverage. | take | brain | 0.7 | 2026-02 | test |\n<!--- gbrain:takes:end -->`;
      await putPage(engine, sourceId, withTake3);
      const afterRetainedTake = copyingChat();
      await run(engine, sourceId, afterRetainedTake.chat);
      expect(afterRetainedTake.prompts.length, backend).toBe(0);
      const drift = await computeAtomProvenanceDriftCheck(engine);
      expect(drift.status, backend).toBe('ok');
      expect((drift.details as { drifted?: number }).drifted, backend).toBe(0);
    }), 120_000);

  test('concurrent Postgres atom soft-delete serializes with reuseManagedAtomCompletion and refuses stale reuse', async () => {
    const pgEntry = backends.find(b => b.backend === 'postgres');
    if (!pgEntry?.databaseUrl) return;
    const { engine, databaseUrl, home } = pgEntry;
    const sourceId = `s10886-conc-${++seq}`;
    await unmanaged(engine, () => engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [sourceId]));
    const engine2 = new PostgresEngine();
    await engine2.connect({ database_url: databaseUrl, poolSize: 1 });
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await putPage(engine, sourceId, WORLD_PAGE_BODY);
        await run(engine, sourceId, copyingChat().chat);
        const [atomRow] = await liveAtoms(engine, sourceId);
        expect(atomRow?.slug).toBeTruthy();

        await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, 2));
        const session = (await managedAtomSession(engine, sourceId))!;
        const pageRow = (await engine.getPage(SLUG, { sourceId }))!;
        const input = extractAtomsInput({ kind: 'page', slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! }, 50_000);
        const origin = (await readAtomOrigin(engine, session, { kind: 'page', slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! }))!;
        origin.inputSha256 = input.inputSha256;

        let releaseDelete!: () => void;
        let lockHeld!: () => void;
        const lockHeldPromise = new Promise<void>(resolve => { lockHeld = resolve; });
        const releasePromise = new Promise<void>(resolve => { releaseDelete = resolve; });

        const deleter = engine2.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
          const updated = await tx.executeRaw<{ id: number }>(
            `UPDATE pages SET deleted_at = now(), frontmatter = frontmatter || '{"retired_by":"stale-atoms"}'::jsonb WHERE source_id = $1 AND slug = $2 RETURNING id`,
            [sourceId, atomRow!.slug],
          );
          expect(updated.length).toBe(1);
          lockHeld();
          await releasePromise;
        }, TEST_WRITE_ATTRIBUTION));

        await lockHeldPromise;
        let reuseDone = false;
        const reusePromise = reuseManagedAtomCompletion(engine, session, origin,
          { slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! },
          input.promptContent, { visibility: 'world', date: null, legacyInputSha256s: input.legacyInputSha256s })
          .then(res => { reuseDone = true; return res; });

        try {
          await new Promise(resolve => setTimeout(resolve, 200));
          // Must wait on the atom row lock instead of stamping complete while a delete is in flight.
          expect(reuseDone).toBe(false);
        } finally {
          releaseDelete();
          await deleter;
        }

        expect(await reusePromise).toBe(false);
        const after = copyingChat();
        expect((await run(engine, sourceId, after.chat)).status).toBe('ok');
        expect(after.prompts.length).toBe(1);
      });
    } finally {
      await disposePersistenceConsumer(engine);
      await engine2.disconnect();
    }
  }, 120_000);

  test('tab-indented lines inside ## Takes are treated as visible code, never as ATX headings', () => {
    const emptyTakesFence = `<!--- gbrain:takes:begin -->\n| # | Take | Kind | Scope | Confidence | Date | Source |\n|---|---|---|---|---|---|---|\n| 1 | ${HIDDEN_TAKE_ROW} | take | brain | 0.6 | 2026-01 | test |\n<!--- gbrain:takes:end -->`;
    // (a) \t# literal code is indented code (column 4), not a section-ending ATX heading.
    const withTabCodeUnderTakes = `${PROSE('canaryalpha10886')}\n\n## Takes\n\n${emptyTakesFence}\n\n\t# literal code\n\nFollow-up prose.`;
    const withoutTakesHeading = `${PROSE('canaryalpha10886')}\n\n\t# literal code\n\nFollow-up prose.`;
    const a = extractAtomsInput({ kind: 'page', slug: SLUG, content: withTabCodeUnderTakes, contentHash: 'a'.repeat(64) }, 50_000);
    const b = extractAtomsInput({ kind: 'page', slug: SLUG, content: withoutTakesHeading, contentHash: 'b'.repeat(64) }, 50_000);
    expect(a.inputSha256).not.toBe(b.inputSha256);

    // (b) \t## Takes is an indented code line, not an ATX heading, so it must never be stripped.
    const withTabTakesCode = `${PROSE('canaryalpha10886')}\n\n\t## Takes\n\n${emptyTakesFence}`;
    const proseOnly = PROSE('canaryalpha10886');
    const c = extractAtomsInput({ kind: 'page', slug: SLUG, content: withTabTakesCode, contentHash: 'c'.repeat(64) }, 50_000);
    const d = extractAtomsInput({ kind: 'page', slug: SLUG, content: proseOnly, contentHash: 'd'.repeat(64) }, 50_000);
    expect(c.inputSha256).not.toBe(d.inputSha256);
  });

  test('post-preflight claimWorktree on an unbound connector refuses reuse from the stale database-only session', async () => {
    for (const backend of testBackends()) {
      await managedBrain(async ({ engine }) => {
        const sourceId = `conn-race-10886-${backend}`;
        const claimDir = mkdtempSync(join(tmpdir(), `gbrain-10886-claim-race-${backend}-`));
        try {
          await unmanaged(engine, async () => {
            await engine.executeRaw(
              `INSERT INTO sources(id, name, local_path, config) VALUES($1, $1, $2, '{"kind":"slack"}'::jsonb)`,
              [sourceId, claimDir],
            );
            await engine.putPage(SLUG, { type: 'note', title: 'Launch review', compiled_truth: WORLD_PAGE_BODY, timeline: '', frontmatter: { visibility: 'world', date: '2026-01-15' } }, { sourceId });
          });

          // 1. Initial DB-only extraction on unbound connector source.
          const first = copyingChat();
          expect((await run(engine, sourceId, first.chat)).status, backend).toBe('ok');
          expect(first.prompts.length, backend).toBe(1);

          // 2. Takes-only edit + preflight BEFORE claimWorktree (stale DB-only session).
          await putPage(engine, sourceId, withExtraTake(WORLD_PAGE_BODY, 2), { visibility: 'world', date: '2026-01-15' });
          const staleSession = (await managedAtomSession(engine, sourceId))!;
          expect(staleSession.binding, backend).toBeNull();
          const pageRow = (await engine.getPage(SLUG, { sourceId }))!;
          const input = extractAtomsInput({ kind: 'page', slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! }, 50_000);
          const origin = (await readAtomOrigin(engine, staleSession, { kind: 'page', slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! }))!;
          origin.inputSha256 = input.inputSha256;

          // 3. Canonical owner claims the connector AFTER preflight, BEFORE reuse runs.
          await claimWorktree(engine, sourceId, claimDir);

          // 4. Stale DB-only session must report stale_session so atom files are not stranded.
          const reused = await reuseManagedAtomCompletion(
            engine, staleSession, origin,
            { slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! },
            input.promptContent, { visibility: 'world', date: '2026-01-15', legacyInputSha256s: input.legacyInputSha256s },
          );
          expect(reused, backend).toBe('stale_session');

          // 5. Fresh owner drain still sees the page, extracts once, and materializes atom files on disk.
          const afterClaim = copyingChat();
          expect((await run(engine, sourceId, afterClaim.chat)).status, backend).toBe('ok');
          expect(afterClaim.prompts.length, backend).toBe(1);
          const atoms = await liveAtoms(engine, sourceId);
          expect(atoms.length, backend).toBeGreaterThan(0);
          for (const atom of atoms) {
            expect(existsSync(join(claimDir, `${atom.slug}.md`)), `${backend}: ${atom.slug}.md`).toBe(true);
          }
        } finally {
          rmSync(claimDir, { recursive: true, force: true });
        }
      }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
    }
  }, 180_000);

  test('claimed source in database-only mode (sync.write_through=false) reuses unchanged input with 0 model calls and refuses stale reuse when write_through flips on', async () => {
    for (const backend of testBackends()) {
      await managedBrain(async ({ engine, root }) => {
        await engine.setConfig('sync.write_through', 'false');
        await putPage(engine, 'default', WORLD_PAGE_BODY, { visibility: 'world', date: '2026-01-15' });

        // 1. Initial DB-only extraction on a physically claimed worktree with write_through disabled.
        const first = copyingChat();
        expect((await run(engine, 'default', first.chat)).status, backend).toBe('ok');
        expect(first.prompts.length, backend).toBe(1);

        // 2. Takes-only edit while still claimed + write_through=false must reuse with 0 model calls.
        await putPage(engine, 'default', withExtraTake(WORLD_PAGE_BODY, 2), { visibility: 'world', date: '2026-01-15' });
        const second = copyingChat();
        expect((await run(engine, 'default', second.chat)).status, backend).toBe('ok');
        expect(second.prompts.length, backend).toBe(0);
        expect(await countExtractAtomsBacklog(engine, 'default'), backend).toBe(0);

        // 3. Post-preflight flip of sync.write_through=true must refuse reuse on the stale DB-only session.
        await putPage(engine, 'default', withExtraTake(withExtraTake(WORLD_PAGE_BODY, 2), 3), { visibility: 'world', date: '2026-01-15' });
        const staleSession = (await managedAtomSession(engine, 'default'))!;
        expect(staleSession.binding, backend).toBeNull();
        expect(staleSession.authority.databaseOnlyReason, backend).toBe('disabled_by_config');
        const pageRow = (await engine.getPage(SLUG, { sourceId: 'default' }))!;
        const input = extractAtomsInput({ kind: 'page', slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! }, 50_000);
        const origin = (await readAtomOrigin(engine, staleSession, { kind: 'page', slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! }))!;
        origin.inputSha256 = input.inputSha256;

        await engine.setConfig('sync.write_through', 'true');
        const reused = await reuseManagedAtomCompletion(
          engine, staleSession, origin,
          { slug: SLUG, content: pageRow.compiled_truth, contentHash: pageRow.content_hash! },
          input.promptContent, { visibility: 'world', date: '2026-01-15', legacyInputSha256s: input.legacyInputSha256s },
        );
        expect(reused, backend).toBe('stale_session');

        // 4. Fresh drain with write_through=true extracts once and materializes atom files on disk.
        const third = copyingChat();
        expect((await run(engine, 'default', third.chat)).status, backend).toBe('ok');
        expect(third.prompts.length, backend).toBe(1);
        const atoms = await liveAtoms(engine, 'default');
        expect(atoms.length, backend).toBeGreaterThan(0);
        for (const atom of atoms) {
          expect(existsSync(join(root, `${atom.slug}.md`)), `${backend}: ${atom.slug}.md`).toBe(true);
        }
      }, { databaseUrl: backend === 'postgres' ? requirePostgresTestDatabase() : undefined });
    }
  }, 180_000);

  test('mid-drain sync.write_through flip stops the stale drain early instead of calling the model and publishing with the stale session', async () => {
    const page1 = 'notes/a-first-page';
    const page2 = 'notes/b-second-page';
    const bodyA = WORLD_PAGE_BODY;
    const bodyB = WORLD_PAGE_BODY + '\n\nIndependent release milestone note for page 2.';
    const ordered = async (engine: BrainEngine) => {
      const p1 = (await engine.getPage(page1, { sourceId: 'default' }))!;
      const p2 = (await engine.getPage(page2, { sourceId: 'default' }))!;
      return [
        { slug: p1.slug, content: p1.compiled_truth, contentHash: p1.content_hash! },
        { slug: p2.slug, content: p2.compiled_truth, contentHash: p2.content_hash! },
      ];
    };
    for (const backend of testBackends()) {
      const dbUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
      // Direction 1: write_through=true -> false mid-drain must stop before page2's model call and stale file write.
      await managedBrain(async ({ engine }) => {
        await putPage(engine, 'default', bodyA, { visibility: 'world', date: '2026-01-15' }, page1);
        await putPage(engine, 'default', bodyB, { visibility: 'world', date: '2026-01-15' }, page2);
        const seed = copyingChat();
        expect((await run(engine, 'default', seed.chat)).status, backend).toBe('ok');
        expect(seed.prompts.length, backend).toBe(2);

        await putPage(engine, 'default', bodyA + '\n\nAdditional prose paragraph for page 1.', { visibility: 'world', date: '2026-01-15' }, page1);
        await putPage(engine, 'default', withExtraTake(bodyB, 2), { visibility: 'world', date: '2026-01-15' }, page2);
        const midFlipOff = copyingChat();
        const flipOffChat = async (opts: ChatOpts): Promise<ChatResult> => {
          const res = await midFlipOff.chat(opts);
          if (midFlipOff.prompts.length === 1) await engine.setConfig('sync.write_through', 'false');
          return res;
        };
        await runPhaseExtractAtoms(engine, { sourceId: 'default', _chat: flipOffChat, _transcripts: [], _pages: await ordered(engine) });
        expect(midFlipOff.prompts.length, backend + ' true->false').toBe(1);
        expect(await countExtractAtomsBacklog(engine, 'default'), backend + ' page2 remains in backlog').toBe(1);
      }, { databaseUrl: dbUrl });

      // Direction 2: write_through=false -> true mid-drain must stop before page2's model call and stale DB-only publish,
      // then a fresh drain under write_through=true extracts page2 once and materializes its atom files on disk.
      await managedBrain(async ({ engine, root }) => {
        await engine.setConfig('sync.write_through', 'false');
        await putPage(engine, 'default', bodyA, { visibility: 'world', date: '2026-01-15' }, page1);
        await putPage(engine, 'default', bodyB, { visibility: 'world', date: '2026-01-15' }, page2);
        const seed = copyingChat();
        expect((await run(engine, 'default', seed.chat)).status, backend).toBe('ok');
        expect(seed.prompts.length, backend).toBe(2);

        await putPage(engine, 'default', bodyA + '\n\nSecond prose edit for page 1.', { visibility: 'world', date: '2026-01-15' }, page1);
        await putPage(engine, 'default', withExtraTake(bodyB, 2), { visibility: 'world', date: '2026-01-15' }, page2);
        const midFlipOn = copyingChat();
        const flipOnChat = async (opts: ChatOpts): Promise<ChatResult> => {
          const res = await midFlipOn.chat(opts);
          if (midFlipOn.prompts.length === 1) await engine.setConfig('sync.write_through', 'true');
          return res;
        };
        await runPhaseExtractAtoms(engine, { sourceId: 'default', _chat: flipOnChat, _transcripts: [], _pages: await ordered(engine) });
        expect(midFlipOn.prompts.length, backend + ' false->true').toBe(1);
        expect(await countExtractAtomsBacklog(engine, 'default'), backend + ' page2 still queued for fresh owner').toBe(1);

        const fresh = copyingChat();
        expect((await run(engine, 'default', fresh.chat)).status, backend).toBe('ok');
        expect(fresh.prompts.length, backend).toBe(1);
        expect(await countExtractAtomsBacklog(engine, 'default'), backend).toBe(0);
        const page2Atoms = await engine.executeRaw<{ slug: string }>(
          "SELECT slug FROM pages WHERE source_id='default' AND type='atom' AND deleted_at IS NULL AND frontmatter->>'source_slug'=$1",
          [page2],
        );
        expect(page2Atoms.length, backend).toBeGreaterThan(0);
        for (const atom of page2Atoms) {
          expect(existsSync(join(root, `${atom.slug}.md`)), `${backend}: ${atom.slug}.md`).toBe(true);
        }
      }, { databaseUrl: dbUrl });
    }
  }, 180_000);
});
