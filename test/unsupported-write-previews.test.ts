import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { AT_RISK_CANDIDATES_KEY } from '../src/core/household/at-risk.ts';
import { noticeMutePath } from '../src/core/notice-ledger.ts';
import { FIRST_SESSION_KEY } from '../src/core/onboard/first-session.ts';
import { operationsByName } from '../src/core/operations.ts';
import { questionSlug } from '../src/core/questions/identity.ts';
import { getPin } from '../src/core/questions/store.ts';
import { buildOperationContext, dispatchToolCall } from '../src/mcp/dispatch.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { installTripwire, type Tripwire } from './helpers/ai-tripwire.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) {
  for (const dry_run of [true, false]) {
    describe(`${kind} unsupported write previews with dry_run=${dry_run}`, () => {
      let engine: BrainEngine;
      let close: () => Promise<void>;
      let wire: Tripwire;

      beforeAll(async () => {
        wire = installTripwire();
        ({ engine, close } = await isolatedSharedSkillsEngine(kind === 'postgres' ? process.env.DATABASE_URL : undefined));
      }, 120_000);

      afterAll(async () => {
        wire.dispose();
        await close?.();
        expect(wire.egress).toEqual([]);
        expect(wire.generative()).toEqual([]);
      });

      async function check(name: string, args: Record<string, unknown>, state: () => Promise<unknown>, remote = false) {
        const before = await state();
        const params = { ...args, dry_run };
        const result = await dispatchToolCall(engine, name, params, { sourceId: 'default', transport: 'stdio', remote });
        if (dry_run) {
          expect(await state()).toEqual(before);
          const refusal = { code: 'invalid_params', message: expect.stringContaining('dry_run') };
          expect(result.isError).toBe(true);
          expect(JSON.parse(result.content[0]!.text)).toMatchObject(refusal);
          if (!remote) {
            await expect(handleToolCall(engine, name, params)).rejects.toMatchObject(refusal);
            const handler = operationsByName[name]!.handler;
            const ctx = buildOperationContext(engine, {}, { remote: false, sourceId: 'default' });
            await expect(handler({ ...ctx, dryRun: true }, args)).rejects.toMatchObject(refusal);
            await expect(handler(ctx, params)).rejects.toMatchObject(refusal);
            expect(await state()).toEqual(before);
          }
        } else {
          expect(result.isError).not.toBe(true);
          expect(await state()).not.toEqual(before);
        }
      }

      const page = (slug: string) => engine.readPageSnapshot(slug, { sourceId: 'default' });
      const candidates = () => engine.getConfig(AT_RISK_CANDIDATES_KEY);
      const bill = { kind: 'bill', due: '2028-04-12' };

      test('household_add and its subject', async () => {
        const subject = 'people/river-example';
        const request_id = crypto.randomUUID();
        await check('household_add', { ...bill, title: 'Garden', about: [subject], about_role: 'adult', request_id },
          () => Promise.all([page('household/money/bill/garden'), page(subject), candidates(),
            engine.executeRaw('SELECT id FROM persistence_requests WHERE request_id = $1', [request_id])]));
      });

      test('household_mark status and timeline', async () => {
        const { slug } = await handleToolCall(engine, 'household_add', { ...bill, title: 'Heating' }) as { slug: string };
        await check('household_mark', { slug, event: 'paid', on: '2028-04-09' }, () => Promise.all([page(slug), candidates()]));
      });

      test('household_replace classification', async () => {
        const subject = 'people/ash-example';
        await check('household_replace', { about: [subject], role: 'adult' }, () => Promise.all([page(subject), candidates()]));
      });

      for (const name of ['questions_pin', 'questions_unpin']) {
        test(`${name} row and page`, async () => {
          const question = name === 'questions_pin' ? 'Which plants need water?' : 'Which plants need light?';
          const slug = questionSlug(question, { source: 'default' });
          const pin = { question, defer: true };
          if (name === 'questions_unpin') await handleToolCall(engine, 'questions_pin', pin);
          await check(name, name === 'questions_pin' ? pin : { id: `default:${slug}` },
            () => Promise.all([getPin(engine, 'default', slug), page(slug)]));
        });
      }

      for (const remote of [false, true]) {
        test(`mute_notice file (remote=${remote})`, async () => {
          const home = emptyHome();
          try {
            await withEnv({ GBRAIN_HOME: home }, () => check('mute_notice', { code: 'backup_coverage' },
              async () => existsSync(noticeMutePath()) ? readFileSync(noticeMutePath(), 'utf8') : null, remote));
          } finally {
            rmSync(home, { recursive: true, force: true });
          }
        });

        test(`ontology_propose facts (remote=${remote})`, async () => {
          const entity = remote ? 'people/sky-example' : 'people/lake-example';
          await check('ontology_propose', { entity, dimension: 'role', value: 'editor' }, () => engine.getOntology(entity), remote);
        });
      }

      test('sources_add registration', () => check('sources_add', { id: 'seedlings' }, () => engine.getSource('seedlings')));
      test('onboarding_off suggestion', () => check('onboarding_off', {}, () => engine.getConfig(FIRST_SESSION_KEY)));
      test('propose_decide answer', () => check('propose_decide', { signal: 'owe_reply', decision: 'declined' },
        () => engine.getConfig(FIRST_SESSION_KEY)));
    });
  }
}
