/**
 * "Never tell me twice", from the owner's side: he corrects gbrain once at his terminal, and later sessions show it.
 * How the commands are driven: test/helpers/owner-correction-journey.ts. Agents' proposals and shared brains: part 2.
 *
 * Serial lane: spawns child processes and PTY sessions against file-backed brains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ASK_WEEKLY, T, WEEKLY, confirmedRule, freshBrain, removeBrains, upgradedBrain, type Brain } from './helpers/owner-correction-journey.ts';
import { ptySupported } from './helpers/tty-harness.ts';

afterAll(removeBrains);

describe.skipIf(!ptySupported())('an owner corrects something once', () => {
  for (const [name, make] of [['fresh install', freshBrain], ['upgraded install', upgradedBrain]] as const) {
    describe(name, () => {
      let b: Brain;
      beforeAll(async () => { b = await make(); }, T);

      test('before it is saved, a prompt on the subject gets no correction', async () => {
        await b.session(async (s) => {
          expect(await s.prompt(ASK_WEEKLY, 'claude-code')).not.toContain('Active owner corrections');
          expect(await s.prompt(ASK_WEEKLY, 'codex')).not.toContain('Active owner corrections');
        });
        expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(0);
      }, T);

      test('saved at the terminal, it shows with its source in later sessions, in both harnesses, after a restart', async () => {
        const saved = await b.owner(['correct', '--scoped', WEEKLY, '--sends', 'draft-only']);
        expect(saved.screen).toContain('Treated as: draft only');
        expect({ code: saved.code, screen: saved.code ? saved.screen : '' }).toEqual({ code: 0, screen: '' });
        const day = new Date().toISOString().slice(0, 4);
        for (let restart = 0; restart < 2; restart++) {
          await b.session(async (s) => {
            for (const harness of ['claude-code', 'codex'] as const) {
              const shown = await s.prompt(ASK_WEEKLY, harness);
              expect(shown).toContain(`[draft_only] ${WEEKLY}`);
              expect(shown.split(`] ${WEEKLY}`)).toHaveLength(2);
              expect(shown).toMatch(new RegExp(`source: ${day}-\\d\\d-\\d\\d · your correction, saved by gbrain CLI · fact #\\d+`));
              expect(await s.prompt('What is the capital of France?', harness)).not.toContain('Active owner corrections');
            }
          });
        }
        const explain = await b.json(['correct', 'explain']);
        expect({ eligible: explain.eligible, count: explain.active_rule_count, claims: explain.active_rules.map((r: any) => r.claim) }).toEqual({ eligible: true, count: 1, claims: [WEEKLY] });
      }, T);

      test('undoing it stops it showing', async () => {
        const undo = await b.json(['rules', 'retire', (await confirmedRule(b, WEEKLY)).id]);
        expect(undo.withdrawn_fact_ids).toHaveLength(1);
        await b.session(async (s) => { expect(await s.prompt(ASK_WEEKLY, 'claude-code')).not.toContain('Active owner corrections'); });
        expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(0);
      }, T);
    });
  }
});
