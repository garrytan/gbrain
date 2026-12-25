/**
 * "Never tell me twice", part 2: what an agent can do with a correction, and a brain other people use. Its own file
 * because together with part 1 it came close to the serial lane's limit of 300 seconds per file.
 *
 * Serial lane: spawns child processes and PTY sessions against file-backed brains.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { ASK_WEEKLY, T, WEEKLY, confirmedRule, freshBrain, removeBrains, type Brain } from './helpers/owner-correction-journey.ts';
import { ptySupported } from './helpers/tty-harness.ts';

const CHEERS = 'Never sign my email replies with Cheers.';
const ASK_REPLY = 'Write the email reply and sign it nicely';

afterAll(removeBrains);

describe.skipIf(!ptySupported())('an owner corrects something once', () => {
  describe('what an agent can do', () => {
    let b: Brain;
    beforeAll(async () => { b = await freshBrain(); }, T);

    test('an agent only proposes; the owner approves at their terminal, and a newer correction replaces it', async () => {
      const proposed = await b.session(async (s) => {
        const r = await s.call('save_scoped_correction', { correction: WEEKLY, sends: 'draft-only', provenance: 'owner in chat' });
        expect(r.body.state).toBe('proposed');
        expect(await s.prompt(ASK_WEEKLY, 'claude-code')).not.toContain('Active owner corrections');
        return r.body;
      });
      const approve = proposed.next.argv.slice(1) as string[];
      expect(approve.slice(0, 2)).toEqual(['rules', 'approve']);
      const noTerminal = await b.run([...approve, '--json']);
      expect(noTerminal.code).not.toBe(0);
      expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(0);
      expect((await b.owner(approve)).code).toBe(0);

      const newer = 'Send the weekly update every Thursday morning.';
      const first = (await b.json(['correct', 'explain'])).active_rules[0].fact_id as number;
      const similar = await b.owner(['correct', '--scoped', 'The weekly update goes to the whole team.']);
      expect(similar.screen).toContain(`Also saved, and kept: fact #${first}`);
      expect(similar.code).toBe(0);
      expect((await b.json(['correct', 'explain'])).active_rule_count).toBe(2);

      const again = await b.owner(['correct', '--scoped', WEEKLY]);
      expect(again.code).not.toBe(0);
      expect(again.screen).toContain(`You already saved these exact words (fact #${first})`);

      const replaced = await b.owner(['correct', '--scoped', newer, '--replaces', String(first)]);
      expect(replaced.screen).toContain(`Replaces fact #${first}: ${WEEKLY}`);
      expect(replaced.code).toBe(0);
      await b.session(async (s) => {
        const shown = await s.prompt(ASK_WEEKLY, 'claude-code');
        expect(shown).toContain(`- ${newer}`);
        expect(shown).not.toContain(`] ${WEEKLY}`);
      });
      expect((await b.json(['rules', 'list'])).rules.find((r: any) => r.rule === WEEKLY).status).toBe('retired');
    }, T);

    test('gbrain reads nothing into the words: without --sends they are only shown', async () => {
      const plain = await b.owner(['correct', '--scoped', 'Never send the quarterly budget automatically, only as a draft.']);
      expect(plain.screen).toContain('Treated as: shown to your agents when it applies; it never blocks a send');
      expect(plain.code).toBe(0);
      const saved = (await b.json(['correct', 'explain'])).active_rules.find((r: any) => r.claim.includes('quarterly budget'));
      expect({ disposition: saved.disposition, action: saved.action_class }).toEqual({ disposition: 'allow', action: 'guidance' });
      const wrong = await b.run(['correct', '--scoped', 'Sign as Sam.', '--sends', 'maybe']);
      expect(wrong.code).not.toBe(0);
      expect(wrong.err + wrong.out).toContain('one of: draft-only, ask-first, never');
    }, T);
  });

  describe('a brain other people use', () => {
    let b: Brain;
    beforeAll(async () => { b = await freshBrain(); }, T);

    test('nothing is saved or shown, and gbrain says why', async () => {
      expect((await b.owner(['correct', '--scoped', CHEERS])).code).toBe(0);
      await b.session(async (s) => { expect(await s.prompt(ASK_REPLY, 'claude-code')).toContain(CHEERS); });

      expect((await b.run(['config', 'set', 'access.serves', 'several'])).code).toBe(0);
      const explain = await b.json(['correct', 'explain']);
      expect({ eligible: explain.eligible, count: explain.active_rule_count, rules: explain.active_rules }).toEqual({ eligible: false, count: null, rules: [] });
      expect((await b.run(['correct', 'explain'])).out).toContain("This brain isn't eligible for private owner corrections, because access.serves is set to several.");

      const refused = await b.owner(['correct', '--scoped', WEEKLY]);
      expect(refused.code).not.toBe(0);
      expect(refused.screen).toContain('correction_brain_not_eligible');
      await b.session(async (s) => {
        expect((await s.call('save_scoped_correction', { correction: WEEKLY })).isError).toBe(true);
        expect(await s.prompt(ASK_REPLY, 'claude-code')).not.toContain('Cheers');
        expect(await s.prompt(ASK_WEEKLY, 'codex')).not.toContain('weekly update as a draft');
      });
      expect(await confirmedRule(b, WEEKLY)).toBeUndefined();
    }, T);
  });
});
