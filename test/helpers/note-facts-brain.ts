/**
 * A brain whose notes are read by the real facts backstop with a stub model: `note` saves a page and extracts exactly the
 * claims the test says the model found in it. Runs managed (coordinated writes) or classic (no write owner), on PGLite or
 * on a fresh Postgres database.
 */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureGateway, resetGateway, __setChatTransportForTests, type ChatResult } from '../../src/core/ai/gateway.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runFactsBackstop } from '../../src/core/facts/backstop.ts';
import { operationsByName } from '../../src/core/operations.ts';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { makeFactsAbsorbHandler } from '../../src/core/minions/handlers/facts-absorb.ts';
import { runPersistenceEffects } from '../../src/core/persistence/effects.ts';
import { installFaultHook } from '../../src/core/persistence/fault-points.ts';
import { localHostId } from '../../src/core/persistence/identity.ts';
import { purgeDeletedPagesCoordinated } from '../../src/core/persistence/purge-deleted.ts';
import { durableGitRepo } from './git-publication.ts';
import { managedBrain, settleManagedGitEffects } from './managed-brain.ts';
import { isolatedSharedSkillsEngine } from './shared-skills-engine.ts';
import type { TestBackend } from './test-backends.ts';
import { waitForValue } from './wait-for.ts';
import { withEnv } from './with-env.ts';

export const ALICE = 'people/alice-example';
export const BOB = 'people/bob-example';
const MODEL = 'anthropic:claude-sonnet-4-6';
const KEYS = { ANTHROPIC_API_KEY: 'not-a-real-key' };

export interface SaidClaim { fact: string; entity?: string | null; valid_from?: string; attributed_to?: string }
export interface NoteRead { inserted: number; duplicate: number; fact_ids: number[]; withdrawn_skipped?: number; [key: string]: unknown }
export interface NoteFactsBrain {
  engine: BrainEngine;
  managed: boolean;
  op(name: string, params: Record<string, unknown>): Promise<Record<string, any>>;
  /** Saves the page without reading it; `whole` text gets no closing line of its own. */
  save(slug: string, text: string, whole?: boolean): Promise<void>;
  /** Saves the note and extracts it; the model finds `said`. */
  note(slug: string, text: string, said: Array<string | SaidClaim>, opts?: { visibility?: 'private' | 'world' }): Promise<NoteRead>;
  /** Extracts the saved note once more, unchanged. */
  read(slug: string, said: Array<string | SaidClaim>): Promise<NoteRead>;
  /** Saves the note the way an agent does: `put_page` queues the facts job, and the jobs handler runs it. */
  written(slug: string, text: string, said: Array<string | SaidClaim>): Promise<NoteRead>;
  /** The user states a fact; `replaces` names the claim it corrects. */
  remember(fact: string, opts?: { replaces?: string; entity?: string; valid_until?: string; visibility?: 'private' | 'world' }): Promise<Record<string, any>>;
  /** What `remember` with `replaces` leaves in the database, for a moment when no other write can run. */
  correctedRow(fact: string, replacement: string): Promise<void>;
  forget(fact: string): Promise<void>;
  /** The active fact's validity ends in the past. */
  lapse(fact: string): Promise<void>;
  /** Adds text at the end of a saved note and extracts it; the model finds `said`. */
  append(slug: string, text: string, said: Array<string | SaidClaim>): Promise<NoteRead>;
  /** Records a purge tombstone for a claim about ALICE. */
  tombstone(fact: string, requestId: string | null, reason: string, visibility?: 'private' | 'world'): Promise<void>;
  /** Runs `act` once, after the first extraction request of `run` was prepared and before it is published. */
  whileSaving<T>(act: () => Promise<unknown>, run: () => Promise<T>): Promise<T>;
  /** The automatic purge takes `fact` at that moment. */
  purgedWhileSaving<T>(fact: string, run: () => Promise<T>): Promise<T>;
  /** Deletes the page and runs the automatic purge of deleted pages, as if its 72 hours had passed. */
  expire(slug: string): Promise<void>;
  recalled(entity?: string): Promise<string[]>;
}

const TOMBSTONE = `INSERT INTO fact_purges(source_id,visibility,subject,fact_hash,request_id,actor,reason)
  VALUES ('default',$2,$3,gbrain_fact_fingerprint($1),$4::uuid,'fixture',$5) ON CONFLICT DO NOTHING`;
/** Extraction skips a page body under 80 characters. */
const FILLER = 'The rest of the hour went to the budget review, the invoices of the quarter and the plan for the next one.';
const markdown = (slug: string, text: string, whole = false) => {
  const person = slug.startsWith('people/');
  const day = /\d{4}-\d{2}-\d{2}/.exec(slug)?.[0];
  return `---\ntitle: ${person ? slug.slice(7) : 'Example note'}\ntype: ${person ? 'person' : 'meeting'}\n${day ? `date: ${day}\n` : ''}---\n${text}\n${whole ? '' : `\n${FILLER}\n`}`;
};

async function build(engine: BrainEngine, managed: boolean, ctx: OperationContext): Promise<NoteFactsBrain> {
  let found: SaidClaim[] = [];
  configureGateway({ embedding_disabled: true, env: KEYS } as never);
  __setChatTransportForTests((async (): Promise<ChatResult> => ({
    text: JSON.stringify({ facts: found.map(({ entity, ...claim }) => ({ kind: 'fact', confidence: 0.95, notability: 'high', ...claim, entity: entity === undefined ? ALICE : entity })) }),
    blocks: [], stopReason: 'end', model: MODEL, providerId: 'anthropic',
    usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } } as unknown as ChatResult)) as never);
  await engine.setConfig('facts.extraction_model', MODEL);
  await engine.setConfig('embedding_disabled', 'true');
  const op: NoteFactsBrain['op'] = (name, params) => operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Record<string, any>>;
  const save = async (slug: string, text: string, whole = false) => {
    const prior = await engine.readPageSnapshot(slug, { sourceId: 'default' });
    // The write's own extraction stays off: `note` reads the page itself, so every read is one the test asked for.
    await engine.setConfig('facts.extraction_enabled', 'false');
    await op('put_page', { slug, content: markdown(slug, text, whole), ...(prior ? { expected_revision: prior.revision } : {}) });
    await engine.setConfig('facts.extraction_enabled', 'true');
    if (managed) await settleManagedGitEffects(engine);
  };
  const activeId = async (fact: string) => {
    const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE fact=$1 AND expired_at IS NULL ORDER BY id DESC LIMIT 1', [fact]);
    if (!row) throw new Error(`no active fact: ${fact}`);
    return Number(row.id);
  };
  const read = async (slug: string, said: Array<string | SaidClaim>, visibility: 'private' | 'world' = 'private'): Promise<NoteRead> => {
    const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
    found = said.map(claim => typeof claim === 'string' ? { fact: claim } : claim);
    const result = await runFactsBackstop({ slug, type: page.type, compiled_truth: page.compiled_truth, frontmatter: page.frontmatter },
      { engine, sourceId: 'default', sessionId: `note:${slug}`, source: 'sync:import', mode: 'inline', remote: false, visibility }) as unknown as NoteRead;
    if (managed) await settleManagedGitEffects(engine);
    return result;
  };
  const raw = async <T>(fn: () => Promise<T>): Promise<T> => {
    if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    try { return await fn(); } finally { if (managed) await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
  };
  const brain: NoteFactsBrain = { engine, managed, op, save, read,
    async note(slug, text, said, opts = {}) {
      await save(slug, text);
      return read(slug, said, opts.visibility);
    },
    async append(slug, text, said) {
      const page = (await engine.getPage(slug, { sourceId: 'default' }))!;
      await save(slug, `${page.compiled_truth.trimEnd()}\n\n${text}`, true);
      return read(slug, said);
    },
    async written(slug, text, said) {
      const prior = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      await op('put_page', { slug, content: markdown(slug, text), ...(prior ? { expected_revision: prior.revision } : {}) });
      const { revision } = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      found = said.map(claim => typeof claim === 'string' ? { fact: claim } : claim);
      const job = await waitForValue(async () => {
        await runPersistenceEffects(engine, { engine: engine.kind }, { hostId: localHostId(), limit: 10 });
        return (await engine.executeRaw<{ id: number; data: Record<string, unknown> }>("SELECT id,data FROM minion_jobs WHERE name='facts-absorb' AND data->>'revision'=$1", [revision]))[0];
      }, { timeoutMs: 20_000, label: 'the facts job of a page write' });
      const result = await makeFactsAbsorbHandler(engine)({ id: job.id, name: 'facts-absorb', data: job.data, signal: new AbortController().signal } as never) as NoteRead;
      if (managed) await settleManagedGitEffects(engine);
      return result;
    },
    async remember(fact, opts = {}) {
      return op('remember', { fact, entity: opts.entity ?? ALICE, provenance: 'user, chat', visibility: opts.visibility ?? 'private',
        ...(opts.valid_until ? { valid_until: opts.valid_until } : {}), ...(opts.replaces ? { replaces: String(await activeId(opts.replaces)) } : {}) });
    },
    async correctedRow(fact, replacement) {
      const id = await activeId(fact);
      await raw(() => engine.executeRaw(`WITH correction AS (INSERT INTO facts(source_id,entity_slug,fact,kind,visibility,source)
        SELECT source_id,entity_slug,$2,kind,visibility,'remember' FROM facts WHERE id=$1 RETURNING id)
        UPDATE facts SET expired_at=now(),superseded_by=(SELECT id FROM correction) WHERE id=$1`, [id, replacement]));
    },
    async forget(fact) { await op('forget_fact', { id: await activeId(fact), reason: 'synthetic' }); },
    async lapse(fact) { const id = await activeId(fact); await raw(() => engine.executeRaw("UPDATE facts SET valid_until=now()-interval '1 hour' WHERE id=$1", [id])); },
    async tombstone(fact, requestId, reason, visibility = 'private') {
      await raw(() => engine.executeRaw(TOMBSTONE, [fact, visibility, ALICE, requestId, reason]));
    },
    purgedWhileSaving: (fact, run) => brain.whileSaving(() => engine.executeRaw(TOMBSTONE, [fact, 'private', ALICE, null, 'retention purge']), run),
    async whileSaving(act, run) {
      let once = false;
      installFaultHook(async (point, detail) => {
        if (once || point !== 'consumer:prepared' || detail.operation !== 'extract_facts') return;
        once = true;
        await act();
      });
      try { return await run(); } finally { installFaultHook(undefined); }
    },
    async expire(slug) {
      const page = await engine.readPageSnapshot(slug, { sourceId: 'default' });
      await op('delete_page', { slug, expected_revision: page!.revision });
      if (managed) await settleManagedGitEffects(engine);
      await raw(() => engine.executeRaw("UPDATE pages SET deleted_at=now()-interval '73 hours' WHERE slug=$1", [slug]));
      const purge = await purgeDeletedPagesCoordinated(engine, 72);
      if (await engine.getPage(slug, { sourceId: 'default', includeDeleted: true } as never)) throw new Error(`not purged: ${JSON.stringify(purge)}`);
      if (managed) await settleManagedGitEffects(engine);
    },
    async recalled(entity = ALICE) { return ((await op('recall', { entity })).facts as Array<{ fact: string }>).map(f => f.fact).sort(); },
  };
  await save(ALICE, 'Alice.');
  await save(BOB, 'Bob.');
  return brain;
}

/** One fresh brain per call. */
export async function noteFactsBrain(shape: 'managed' | 'classic', backend: TestBackend, run: (brain: NoteFactsBrain) => Promise<void>): Promise<void> {
  const databaseUrl = backend === 'postgres' ? process.env.DATABASE_URL! : undefined;
  try {
    if (shape === 'managed') {
      await withEnv(KEYS, () => managedBrain(async ({ engine, ctx }) => run(await build(engine, true, ctx)), { databaseUrl,
        setup: ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example brain.\n'); durableGitRepo(root, ['README.md']); } }));
      return;
    }
    const home = mkdtempSync(join(tmpdir(), 'gbrain-note-facts-'));
    try {
      await withEnv({ ...KEYS, GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
        const { engine, close } = await isolatedSharedSkillsEngine(databaseUrl);
        try {
          const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: 'default', remote: false, dryRun: false,
            logger: { info() {}, warn() {}, error() {} } } as OperationContext;
          await run(await build(engine, false, ctx));
        } finally { await close(); }
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  } finally { __setChatTransportForTests(null); resetGateway(); }
}
