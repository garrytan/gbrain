/**
 * One made-up brain on which every paid step with its own off switch has work, and one way to run each step for real:
 * the dream cycle, the backlog drain job, unattended upkeep and a System One decision for a remote caller.
 * Every step counts its model calls at the one place all provider calls pass (`observeAIInvocations`).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { runCycle, type CyclePhase } from '../../src/core/cycle.ts';
import { runUnattendedMaintenance } from '../../src/core/maintenance/run.ts';
import { makeExtractAtomsDrainHandler } from '../../src/core/minions/handlers/extract-atoms-drain.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setDecideTransportForTests, __setEmbedTransportForTests, type ChatOpts, type ChatResult } from '../../src/core/ai/gateway.ts';
import { runDecide } from '../../src/core/ai/decide/index.ts';
import { readDecideConfig } from '../../src/core/ai/decide/config.ts';
import { pinQuestion } from '../../src/core/questions/service.ts';
import { installTripwire, type Tripwire } from './ai-tripwire.ts';
import { ENTITY, QUESTION, localCtx, seedBrain, stubAnswer, stubChat, type Seeded } from './pinned-questions-fixture.ts';
import { withEnv } from './with-env.ts';

const MODEL = 'anthropic:claude-sonnet-4-6';
const EMBED = 'openai:text-embedding-3-small';
const ESSAY = 'The quarterly plan for acme-example keeps one pricing tier and moves support to a shared queue. '.repeat(20);
const KEYS = { ANTHROPIC_API_KEY: 'sk-ant-test', OPENAI_API_KEY: 'sk-test-fake', TYPESAFE_API_KEY: 'sk-test-fake' };
const DECIDE = ['provider:typesafe:jev-1.13.0', 'egress.typesafe.query:allow', 'egress.typesafe.candidates:allow'];

export const PAID_STEPS = ['grade_takes', 'calibration_profile', 'standing_questions', 'extract_atoms', 'extract_atoms drain', 'synthesize_concepts', 'dream sorting', 'dream sorting, System One', 'upkeep embedding', 'System One, remote'] as const;
export type PaidStep = (typeof PAID_STEPS)[number];

export interface PaidStepBrain {
  /** Runs one step on fresh work and returns the kinds of model calls it made. */
  run(step: PaidStep, opts?: { /** As `gbrain dream --phase <name> --once` does it. */ once?: boolean }): Promise<string[]>;
  /** The first words of the instructions of every chat call the last run made. */
  asked(): string[];
  /** The conversations of the last `dream sorting` run once more, with no new one. */
  sortAgain(): Promise<void>;
  close(): void;
}

function answer(opts: ChatOpts): ChatResult {
  const prompt = `${typeof opts.system === 'string' ? opts.system : ''}\n${opts.messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n')}`;
  const system = String(opts.system ?? '');
  const text = system.startsWith('You triage a conversation transcript') ? '{"score":0.9,"content_type":"reflection","segments":[],"entities":[],"reasons":["durable insight"]}'
    : system.startsWith('You are a knowledge-synthesis') ? JSON.stringify({ pages: [{ slug: `wiki/personal/reflections/session-${/hash suffix \(USE THIS in slugs\): ([a-z0-9-]+)/i.exec(prompt)?.[1]}`, title: 'Session', type: 'note', body: 'A durable planning habit.' }], skipped: false })
    : /atom_type/.test(prompt) ? '{"atoms":[{"title":"One pricing tier","atom_type":"insight","body":"The plan keeps one pricing tier.","source_quote":"keeps one pricing tier","lesson":"Keep one tier.","concepts":[],"virality_score":10,"emotional_register":"calm"}]}'
    : /^E\d+: /m.test(prompt) ? stubAnswer(prompt) : '{"score":0.1,"content_type":"chat","reasons":["none"],"verdict":"unresolvable","confidence":0.2,"reasoning":"no evidence"}';
  return { text, blocks: [{ type: 'text', text }], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: MODEL, providerId: 'anthropic' };
}

export async function paidStepBrain(engine: BrainEngine): Promise<PaidStepBrain> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-paid-steps-home-'));
  const brainDir = mkdtempSync(join(tmpdir(), 'gbrain-paid-steps-brain-'));
  const corpus = join(home, 'corpus');
  mkdirSync(corpus);
  const env = { GBRAIN_HOME: home, GBRAIN_SCHEMA_PACK: 'gbrain-creator', ...KEYS };
  const [col] = await engine.executeRaw<{ dims: number }>("SELECT atttypmod AS dims FROM pg_attribute WHERE attrelid='content_chunks'::regclass AND attname='embedding'");
  const dims = Number(col!.dims);
  const wire: Tripwire = installTripwire();
  const asked: string[] = [];
  let n = 0;
  let questions: Seeded | undefined;

  function provider(step: PaidStep) {
    configureGateway({ chat_model: MODEL, embedding_model: EMBED, embedding_dimensions: dims, env: step.includes('System One') ? KEYS : { ...KEYS, TYPESAFE_API_KEY: undefined } } as never);
    __setChatTransportForTests(async opts => { asked.push(String(opts.system ?? '').slice(0, 24)); return answer(opts); });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => new Array(dims).fill(0.01)), usage: { tokens: 1 } })) as never);
    __setDecideTransportForTests(async (_url, init) => new Response(JSON.stringify({ model: 'jev-1.13.0', usage: { input_tokens: 20, output_tokens: 5 },
      answers: Object.fromEntries(Object.keys(JSON.parse(init.body as string).questions).map(id => [id, { type: 'noul', noul: 0.7 }])) })));
  }
  const page = (slug: string, type: string, body: string, frontmatter: Record<string, unknown> = {}) => engine.putPage(slug, { type: type as never, title: slug, compiled_truth: body, frontmatter: { type, ...frontmatter } });
  const pageId = async (slug: string) => (await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug=$1 AND source_id='default'", [slug]))[0]!.id;
  let once = false;
  const cycle = async (...phases: CyclePhase[]) => { await runCycle(engine, { brainDir, phases, ...(once ? { onceForPhase: phases[0] } : {}) }); };

  async function sort() {
    // A second source would hold a transcript nobody stamped.
    await engine.executeRaw("DELETE FROM sources WHERE id<>'default'");
    questions = undefined;
    rmSync(corpus, { recursive: true });
    mkdirSync(corpus);
    writeFileSync(join(corpus, `2026-09-01-talk-${n}.txt`), `conversation number ${n} about the plan\n`.repeat(200));
    await engine.setConfig('dream.synthesize.enabled', 'true');
    for (const [key, value] of Object.entries({ session_corpus_dir: corpus, cooldown_hours: '0', min_chars: '100', mode: 'oneshot', link_manifest: 'false' })) await engine.setConfig(`dream.synthesize.${key}`, value);
    await engine.setConfig('models.dream.synthesize', MODEL);
    await engine.setConfig('models.dream.triage', MODEL);
    await cycle('synthesize');
  }

  const steps: Record<PaidStep, () => Promise<void>> = {
    async 'grade_takes'() {
      await page(`people/grade-example-${n}`, 'person', 'A person page.');
      await engine.addTakesBatch([{ page_id: await pageId(`people/grade-example-${n}`), row_num: 1, claim: `Widget-co ships version ${n} this year`, kind: 'bet', holder: 'self', weight: 0.7, since_date: '2023-01-01' } as never]);
      await cycle('grade_takes');
    },
    async 'calibration_profile'() {
      await page(`people/profile-example-${n}`, 'person', 'A person page.');
      const id = await pageId(`people/profile-example-${n}`);
      for (let i = 1; i <= 6; i++) await engine.executeRaw(
        `INSERT INTO takes (page_id,row_num,claim,kind,holder,weight,source,active,since_date,resolved_at,resolved_outcome,resolved_quality,resolved_by)
         VALUES ($1,$2,$3,'bet','self',0.7,'test',true,'2023-01-01',now(),true,'correct','test')`, [id, i, `Resolved call ${n}-${i}`]);
      await cycle('calibration_profile');
    },
    async 'standing_questions'() {
      if (!questions) {
        questions = await seedBrain(engine);
        await pinQuestion(localCtx(engine, questions.sourceId), { question: QUESTION, scope: { entity: ENTITY } }, { chat: stubChat().fn });
      }
      await engine.executeRaw("UPDATE facts SET fact=$2 WHERE id=$1", [questions.factId, `Acme example has ${40 + n} employees`]);
      await engine.executeRaw("UPDATE pinned_questions SET last_attempt_at=now()-interval '10 days' WHERE source_id=$1", [questions.sourceId]);
      await cycle('standing_questions');
    },
    async 'extract_atoms'() {
      await page(`writings/essay-example-${n}`, 'writing', `${ESSAY} Number ${n}.`);
      await cycle('extract_atoms');
    },
    async 'extract_atoms drain'() {
      await page(`writings/drain-example-${n}`, 'writing', `${ESSAY} Number ${n}.`);
      await makeExtractAtomsDrainHandler(engine)({ id: n, data: { sourceId: 'default', window: 20, repoPath: brainDir }, signal: new AbortController().signal } as never);
    },
    async 'synthesize_concepts'() {
      for (let i = 0; i < 5; i++) await page(`atoms/topic-${n}-${i}`, 'atom', `A synthetic insight ${i} about topic ${n}.`, { concepts: [`concepts/topic-${n}`] });
      await cycle('synthesize_concepts');
    },
    'dream sorting': sort,
    'dream sorting, System One': sort,
    async 'upkeep embedding'() {
      await page(`notes/embed-example-${n}`, 'note', 'A note.');
      await engine.upsertChunks(`notes/embed-example-${n}`, [{ chunk_index: 0, chunk_text: `Note ${n} about the plan.`, chunk_source: 'compiled_truth' }]);
      await engine.executeRaw("DELETE FROM config WHERE key='autopilot.last_global_at' OR key LIKE 'maintenance.last%'");
      await engine.setConfig('transcripts.archive.enabled', 'false');
      await engine.setConfig('embedding_model', EMBED);
      await engine.setConfig('embedding_dimensions', String(dims));
      await runUnattendedMaintenance(engine, { providers: { embedding: true, chat: false, decideConflict: false } } as never);
    },
    async 'System One, remote'() {
      const rows = await engine.executeRaw<{ key: string; value: string }>("SELECT key,value FROM config WHERE key LIKE 'decide.%'");
      const consent = Object.fromEntries(DECIDE.map(line => { const at = line.indexOf(':'); return [`decide.${line.slice(0, at)}`, line.slice(at + 1)]; }));
      await page(`notes/candidate-${n}`, 'note', 'A candidate.');
      const text = (body: string, cls: string, slug?: string) => ({ text: body, class: cls, ...(slug ? { slug, source_id: 'default' } : {}) }) as never;
      await runDecide({ slot: 'evidence', callSite: 'search', state: { query: text('q', 'query') }, remote: true,
        questions: [{ id: 'a', kind: 'noul', instructions: 'Is `c` evidence?', inputs: { c: text('A candidate.', 'candidates', `notes/candidate-${n}`) } }] } as never,
        { engine, config: readDecideConfig({ ...consent, ...Object.fromEntries(rows.map(r => [r.key, r.value])) }) }).catch((e: { reason?: string }) => { if (e.reason !== 'remote_off' && e.reason !== 'budget_exhausted') throw e; });
    },
  };

  const observed = (step: PaidStep, body: () => Promise<void>) => withEnv({ ...env, ...(step.includes('System One') ? {} : { TYPESAFE_API_KEY: undefined }) }, async () => {
    provider(step);
    wire.reset();
    asked.length = 0;
    await body();
    return wire.events.map(e => e.call.kind);
  });

  return {
    run(step, opts = {}) { n++; once = opts.once === true; return observed(step, steps[step]); },
    async sortAgain() { await observed('dream sorting', () => cycle('synthesize')); },
    asked: () => [...asked],
    close() {
      wire.dispose();
      __setChatTransportForTests(null); __setEmbedTransportForTests(null); __setDecideTransportForTests(null);
      resetGateway();
      rmSync(home, { recursive: true, force: true });
      rmSync(brainDir, { recursive: true, force: true });
    },
  };
}
