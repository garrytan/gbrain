import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import type { BrainEngine } from '../src/core/engine.ts';
import { AT_RISK_CANDIDATES_KEY } from '../src/core/household/at-risk.ts';
import { noticeMutePath } from '../src/core/notice-ledger.ts';
import { FIRST_SESSION_KEY } from '../src/core/onboard/first-session.ts';
import { operationsByName } from '../src/core/operations.ts';
import { questionSlug } from '../src/core/questions/identity.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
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

      test('remote household, questions, sources, onboarding, and propose previews', async () => {
        if (!dry_run) return;
        const refusal = { code: 'invalid_params', message: expect.stringContaining('dry_run') };

        const hBefore = await Promise.all([page('household/money/bill/remote-garden'), candidates()]);
        const hAdd = await dispatchToolCall(engine, 'household_add', { ...bill, title: 'Remote Garden', dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
        expect(hAdd.isError).toBe(true);
        expect(JSON.parse(hAdd.content[0]!.text)).toMatchObject(refusal);
        expect(await Promise.all([page('household/money/bill/remote-garden'), candidates()])).toEqual(hBefore);

        const { slug: markSlug } = await handleToolCall(engine, 'household_add', { ...bill, title: 'Remote Heating' }) as { slug: string };
        const mBefore = await Promise.all([page(markSlug), candidates()]);
        const hMark = await dispatchToolCall(engine, 'household_mark', { slug: markSlug, event: 'paid', on: '2028-04-09', dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
        expect(hMark.isError).toBe(true);
        expect(JSON.parse(hMark.content[0]!.text)).toMatchObject(refusal);
        expect(await Promise.all([page(markSlug), candidates()])).toEqual(mBefore);

        const sourcesAuth = { token: '', clientId: 'test-sources', scopes: ['sources_admin'], sourceId: 'default' };
        const srcUrl = await dispatchToolCall(engine, 'sources_add', { id: 'remote-seedlings', url: 'https://github.com/example/repo.git', dry_run: true }, {
          sourceId: 'default', transport: 'http', remote: true, auth: sourcesAuth,
        });
        expect(srcUrl.isError).toBe(true);
        expect(JSON.parse(srcUrl.content[0]!.text)).toMatchObject(refusal);
        expect(await engine.getSource('remote-seedlings')).toBeNull();

        const srcPath = await dispatchToolCall(engine, 'sources_add', { id: 'remote-path', path: '/tmp/not-allowed', dry_run: true }, {
          sourceId: 'default', transport: 'http', remote: true, auth: sourcesAuth,
        });
        expect(srcPath.isError).toBe(true);
        expect(JSON.parse(srcPath.content[0]!.text)).toMatchObject({ code: 'invalid_params', message: expect.stringContaining('path is not honored over MCP') });

        const nonOwnerAuth = { token: '', clientId: 'member-client', scopes: ['write'], sourceId: 'default', member: { id: 'non-owner-example', groups: [] } };
        const nonOwnerOnb = await dispatchToolCall(engine, 'onboarding_off', { dry_run: true }, { sourceId: 'default', transport: 'http', remote: true, auth: nonOwnerAuth });
        expect(nonOwnerOnb.isError).toBe(true);
        expect(JSON.parse(nonOwnerOnb.content[0]!.text)).toMatchObject({ code: 'onboarding_owner_only' });

        const nonOwnerProp = await dispatchToolCall(engine, 'propose_decide', { signal: 'waiting_on_you', decision: 'declined', dry_run: true }, { sourceId: 'default', transport: 'http', remote: true, auth: nonOwnerAuth });
        expect(nonOwnerProp.isError).toBe(true);
        expect(JSON.parse(nonOwnerProp.content[0]!.text)).toMatchObject({ code: 'propose_owner_only' });

        const fsBefore = await engine.getConfig(FIRST_SESSION_KEY);
        const stdioOnb = await dispatchToolCall(engine, 'onboarding_off', { dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
        expect(stdioOnb.isError).toBe(true);
        expect(JSON.parse(stdioOnb.content[0]!.text)).toMatchObject(refusal);
        const stdioProp = await dispatchToolCall(engine, 'propose_decide', { signal: 'waiting_on_you', decision: 'declined', dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
        expect(stdioProp.isError).toBe(true);
        expect(JSON.parse(stdioProp.content[0]!.text)).toMatchObject(refusal);
        expect(await engine.getConfig(FIRST_SESSION_KEY)).toEqual(fsBefore);

        const restrictedPin = await dispatchToolCall(engine, 'questions_pin', { question: 'Remote restricted question?', defer: true, dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
        expect(restrictedPin.isError).toBe(true);
        expect(JSON.parse(restrictedPin.content[0]!.text)).toMatchObject({ code: 'question_owner_only' });

        const prevVis = await engine.getConfig('search.remote_private_pages');
        await engine.setConfig('search.remote_private_pages', 'visible');
        __resetPrivateVisibilityCacheForTests();
        try {
          const qText = 'Remote visible question?';
          const qSlug = questionSlug(qText, { source: 'default' });
          const qPin = await dispatchToolCall(engine, 'questions_pin', { question: qText, defer: true, dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
          expect(qPin.isError).toBe(true);
          expect(JSON.parse(qPin.content[0]!.text)).toMatchObject(refusal);
          expect(await getPin(engine, 'default', qSlug)).toBeNull();
          expect(await page(qSlug)).toBeNull();

          const unpinQ = 'Remote unpin question?';
          const unpinSlug = questionSlug(unpinQ, { source: 'default' });
          await handleToolCall(engine, 'questions_pin', { question: unpinQ, defer: true });
          const uBefore = await Promise.all([getPin(engine, 'default', unpinSlug), page(unpinSlug)]);
          const qUnpin = await dispatchToolCall(engine, 'questions_unpin', { id: `default:${unpinSlug}`, dry_run: true }, { sourceId: 'default', transport: 'stdio', remote: true });
          expect(qUnpin.isError).toBe(true);
          expect(JSON.parse(qUnpin.content[0]!.text)).toMatchObject(refusal);
          expect(await Promise.all([getPin(engine, 'default', unpinSlug), page(unpinSlug)])).toEqual(uBefore);
        } finally {
          if (prevVis === null) await engine.executeRaw("DELETE FROM config WHERE key = 'search.remote_private_pages'", []);
          else await engine.setConfig('search.remote_private_pages', prevVis);
          __resetPrivateVisibilityCacheForTests();
        }
      });
    });
  }
}
