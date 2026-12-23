/**
 * A saved send rule that names no recipient or topic applies to every send, whatever ordinary words it uses; one that
 * names a recipient or topic applies to that alone (src/core/policy/draft-only-narrow.ts isBlanketSendRule).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { ActiveScopedRuleItem } from '../../src/core/facts/scoped-correction-capture.ts';
import { captureScopedCorrection } from '../../src/core/facts/scoped-correction-capture.ts';
import type { TerminalProbe } from '../../src/core/policy/authority.ts';
import { EXPLICIT_SEND_SIGNAL_TERMS, extractSalientStems, SHADOW_STOPWORDS } from '../../src/core/memory-moment/shadow-observer.ts';
import { GENERIC_SEND_TERMS, isBlanketSendRule, matchesSingleTargetSendRule } from '../../src/core/policy/draft-only-narrow.ts';
import { setEnforcement } from '../../src/core/policy/enforcement.ts';
import { previewPreTool } from '../../src/core/policy/hook-serve.ts';
import { applyPolicyChange } from '../../src/core/policy/store.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';

const OWNER: TerminalProbe = { env: {}, stdinIsTTY: true, stderrIsTTY: true, readAnswer: async p => /Type ([0-9a-f]{8})/.exec(p)?.[1] ?? null };
const GENERAL = [
  'Always save a draft first before sending',
  'Always show me a draft before sending directly without explicit approval',
  'Let me see every message before you send it',
  'Never send anything unless Alice approves',
  'Without my approval, never send emails',
  'Do not send emails until I have read them',
];
const NAMED = [
  'Never send to Kelly',
  'Never send Acme emails without approval',
  'Without my approval, never email Acme',
  'Always draft investor updates before sending',
  'Save the Acme draft before sending',
  'Draft emails to the board first; never send without approval',
  'Never send without approval when discussing Acme',
  'Without approval for Acme, never send emails',
  'Never send without approval to Kelly',
  'Never send without sign-off if it is about the merger',
];

test('a rule is general only when it names no recipient or topic', () => {
  const general = (claim: string) => isBlanketSendRule({ claim, action_class: 'send' } as ActiveScopedRuleItem);
  expect(GENERAL.filter(c => !general(c))).toEqual([]);
  expect(NAMED.filter(general)).toEqual([]);
});

/** The matching as it was before the word list grew, kept here so the comparison below stays fixed. */
const EARLIER_TERMS = new Set((
  'always never only draft drafts send sending sent auto autosend automatically approve approval approved confirm confirmation review before ' +
  'without hold off ask asking check checking wait outbound external externally message messages email emails post posts reply replies ' +
  'rule policy require required permission deny block prepare owner first anything anyone someone dont please make sure out'
).split(' '));
function earlierMatch(text: string, item: ActiveScopedRuleItem): boolean {
  const stem = (t: string) =>
    t.length > 5 && t.endsWith('ing') ? t.slice(0, -3)
    : t.length > 4 && t.endsWith('ed') ? t.slice(0, -2)
    : t.length > 3 && t.endsWith('s') && !t.endsWith('ss') ? t.slice(0, -1)
    : t;
  const forms = (t: string) => [t, stem(t), `${stem(t)}e`];
  const words = item.claim.toLowerCase().replace(/['\u2019]/g, '').split(/[^a-z0-9]+/).filter(t => t.length >= 3);
  if (item.action_class === '*' && !words.some(t => forms(t).some(f => EXPLICIT_SEND_SIGNAL_TERMS.has(f)))) return false;
  if (words.length > 0 && words.every(t => forms(t).some(f => EARLIER_TERMS.has(f)) || SHADOW_STOPWORDS.has(t) || SHADOW_STOPWORDS.has(stem(t)))) return true;
  const specific = [...extractSalientStems(item.claim)].filter(t => !EARLIER_TERMS.has(t));
  return specific.length === 1 && extractSalientStems(text).has(specific[0]!);
}

test('every send the earlier matching held is still held', () => {
  const examples = ['scoped-corrections-v2', 'scoped-corrections-draft-only', 'scoped-corrections-shadow'].flatMap(name =>
    [...readFileSync(new URL(`./${name}.test.ts`, import.meta.url), 'utf8').matchAll(/claim: (['`])(.+?)\1,/g)].map(m => m[2]!));
  expect(examples.length).toBeGreaterThan(80);
  const added = [...GENERIC_SEND_TERMS].filter(w => !EARLIER_TERMS.has(w));
  expect(added.length).toBeGreaterThan(50);
  const inflected = added.flatMap(w => [w, `${w}s`, `${w}ed`, `${w}ing`, w.replace(/y$/, 'ies'), w.replace(/e$/, 'ing')]);
  const words = [...new Set([...inflected, 'acme', 'kelly', 'investor', 'updates'])];
  const claims = [
    ...GENERAL, ...NAMED, ...examples,
    ...words.flatMap(w => [`Never send ${w}`, `Without ${w}, never send emails`, `Never send unless ${w}`, `Draft first; ${w} before sending`]),
    ...words.flatMap(a => words.map(b => `Never send ${a} ${b}`)),
  ];
  const lost: string[] = [];
  let held = 0;
  for (const claim of claims) {
    const texts = ['Checking in with Carol', claim, ...claim.split(/[^A-Za-z0-9]+/).filter(w => w.length >= 3)];
    for (const action_class of ['send', '*'] as const) {
      const item = { claim, action_class } as ActiveScopedRuleItem;
      const general = isBlanketSendRule(item);
      for (const text of texts) {
        if (!earlierMatch(text, item)) continue;
        held++;
        if (!general && !matchesSingleTargetSendRule(text, item)) lost.push(`${action_class}: ${claim} | ${text}`);
      }
    }
  }
  expect(held).toBeGreaterThan(1000);
  expect(lost).toEqual([]);
}, 60_000);

for (const backend of testBackends()) {
  describe(`a saved send rule in ordinary words (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    beforeAll(async () => {
      if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.setConfig('brain.audience', 'personal');
      await engine.setConfig('access.serves', 'one');
      await applyPolicyChange(engine, { scope: 'owner', change: 'allow send', probe: OWNER, rules: [{ id: 'allow-send', verb: 'send', decision: 'allow' }] });
      await setEnforcement(engine, 'enforced', { probe: OWNER });
    }, 120_000);
    afterAll(() => close(), 60_000);

    test('it applies to an unrelated send, and a rule that names someone does not', async () => {
      for (const [i, claim] of [...GENERAL, ...NAMED].entries()) {
        const source = `wording-${i}`;
        await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [source]);
        const saved = await captureScopedCorrection(engine, { source_id: source, claim, disposition: 'draft_only', action_class: 'send', provenance: 'owner', owner_confirmed: true, remote: false });
        expect(saved.status).toBe('created');
        const { answer } = await previewPreTool(engine, { harness: 'claude-code', tool: 'mcp__gmail__send_email', input: { to: 'carol@example.com', subject: 'Hi', body: 'Checking in' } }, new Date(), source);
        expect([claim, answer.decision]).toEqual([claim, GENERAL.includes(claim) ? 'ask' : 'none']);
      }
    }, 60_000);
  });
}
