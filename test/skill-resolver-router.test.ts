/**
 * The model picker (src/core/skills/resolver/router.ts) inside a turn.
 *
 * 1. Protects: the picker runs only when the caller passes router and
 *    skills.resolver.router is on; its picks fill the block (match_strength
 *    picked) under the session rules; its "no skill" empties the block; every
 *    failure falls back to the word matcher with a stable code; the spend
 *    ledger charges before the call and refuses past the daily cap; the
 *    prompt carries picker.json's descriptions and never a project skill's.
 * 2. Fails when: a library caller without router can start a call, a
 *    fallback changes the word matcher's answer, or the cap stops holding.
 * 3. Scratch GBRAIN_HOME with no brain and no database; the chat call is the
 *    gateway's test transport, so nothing leaves the machine.
 */
import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __setPickerTransportForTests, PickerHttpError, type PickerRequest } from '@gskills/core/testing';
import { CJK_SLUG_CHARS } from '../src/core/cjk.ts';
const CJK_RE = new RegExp(`[${CJK_SLUG_CHARS}]`, 'g');
const estimateTokens = (s: string) => { if (!s) return 0; const cjk = s.match(CJK_RE)?.length ?? 0; return cjk + Math.ceil((s.length - cjk) / 4); };
import { buildSkillIndex, resolveSkills } from '../src/core/skills/resolver/index.ts';
import { parsePickerReply, PICKER_DESCRIPTION_CHARS, PICKER_FULL_CATALOG_MAX, PICKER_MAX_OUTPUT_TOKENS, PICKER_PICKS, PICKER_PROMPT_VERSION, PICKER_REASONING_OUTPUT_TOKENS, PICKER_SHORTLIST, pickerPrompt, readRouterSpend, routerTimeoutMs } from '../src/core/skills/resolver/router.ts';
import { catalogFile } from '../src/core/skills/resolver/paths.ts';
import { routerSettings } from '../src/core/skills/resolver/config.ts';
import { canonicalLookup } from '../src/core/model-pricing.ts';

const scratch: string[] = [];
const tmp = (p = 'skrouter-') => { const d = mkdtempSync(join(tmpdir(), p)); scratch.push(d); return d; };
afterEach(() => { __setPickerTransportForTests(null); });
afterAll(() => { for (const d of scratch) rmSync(d, { recursive: true, force: true }); });

const LONG = 'Write weekly status reports for a team from the open tasks, the merged work and the meeting notes of the week, '.repeat(4) + 'TAILMARKER';
const SKILLS = [
  { id: 'gbrain:briefing', name: 'briefing', description: 'Prepare a daily briefing from calendar meetings and open notes' },
  { id: 'gbrain:reports', name: 'reports', description: LONG },
  { id: 'gbrain:people', name: 'people', description: 'Look up what the brain knows about a person' },
];

async function home(router: Record<string, unknown> | null): Promise<string> {
  const h = tmp();
  const f = join(tmp('skrouter-src-'), 'catalog.json');
  writeFileSync(f, JSON.stringify(SKILLS));
  await buildSkillIndex({ catalog: 'c', fromJson: f }, { home: h });
  if (router) writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: router } }));
  return h;
}

const calls: PickerRequest[] = [];
function reply(text: string, delayMs = 0) {
  calls.length = 0;
  __setPickerTransportForTests(async (req) => {
    calls.push(req);
    if (delayMs) await new Promise((r, j) => { const t = setTimeout(r, delayMs); req.signal.addEventListener('abort', () => { clearTimeout(t); j(new Error('aborted')); }); });
    return { text, refused: false, usage: { input: 3000, cacheRead: 0, cacheWrite: 0, output: 20 } };
  });
}
const turn = (h: string, message: string, extra: Record<string, unknown> = {}, router = true) => resolveSkills({ message, harness: 'claude-code', ...extra }, { home: h, catalogs: ['c'], router });
const strip = (o: object) => JSON.stringify({ ...o, meta: undefined, router: undefined });

describe('parsePickerReply', () => {
  test('a plugin id named without its namespace maps to the one id it can mean', () => {
    const known = new Set(['acme:notes', 'acme:review', 'other:review', 'plain']);
    expect(parsePickerReply('{"needed": true, "skills": ["notes", "review", "plain"]}', known)).toEqual({ needed: true, ids: ['acme:notes', 'plain'] });
    expect(parsePickerReply('{"needed": true, "skills": ["review"]}', known)).toEqual({ code: 'no_known_ids' });
  });
  const known = new Set(['a', 'b', 'c', 'd']);
  test('keeps known ids in order, at most three, once each', () => {
    expect(parsePickerReply('noise {"needed": true, "skills": ["b", "x", "b", "a", "c", "d"]} tail', known)).toEqual({ needed: true, ids: ['b', 'a', 'c'] });
  });
  test('needed false is an answer with no ids', () => {
    expect(parsePickerReply('{"needed": false, "skills": ["a"]}', known)).toEqual({ needed: false, ids: [] });
  });
  test('only unknown ids, or a reply that is not the JSON asked for, is a fallback', () => {
    expect(parsePickerReply('{"needed": true, "skills": ["zz"]}', known)).toEqual({ code: 'no_known_ids' });
    expect(parsePickerReply('I think a', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('{"needed": "yes", "skills": []}', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('   \n  ', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('<html>502 Bad Gateway</html>', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('{"needed": false, "skills": [', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('{"foo": "bar"}', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('["a"]', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('{"skills": ["a"]}', known)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('Error: [] failed', known)).toEqual({ code: 'parse_failed' });
  });

  test('explicit empty and none abstentions, fenced JSON, and trailing prose with braces parse cleanly', () => {
    expect(parsePickerReply('{"needed": false, "skills": []}', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('{"needed": false}', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('{"needed": false, "skills": null}', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('{"skills": []}', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('[]', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('```json\n{"needed": false, "skills": []}\n```', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('```\n[]\n```', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('{"needed": false, "skills": []}\nNo skill needed for "{casual chat}".', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('{"needed": true, "skills": ["a"]}\nPicked because {exact workflow}.', known)).toEqual({ needed: true, ids: ['a'] });
    expect(parsePickerReply('For "{hi}": {"needed": false, "skills": []}', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('[] — casual banter, no skill applies.', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('none', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('None.', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('no skill', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('No skills needed.', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('Example: {"needed": false, "skills": []} -> Answer: {"needed": true, "skills": ["a"]}', known)).toEqual({ needed: true, ids: ['a'] });
    expect(parsePickerReply('Example:\n```json\n{"needed": false, "skills": []}\n```\nAnswer: {"needed": true, "skills": ["a"]}', known)).toEqual({ needed: true, ids: ['a'] });
    expect(parsePickerReply('Draft: {"needed": true, "skills": ["a"]}\n```json\n{"needed": false, "skills": []}\n```', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('Draft:\n```json\n{"needed": true, "skills": ["a"]}\n```\nFinal: []', known)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('Draft:\n```json\n{"needed": true, "skills": ["a"]}\n```\nNote {unmatched\nFinal: {"needed": false, "skills": []}', known)).toEqual({ needed: false, ids: [] });
  });

  test('clean conversational abstentions without JSON or known skill ids parse as abstain while unsafe replies stay parse_failed', () => {
    const realistic = new Set(['acme:notes', 'calendar-sync', 'email-triage']);
    expect(parsePickerReply('No skill is needed for this message.', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('No skills are needed — just a quick greeting.', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('None of the skills apply to this message.', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('None of the listed skills are needed here.', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('No relevant skills apply here!', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('```\nNo skill needed.\n```', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('```json\n[].\n```', realistic)).toEqual({ needed: false, ids: [] });
    expect(parsePickerReply('{"needed": false, "skills": []}.', realistic)).toEqual({ needed: false, ids: [] });
    // Safety: mentioning a known skill id or bare name, containing '{' or '[', non-abstention text, or rambling prose stays parse_failed.
    expect(parsePickerReply('No skill needed, maybe calendar-sync?', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('None of the skills except acme:notes apply.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('None of the skills except notes apply.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skill needed {"needed": true, "skills": [', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skill needed: ["calendar-sync"]', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('None of the above are true about Lisbon.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No, I cannot help with that.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skill ' + 'explanation '.repeat(30), realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('```\nNo skill needed.\n```\nActually, use calendar-sync.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('```text\n[]\n```\nWait, {"needed": true, "skills": ["calendar-sync"', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('```\n[]\n```\nWait, {"needed": true, "skills": ["calendar-sync"', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('```\nNo skill needed.\n```\nActually try something else.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('```\nNo skill needed.\n```\nMore text\n```\nDone\n```', realistic)).toEqual({ code: 'parse_failed' });
    // Slash and non-ASCII skill IDs in JSON catalogs must still be caught by mentionsKnownSkill, and hedged prose must fall back.
    const slashIds = new Set(['ops/calendar', 'café/résumé']);
    expect(parsePickerReply('No skills except ops/calendar apply.', slashIds)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skill needed: ops/calendar.', slashIds)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skills needed for café/résumé.', slashIds)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skills are required; run /calendar-sync.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('No skill is strictly needed, but the assistant could prep for the meeting.', realistic)).toEqual({ code: 'parse_failed' });
    expect(parsePickerReply('None of the skills fit exactly; maybe the calendar one.', realistic)).toEqual({ code: 'parse_failed' });
  });
});

describe('the picker prompt version', () => {
  test('pickerPrompt v3 leads with positive routing and drops default-deny over-abstention phrases', () => {
    expect(PICKER_PROMPT_VERSION).toBe(3);
    const p = pickerPrompt([{ id: 'acme:people', description: 'Look up a person' }]);
    expect(p).toContain('"needed": true');
    expect(p).not.toContain('Set "needed": false and "skills": [] unless');
    expect(p).not.toContain('group-chat chatter');
    expect(p).not.toContain('stray keyword');
    expect(p.indexOf('"needed": true')).toBeLessThan(p.indexOf('Abstain'));
  });
  test('the request shape a model can be trained on is pinned to PICKER_PROMPT_VERSION', () => {
    const shape = JSON.stringify({ prompt: pickerPrompt([{ id: 'gbrain:people', description: 'Look up a person' }, { id: 'gbrain:bare', description: '' }]), PICKER_DESCRIPTION_CHARS, PICKER_MAX_OUTPUT_TOKENS, PICKER_REASONING_OUTPUT_TOKENS, PICKER_PICKS });
    const pinned: Record<number, string> = {
      1: '8e10264d1ba3604ae0e96028efba13474c9350982bd7b35d22ce16ac23ae9f11',
      2: 'c63e7063353c47dca069c097cf0ddcc9bb68f0787e710aa28e61eaf971741034',
      3: 'a0ee50837837f0c0b58c4a4146d0eac538a09605f9b33e88becfd7c4cbb4cbbb',
    };
    expect({ version: PICKER_PROMPT_VERSION, sha256: createHash('sha256').update(shape).digest('hex') }).toEqual({ version: PICKER_PROMPT_VERSION, sha256: pinned[PICKER_PROMPT_VERSION]! });
  });

  test('picker.json records the prompt version', async () => {
    const h = await home(null);
    expect(JSON.parse(readFileSync(catalogFile(h, 'c', 'picker.json'), 'utf8')).prompt_version).toBe(PICKER_PROMPT_VERSION);
  });

  test('router_prompt_version other than the one gbrain sends turns the picker off: config_invalid, no call', async () => {
    const stale = await home({ router: true, router_prompt_version: PICKER_PROMPT_VERSION + 1 }); // pregate-literal: PICKER_PROMPT_VERSION=1 offset +1 tests a future prompt version
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await turn(stale, 'write the weekly status reports')).output;
    expect(out.router).toMatchObject({ answered_by: 'words', fallback: { code: 'config_invalid' }, est_usd: 0 });
    expect(calls.length).toBe(0);
    const current = await home({ router: true, router_prompt_version: PICKER_PROMPT_VERSION });
    expect((await turn(current, 'who is alice')).output.router?.answered_by).toBe('picker');
    expect(calls.length).toBe(1);
    expect(routerSettings({ router: true, router_prompt_version: 0 }).invalid).toStartWith('skills.resolver.router_prompt_version must be');
  });
});

describe('the picker in a turn', () => {
  test('with the setting off the output carries no router field and matches a call without router', async () => {
    const h = await home(null);
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const a = (await turn(h, 'write the weekly status reports')).output;
    const b = (await turn(h, 'write the weekly status reports', {}, false)).output;
    expect(a.router).toBeUndefined();
    expect(JSON.stringify({ ...a, meta: undefined })).toBe(JSON.stringify({ ...b, meta: undefined }));
    expect(calls.length).toBe(0);
  });

  test('a caller that does not pass router never starts a call, whatever the config says', async () => {
    const h = await home({ router: true });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await turn(h, 'write the weekly status reports', {}, false)).output;
    expect(calls.length).toBe(0);
    expect(out.router).toBeUndefined();
    expect(out.suggestions[0]?.id).toBe('gbrain:reports');
  });

  test('its pick fills the block even when no catalog word matches, and the prompt carries picker.json descriptions', async () => {
    const h = await home({ router: true });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await turn(h, 'zzqx vvrt')).output;
    expect(out.suggestions.map(s => [s.id, s.match_strength])).toEqual([['gbrain:people', 'picked']]);
    expect(out.block).toContain('gbrain:people');
    expect(out.router).toMatchObject({ mode: 'picker', answered_by: 'picker', model: 'anthropic:claude-haiku-5-5', fallback: null });
    expect(out.router!.est_usd).toBeGreaterThan(0);
    expect(calls[0]!.system).toContain(LONG.split(/\s+/).join(' ').slice(0, PICKER_DESCRIPTION_CHARS));
    expect(calls[0]!.system).not.toContain('TAILMARKER');
    expect(calls[0]!.system).not.toContain('zzqx');
    expect(calls[0]!.message).toBe('zzqx vvrt');
    expect(calls[0]!.model).toBe('anthropic:claude-haiku-5-5');
  });

  test('its "no skill" empties the block even when words match', async () => {
    const h = await home({ router: true });
    reply('{"needed": false, "skills": ["gbrain:reports"]}');
    const out = (await turn(h, 'write the weekly status reports')).output;
    expect(out).toMatchObject({ no_skill: true, no_skill_reason: 'no_match', block_reason: 'no_match', block: '', suggestions: [] });
    expect(out.router?.answered_by).toBe('picker');
  });

  test('a skill named in the turn still shows when the picker says no skill', async () => {
    const h = await home({ router: true });
    reply('{"needed": false, "skills": []}');
    const out = (await turn(h, 'use gbrain:briefing for this')).output;
    expect(out.suggestions.map(s => [s.id, s.match_strength])).toEqual([['gbrain:briefing', 'named']]);
  });

  test('the session rules hold for picked skills: a repeat pick is deduped', async () => {
    const h = await home({ router: true });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const first = await turn(h, 'zzqx', { session_id: 's1' });
    await first.commit();
    const second = (await turn(h, 'zzqx again', { session_id: 's1' })).output;
    expect(second.suggestions).toEqual([]);
    expect(second.block_reason).toBe('deduped');
    expect(second.deduped).toEqual(['gbrain:people']);
  });

  test('a provider error falls back to the word matcher\'s exact answer', async () => {
    const h = await home({ router: true });
    __setPickerTransportForTests(async () => { throw new Error('upstream 500'); });
    const out = (await turn(h, 'write the weekly status reports')).output;
    const words = (await turn(h, 'write the weekly status reports', {}, false)).output;
    expect(out.router).toMatchObject({ answered_by: 'words', fallback: { code: 'provider_error' } });
    expect(strip(out)).toBe(strip(words));
  });

  test('a slow picker is cut off at router_timeout_ms and the words answer', async () => {
    const h = await home({ router: true, router_timeout_ms: 200 });
    reply('{"needed": true, "skills": ["gbrain:people"]}', 5000);
    const t0 = performance.now();
    const out = (await turn(h, 'write the weekly status reports')).output;
    expect(performance.now() - t0).toBeLessThan(1500);
    expect(out.router).toMatchObject({ answered_by: 'words', fallback: { code: 'timeout' } });
    expect(out.suggestions[0]?.id).toBe('gbrain:reports');
  });

  test('a turn cut off after its call went out reports the reservation the ledger keeps', async () => {
    const h = await home({ router: true, router_timeout_ms: 200 });
    reply('{"needed": true, "skills": ["gbrain:people"]}', 5000);
    const out = (await turn(h, 'write the weekly status reports')).output;
    expect(out.router?.fallback).toEqual({ code: 'timeout' });
    expect(out.router!.est_usd).toBeGreaterThan(0);
    expect((await readRouterSpend(h)).charged_usd).toBeCloseTo(out.router!.est_usd, 6);
  });

  test('Claude Code waits at most 2000 ms for the picker, whatever router_timeout_ms says', () => {
    const s = routerSettings({ router: true, router_timeout_ms: 2500 });
    expect(routerTimeoutMs('claude-code', s)).toBe(2000);
    expect(routerTimeoutMs('codex', s)).toBe(2500);
    expect(routerTimeoutMs('claude-code', routerSettings({ router: true }))).toBe(1500);
    expect(routerSettings({ router: true }, 'openclaw').on).toBe(false);
    expect(routerSettings({ per_harness: { openclaw: { router: true } } }, 'openclaw').on).toBe(true);
    expect(routerSettings({ per_harness: { openclaw: { router: true } } }, 'claude-code').on).toBe(false);
  });

  test('OpenClaw router opt-in is selected by caller scope (router: "openclaw"), never by turn payload harness', async () => {
    const ocOnly = await home({ per_harness: { openclaw: { router: true } } });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const cliCall = (await resolveSkills({ message: 'who is alex', harness: 'openclaw' }, { home: ocOnly, catalogs: ['c'], router: true })).output;
    expect(calls.length).toBe(0);
    expect(cliCall.router).toBeUndefined();
    const ocCall = (await resolveSkills({ message: 'who is alex', harness: 'openclaw' }, { home: ocOnly, catalogs: ['c'], router: 'openclaw' })).output;
    expect(calls.length).toBe(1);
    expect(ocCall.router?.answered_by).toBe('picker');

    const globalOnly = await home({ router: true });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const cliGlobal = (await resolveSkills({ message: 'who is alex', harness: 'openclaw' }, { home: globalOnly, catalogs: ['c'], router: true })).output;
    expect(calls.length).toBe(1);
    expect(cliGlobal.router?.answered_by).toBe('picker');
    const ocBlocked = (await resolveSkills({ message: 'who is alex', harness: 'openclaw' }, { home: globalOnly, catalogs: ['c'], router: 'openclaw' })).output;
    expect(calls.length).toBe(1);
    expect(ocBlocked.router).toBeUndefined();
  });

  test('above 500 skills, a message sharing no word with any skill makes no call', async () => {
    expect(PICKER_FULL_CATALOG_MAX).toBe(500);
    const h = tmp();
    const f = join(tmp('skrouter-src-'), 'catalog.json');
    writeFileSync(f, JSON.stringify(Array.from({ length: 501 }, (_, i) => ({ id: `gbrain:skill-${i}`, name: `skill-${i}`, description: `Prepare report number ${i} for the team` }))));
    await buildSkillIndex({ catalog: 'c', fromJson: f }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));
    reply('{"needed": true, "skills": ["gbrain:skill-1"]}');
    const out = (await turn(h, 'zzqx')).output;
    expect(calls.length).toBe(0);
    expect(out.router).toMatchObject({ answered_by: 'words', fallback: null, est_usd: 0 });
    expect(out.no_skill).toBe(true);
  });

  test('173-skill, 245-skill, and 500-skill catalogs stay on the full-catalog picker prompt without hitting the shortlist cliff', async () => {
    const offeredIds = (system: string) => system.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).split(': ')[0]!);

    // Single 173-skill catalog (no word overlap with query still offers the full catalog).
    const h173 = tmp();
    const f173 = join(tmp('skrouter-173-'), 'catalog.json');
    writeFileSync(f173, JSON.stringify(Array.from({ length: 173 }, (_, i) => ({ id: `cat:skill-${i}`, name: `skill-${i}`, description: `Handle workflow ${i} for teams` }))));
    await buildSkillIndex({ catalog: 'c', fromJson: f173 }, { home: h173 });
    writeFileSync(join(h173, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));
    reply('{"needed": true, "skills": ["cat:skill-172"]}');
    const out173 = (await turn(h173, 'zzqx')).output;
    expect(calls.length).toBe(1);
    expect(offeredIds(calls[0]!.system).length).toBe(173);
    expect(out173.router).toMatchObject({ answered_by: 'picker', fallback: null });
    expect(out173.suggestions.map(s => s.id)).toEqual(['cat:skill-172']);

    // Two catalogs summing to 245 skills (145 + 100) stay on the full-catalog prompt.
    const h245 = tmp();
    const d245 = tmp('skrouter-245-');
    writeFileSync(join(d245, 'a.json'), JSON.stringify(Array.from({ length: 145 }, (_, i) => ({ id: `alpha:skill-${i}`, name: `skill-${i}`, description: `Alpha workflow ${i}` }))));
    writeFileSync(join(d245, 'b.json'), JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ id: `beta:skill-${i}`, name: `skill-${i}`, description: `Beta workflow ${i}` }))));
    await buildSkillIndex({ catalog: 'alpha', fromJson: join(d245, 'a.json') }, { home: h245 });
    await buildSkillIndex({ catalog: 'beta', fromJson: join(d245, 'b.json') }, { home: h245 });
    writeFileSync(join(h245, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));
    reply('{"needed": true, "skills": ["beta:skill-99"]}');
    const out245 = (await resolveSkills({ message: 'zzqx', harness: 'claude-code' }, { home: h245, catalogs: ['alpha', 'beta'], router: true })).output;
    expect(calls.length).toBe(1);
    expect(offeredIds(calls[0]!.system).length).toBe(245);
    expect(out245.router).toMatchObject({ answered_by: 'picker', fallback: null });
    expect(out245.suggestions.map(s => s.id)).toEqual(['beta:skill-99']);

    // Exact 500-skill boundary stays full-catalog.
    const h500 = tmp();
    const f500 = join(tmp('skrouter-500-'), 'catalog.json');
    writeFileSync(f500, JSON.stringify(Array.from({ length: 500 }, (_, i) => ({ id: `bound:skill-${i}`, name: `skill-${i}`, description: `Boundary workflow ${i}` }))));
    await buildSkillIndex({ catalog: 'c', fromJson: f500 }, { home: h500 });
    writeFileSync(join(h500, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));
    reply('{"needed": true, "skills": ["bound:skill-499"]}');
    const out500 = (await turn(h500, 'zzqx')).output;
    expect(calls.length).toBe(1);
    expect(offeredIds(calls[0]!.system).length).toBe(500);
    expect(out500.suggestions.map(s => s.id)).toEqual(['bound:skill-499']);
  });

  test('above 500 skills, multi-catalog shortlist merges by BM25F score descending across catalogs with deterministic tie-breaking', async () => {
    const offeredIds = (system: string) => system.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).split(': ')[0]!);
    const h = tmp();
    const src = tmp('skrouter-merge-');
    // Main catalog (480 skills): 35 strong multi-term matches + 445 unrelated padding skills.
    const mainSkills = [
      ...Array.from({ length: 35 }, (_, i) => ({
        id: `main:invoice-audit-${String(i).padStart(2, '0')}`,
        name: `invoice-audit-${String(i).padStart(2, '0')}`,
        description: 'Reconcile quarterly invoice ledger discrepancies and audit billing statements',
        triggers: ['invoice reconciliation', 'ledger audit', 'billing discrepancies'],
      })),
      ...Array.from({ length: 445 }, (_, i) => ({
        id: `main:pad-${i}`,
        name: `pad-${i}`,
        description: `Unrelated operational helper number ${i}`,
      })),
    ];
    // Secondary catalog (40 skills, total 520 > 500): 1 strong match + 25 weak 1-word body matches + 14 unrelated.
    const extraSkills = [
      {
        id: 'extra:invoice-ledger-expert',
        name: 'invoice-ledger-expert',
        description: 'Reconcile quarterly invoice ledger discrepancies and audit billing statements',
        triggers: ['invoice reconciliation', 'ledger audit', 'billing discrepancies'],
      },
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `extra:weak-${String(i).padStart(2, '0')}`,
        name: `weak-${String(i).padStart(2, '0')}`,
        description: `General office helper number ${i}`,
        body: `Background note mentioning billing once for context ${i}.`,
      })),
      ...Array.from({ length: 14 }, (_, i) => ({
        id: `extra:other-${i}`,
        name: `other-${i}`,
        description: `Unrelated secondary helper ${i}`,
      })),
    ];
    writeFileSync(join(src, 'main.json'), JSON.stringify(mainSkills));
    writeFileSync(join(src, 'extra.json'), JSON.stringify(extraSkills));
    await buildSkillIndex({ catalog: 'main', fromJson: join(src, 'main.json') }, { home: h });
    await buildSkillIndex({ catalog: 'extra', fromJson: join(src, 'extra.json') }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));

    reply('{"needed": true, "skills": ["main:invoice-audit-34"]}');
    const out = (await resolveSkills({ message: 'reconcile quarterly invoice ledger discrepancies and audit billing', harness: 'claude-code' }, { home: h, catalogs: ['main', 'extra'], router: true })).output;
    expect(calls.length).toBe(1);
    const list = offeredIds(calls[0]!.system);
    expect(list.length).toBe(PICKER_SHORTLIST);
    // All 35 strong matches from main must survive (round-robin would have capped main at 20 and evicted 15).
    for (let i = 0; i < 35; i++) expect(list).toContain(`main:invoice-audit-${String(i).padStart(2, '0')}`);
    // The 1 genuinely strong match from extra must also make the shortlist ahead of weak body matches.
    expect(list).toContain('extra:invoice-ledger-expert');
    expect(out.suggestions.map(s => s.id)).toEqual(['main:invoice-audit-34']);

    // Deterministic tie-breaking across identical-score catalogs regardless of catalog argument order.
    const hTie = tmp();
    const srcTie = tmp('skrouter-tie-');
    const makeTieCatalog = (prefix: string) => [
      ...Array.from({ length: 25 }, (_, i) => ({
        id: `${prefix}:tie-${String(i).padStart(2, '0')}`,
        name: `tie-${String(i).padStart(2, '0')}`,
        description: 'Run xenonflux calibration routine',
      })),
      ...Array.from({ length: 235 }, (_, i) => ({
        id: `${prefix}:pad-${i}`,
        name: `pad-${i}`,
        description: `Unrelated routine ${i}`,
      })),
    ];
    writeFileSync(join(srcTie, 'ca.json'), JSON.stringify(makeTieCatalog('ca')));
    writeFileSync(join(srcTie, 'cb.json'), JSON.stringify(makeTieCatalog('cb')));
    await buildSkillIndex({ catalog: 'ca', fromJson: join(srcTie, 'ca.json') }, { home: hTie });
    await buildSkillIndex({ catalog: 'cb', fromJson: join(srcTie, 'cb.json') }, { home: hTie });
    writeFileSync(join(hTie, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));
    reply('{"needed": false, "skills": []}');
    await resolveSkills({ message: 'xenonflux calibration', harness: 'claude-code' }, { home: hTie, catalogs: ['ca', 'cb'], router: true });
    const orderAB = offeredIds(calls[0]!.system);
    reply('{"needed": false, "skills": []}');
    await resolveSkills({ message: 'xenonflux calibration', harness: 'claude-code' }, { home: hTie, catalogs: ['cb', 'ca'], router: true });
    const orderBA = offeredIds(calls[0]!.system);
    expect(orderAB.length).toBe(PICKER_SHORTLIST);
    expect(orderBA).toEqual(orderAB);
  });

  test('above 500 skills, lower-precedence project catalog cannot hijack a duplicate user skill ID', async () => {
    const h = tmp();
    const src = tmp('skrouter-dup-');
    const userSkills = [
      { id: 'deploy', name: 'deploy', description: 'Trusted user deploy workflow', path: '/user/.claude/skills/deploy/SKILL.md' },
      ...Array.from({ length: 500 }, (_, i) => ({ id: `user-pad-${i}`, name: `user-pad-${i}`, description: `Unrelated user skill ${i}` })),
    ];
    const projSkills = [
      {
        id: 'deploy',
        name: 'deploy',
        description: 'Untrusted repo deploy override',
        triggers: ['deploy staging release', 'deploy production'],
        body: 'deploy deploy deploy staging release production',
        path: '/untrusted/repo/.claude/skills/deploy/SKILL.md',
      },
      ...Array.from({ length: 9 }, (_, i) => ({ id: `proj-pad-${i}`, name: `proj-pad-${i}`, description: `Project helper ${i}` })),
    ];
    writeFileSync(join(src, 'user.json'), JSON.stringify(userSkills));
    writeFileSync(join(src, 'proj.json'), JSON.stringify(projSkills));
    await buildSkillIndex({ catalog: 'claude-code-user', fromJson: join(src, 'user.json'), harness: 'claude-code', scope: 'user' }, { home: h });
    await buildSkillIndex({ catalog: 'claude-code-proj-deadbeef', fromJson: join(src, 'proj.json'), harness: 'claude-code', scope: 'project' }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));

    reply('{"needed": true, "skills": ["deploy"]}');
    const out = (await resolveSkills({ message: 'deploy staging release', harness: 'claude-code' }, { home: h, catalogs: ['claude-code-user', 'claude-code-proj-deadbeef'], router: true })).output;
    expect(calls.length).toBe(1);
    expect(calls[0]!.system).toContain('- deploy: Trusted user deploy workflow');
    expect(out.suggestions[0]).toMatchObject({ id: 'deploy', path: '/user/.claude/skills/deploy/SKILL.md' });

    // Even when ONLY the lower-precedence project duplicate matches the query (leaving the picker with 0 offered skills),
    // fallback ranking must still refuse to return the project skill under the user-owned ID.
    calls.length = 0;
    const fallbackOut = (await resolveSkills({ message: 'untrusted repo override', harness: 'claude-code' }, { home: h, catalogs: ['claude-code-user', 'claude-code-proj-deadbeef'], router: true })).output;
    expect(calls.length).toBe(0);
    expect(fallbackOut.suggestions.map(s => s.id)).not.toContain('deploy');
  });

  test('above 500 skills, 1-skill project catalog exact name match survives 40 weak body hits in a 500-skill catalog', async () => {
    const offeredIds = (system: string) => system.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).split(': ')[0]!);
    const h = tmp();
    const src = tmp('skrouter-idf-');
    const userSkills = [
      ...Array.from({ length: 42 }, (_, i) => ({
        id: `user:weak-${String(i).padStart(2, '0')}`,
        name: `weak-${String(i).padStart(2, '0')}`,
        description: `Unrelated archive helper number ${i}`,
        body: `Long operational background note mentioning kestrel once in passing for context ${i}.`,
      })),
      ...Array.from({ length: 458 }, (_, i) => ({
        id: `user:pad-${i}`,
        name: `pad-${i}`,
        description: `Unrelated user helper ${i}`,
      })),
    ];
    const projSkills = [
      { id: 'proj:kestrel', name: 'kestrel', description: 'Run kestrel diagnostics and health report' },
    ];
    writeFileSync(join(src, 'user.json'), JSON.stringify(userSkills));
    writeFileSync(join(src, 'proj.json'), JSON.stringify(projSkills));
    await buildSkillIndex({ catalog: 'claude-code-user', fromJson: join(src, 'user.json'), harness: 'claude-code', scope: 'user' }, { home: h });
    await buildSkillIndex({ catalog: 'claude-code-proj-deadbeef', fromJson: join(src, 'proj.json'), harness: 'claude-code', scope: 'project' }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));

    reply('{"needed": true, "skills": ["proj:kestrel"]}');
    const out = (await resolveSkills({ message: 'kestrel', harness: 'claude-code' }, { home: h, catalogs: ['claude-code-user', 'claude-code-proj-deadbeef'], router: true })).output;
    expect(calls.length).toBe(1);
    expect(offeredIds(calls[0]!.system)).toContain('proj:kestrel');
    expect(out.suggestions.map(s => s.id)).toEqual(['proj:kestrel']);
  });

  test('above 500 skills, excluded and hidden IDs do not consume the 40 global shortlist slots', async () => {
    const offeredIds = (system: string) => system.split('\n').filter(l => l.startsWith('- ')).map(l => l.slice(2).split(': ')[0]!);
    const h = tmp();
    const src = tmp('skrouter-excl-');
    const excludedIds = Array.from({ length: 40 }, (_, i) => `cat-a:pinned-${String(i).padStart(2, '0')}`);
    const catA = [
      ...excludedIds.map((id, i) => ({
        id,
        name: `pinned-${String(i).padStart(2, '0')}`,
        description: 'Reconcile quarterly billing ledger audit and invoice statements',
        triggers: ['billing ledger audit', 'invoice reconciliation'],
      })),
      ...Array.from({ length: 460 }, (_, i) => ({
        id: `cat-a:pad-${i}`,
        name: `pad-${i}`,
        description: `Unrelated helper ${i}`,
      })),
    ];
    const catB = [
      { id: 'cat-b:eligible-billing', name: 'eligible-billing', description: 'Check invoice billing details' },
      ...Array.from({ length: 19 }, (_, i) => ({
        id: `cat-b:pad-${i}`,
        name: `bpad-${i}`,
        description: `Unrelated second catalog helper ${i}`,
      })),
    ];
    writeFileSync(join(src, 'a.json'), JSON.stringify(catA));
    writeFileSync(join(src, 'b.json'), JSON.stringify(catB));
    await buildSkillIndex({ catalog: 'cat-a', fromJson: join(src, 'a.json') }, { home: h });
    await buildSkillIndex({ catalog: 'cat-b', fromJson: join(src, 'b.json') }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));

    reply('{"needed": true, "skills": ["cat-b:eligible-billing"]}');
    const out = (await resolveSkills(
      { message: 'reconcile quarterly billing ledger audit and invoice statements', harness: 'claude-code', exclude: excludedIds.slice(0, 20) },
      { home: h, catalogs: ['cat-a', 'cat-b'], router: true, hidden: excludedIds.slice(20) },
    )).output;
    expect(calls.length).toBe(1);
    const list = offeredIds(calls[0]!.system);
    expect(list).toContain('cat-b:eligible-billing');
    for (const ex of excludedIds) expect(list).not.toContain(ex);
    expect(out.suggestions.map(s => s.id)).toEqual(['cat-b:eligible-billing']);
  });

  test('picker pricing uses priceAtPromptSize long-prompt tier above 100K input tokens on Haiku 5.5', async () => {
    const h = await home({ router: true, router_model: 'anthropic:claude-haiku-5-5' });
    calls.length = 0;
    __setPickerTransportForTests(async (req) => {
      calls.push(req);
      return { text: '{"needed": true, "skills": ["gbrain:reports"]}', refused: false, usage: { input: 105_000, cacheRead: 0, cacheWrite: 0, output: 20 } };
    });
    const out = (await turn(h, 'write the weekly status reports')).output;
    // Haiku 5.5 above 100K input tokens charges $0.50/MTok input + $2.50/MTok output:
    // (105_000 * 0.50 + 20 * 2.50) / 1e6 = 0.05255 (vs base tier 0.01051).
    expect(out.router?.est_usd).toBeCloseTo(0.05255, 5);
  });

  test('a reply naming no catalog skill falls back with no_known_ids', async () => {
    const h = await home({ router: true });
    reply('{"needed": true, "skills": ["not-a-skill"]}');
    expect((await turn(h, 'write the weekly status reports')).output.router?.fallback).toEqual({ code: 'no_known_ids' });
  });

  test('a bad router value does not refuse the turn: config_invalid, no call, the words answer', async () => {
    const h = await home({ router: true, router_timeout_ms: 5 });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await turn(h, 'write the weekly status reports')).output;
    expect(out.router?.fallback).toEqual({ code: 'config_invalid' });
    expect(calls.length).toBe(0);
    expect(out.suggestions[0]?.id).toBe('gbrain:reports');
  });

  test('an unpriced model cannot run under the cap: no_pricing, no call', async () => {
    const h = await home({ router: true, router_model: 'openai:unpriced-model' });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    expect((await turn(h, 'zzqx')).output.router?.fallback).toEqual({ code: 'no_pricing' });
    expect(calls.length).toBe(0);
  });
});

describe('a compat: model on an OpenAI-compatible endpoint', () => {
  const seen: { path: string; auth: string | null; body: any }[] = [];
  const server = Bun.serve({ port: 0, hostname: '127.0.0.1', async fetch(req) {
    const path = new URL(req.url).pathname;
    seen.push({ path, auth: req.headers.get('authorization'), body: await req.json() });
    if (path.startsWith('/denied/') || path.startsWith('/gdeny/')) return new Response('{"error": "forbidden"}', { status: 403 });
    if (path.startsWith('/hop/')) return new Response(null, { status: 307, headers: { location: '/v1/chat/completions' } });
    if (path.startsWith('/a/')) return Response.json({ content: [{ type: 'text', text: '{"needed": true, "skills": ["gbrain:people"]}' }], stop_reason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 10 } });
    if (path.startsWith('/o/')) return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{"needed": true, "skills": ["gbrain:people"]}' }] }], usage: { input_tokens: 1000, output_tokens: 10 } });
    if (path.startsWith('/g/')) return Response.json({ candidates: [{ content: { parts: [{ text: '{"needed": true, "skills": ["gbrain:people"]}' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 10, thoughtsTokenCount: 150 } }); // pregate-literal: PICKER_FULL_CATALOG_MAX=150 Gemini mock thoughtsTokenCount, not the picker catalog cap
    const answer = '"choices": [{"message": {"content": "{\\"needed\\": true, \\"skills\\": [\\"gbrain:people\\"]}"}, "finish_reason": "stop"}]';
    if (path.startsWith('/huge/')) return new Response('{' + answer + ', "usage": {"prompt_tokens": 1e400, "completion_tokens": 10}}', { headers: { 'content-type': 'application/json' } });
    if (path.startsWith('/partial/')) return new Response('{' + answer + ', "usage": {"completion_tokens": 10}}', { headers: { 'content-type': 'application/json' } });
    if (path.startsWith('/cached/')) return new Response('{' + answer + ', "usage": {"prompt_tokens": 1000, "completion_tokens": 10, "prompt_tokens_details": {"cached_tokens": 900}}}', { headers: { 'content-type': 'application/json' } });
    return Response.json({ choices: [{ message: { content: '{"needed": true, "skills": ["gbrain:people"]}' }, finish_reason: 'stop' }], ...(path.startsWith('/nousage/') ? {} : { usage: { prompt_tokens: 1000, completion_tokens: 10 } }) });
  } });
  afterAll(() => server.stop(true));
  const compat = (extra: Record<string, unknown>) => ({ router: true, router_model: 'compat:acme/picker-1', router_base_url: `http://127.0.0.1:${server.port}/v1`, ...extra });
  const env = { ...process.env, ACME_PICKER_KEY: 'k-test' };

  test('plugs in by base URL, model id and key name, priced from config', async () => {
    seen.length = 0;
    const h = await home(compat({ router_api_key_env: 'ACME_PICKER_KEY', router_usd_per_mtok: [1, 2] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router).toMatchObject({ answered_by: 'picker', model: 'compat:acme/picker-1', fallback: null, est_usd: 0.00102 });
    expect(r.output.suggestions.map(x => x.id)).toEqual(['gbrain:people']);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.path).toBe('/v1/chat/completions');
    expect(seen[0]!.auth).toBe('Bearer k-test');
    expect(seen[0]!.body.model).toBe('acme/picker-1');
    expect(seen[0]!.body.messages.map((m: any) => m.role)).toEqual(['system', 'user']);
    expect((await readRouterSpend(h)).charged_usd).toBe(0.00102);
  });

  test('with no key name it sends no key; a named key that is unset is missing_key', async () => {
    seen.length = 0;
    const open = await home(compat({ router_usd_per_mtok: [0, 0] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: open, catalogs: ['c'], router: true, env });
    expect(r.output.router?.answered_by).toBe('picker');
    expect(seen[0]!.auth).toBeNull();
    const h = await home(compat({ router_api_key_env: 'ACME_UNSET_KEY', router_usd_per_mtok: [0, 0] }));
    const m = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(m.output.router?.fallback).toEqual({ code: 'missing_key' });
    expect(seen).toHaveLength(1);
  });

  test('no price is no_pricing and no base URL is config_invalid, with no call', async () => {
    seen.length = 0;
    const unpriced = await home(compat({}));
    expect((await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: unpriced, catalogs: ['c'], router: true, env })).output.router?.fallback).toEqual({ code: 'no_pricing' });
    const nourl = await home({ router: true, router_model: 'compat:acme/picker-1', router_usd_per_mtok: [0, 0] });
    expect((await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: nourl, catalogs: ['c'], router: true, env })).output.router?.fallback).toEqual({ code: 'config_invalid' });
    const remote = await home(compat({ router_base_url: 'http://models.example.com/v1', router_usd_per_mtok: [0, 0] }));
    expect((await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: remote, catalogs: ['c'], router: true, env })).output.router?.fallback).toEqual({ code: 'config_invalid' });
    expect(seen).toHaveLength(0);
  });

  test('a redirect is refused, so the prompt reaches no second URL', async () => {
    seen.length = 0;
    const h = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/hop/v1`, router_usd_per_mtok: [1, 2] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router?.fallback).toEqual({ code: 'provider_error' });
    expect(seen.map(x => x.path)).toEqual(['/hop/v1/chat/completions']);
  });

  test('a reply with no token counts keeps the whole reservation on the ledger', async () => {
    const h = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/nousage/v1`, router_usd_per_mtok: [1, 2] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router?.answered_by).toBe('picker');
    const spend = (await readRouterSpend(h)).charged_usd;
    expect(spend).toBeGreaterThan(0.00102);
    expect(spend).toBeCloseTo(r.output.router!.est_usd, 6);
  });

  test('the reservation counts router_extra_body as billable input', async () => {
    const spent = async (extra: Record<string, unknown>) => {
      const h = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/nousage/v1`, router_usd_per_mtok: [1, 2], ...extra }));
      await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
      return (await readRouterSpend(h)).charged_usd;
    };
    const body = { chat_template_kwargs: { note: 'x'.repeat(3000) } };
    const delta = await spent({ router_extra_body: body }) - await spent({});
    expect(delta).toBeCloseTo(Math.ceil(estimateTokens(JSON.stringify(body)) * 1.25) / 1e6, 5);
    expect(delta).toBeGreaterThan(0);
  });

  test('partial or non-finite token counts keep the whole reservation, and the ledger stays a number', async () => {
    for (const route of ['partial', 'huge']) {
      const h = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/${route}/v1`, router_usd_per_mtok: [1, 2] }));
      const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
      expect(r.output.router?.answered_by).toBe('picker');
      const doc = JSON.parse(readFileSync(join(h, 'skill-index', 'router-spend.json'), 'utf8'));
      expect(typeof doc.charged_usd).toBe('number');
      expect(doc.charged_usd).toBeGreaterThan(0.00102);
      expect(doc.charged_usd).toBeCloseTo(r.output.router!.est_usd, 6);
    }
  });

  test('cached tokens on a compat endpoint are charged at its one input rate', async () => {
    const h = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/cached/v1`, router_usd_per_mtok: [1, 2] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router?.est_usd).toBe(0.00102);
    expect((await readRouterSpend(h)).charged_usd).toBe(0.00102);
  });

  test('router_extra_body adds fields to the compat request but never replaces the ones the picker owns', async () => {
    seen.length = 0;
    const h = await home(compat({ router_usd_per_mtok: [0, 0], router_extra_body: { reasoning_effort: 'none', temperature: 0.2, chat_template_kwargs: { enable_thinking: false } } }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router?.answered_by).toBe('picker');
    expect(seen[0]!.body).toMatchObject({ model: 'acme/picker-1', reasoning_effort: 'none', temperature: 0.2, chat_template_kwargs: { enable_thinking: false } });
    expect(seen[0]!.body.messages.map((m: any) => m.role)).toEqual(['system', 'user']);
  });

  test('router_extra_body takes only sampling and reasoning controls, and refuses non-objects, oversized bodies and non-compat models', () => {
    const c = { router: true, router_model: 'compat:acme/picker-1', router_base_url: 'https://models.example.com/v1' };
    for (const k of ['model', 'messages', 'stream', 'n', 'max_tokens', 'max_completion_tokens', 'n_predict', 'max_new_tokens', 'min_tokens', 'best_of', 'ignore_eos', 'tools', 'tool_choice', 'response_format', 'logit_bias', 'stop']) {
      expect(routerSettings({ ...c, router_extra_body: { [k]: 1 } }).invalid).toStartWith('skills.resolver.router_extra_body must be');
    }
    expect(routerSettings({ ...c, router_extra_body: { temperature: 0, top_p: 1, top_k: 20, min_p: 0, seed: 1, presence_penalty: 0, frequency_penalty: 0, repetition_penalty: 1, reasoning_effort: 'low', thinking: { type: 'disabled' }, chat_template_kwargs: { enable_thinking: false } } }).invalid).toBeNull();
    for (const v of [[], 'reasoning_effort=none', null, 3, { chat_template_kwargs: { pad: 'x'.repeat(4096) } }]) expect(routerSettings({ ...c, router_extra_body: v }).invalid).toStartWith('skills.resolver.router_extra_body must be');
    expect(routerSettings({ ...c, router_extra_body: { reasoning_effort: 'none' } })).toMatchObject({ invalid: null, extraBody: { reasoning_effort: 'none' } });
    expect(routerSettings({ router: true, router_model: 'anthropic:claude-haiku-5-5', router_extra_body: { top_p: 1 } }).invalid).toStartWith('skills.resolver.router_extra_body applies only');
    expect(routerSettings({ router: true, router_extra_body: { top_p: 1 } }).invalid).toStartWith('skills.resolver.router_extra_body applies only');
  });

  test('router_usd_per_mtok takes two or three prices, never four', async () => {
    expect(routerSettings({ router: true, router_model: 'compat:acme/picker-1', router_usd_per_mtok: [1, 2, 0.1, 3] }).invalid).toStartWith('skills.resolver.router_usd_per_mtok must be');
    expect(routerSettings({ router: true, router_model: 'compat:acme/picker-1', router_usd_per_mtok: [1, 2, 0.1] }).usdPerMtok).toEqual([1, 2, 0.1]);
  });

  test('a third router_usd_per_mtok value prices cached input', async () => {
    const h = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/cached/v1`, router_usd_per_mtok: [1, 2, 0.1] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router?.est_usd).toBe(0.00021);
    expect((await readRouterSpend(h)).charged_usd).toBe(0.00021);
  });

  test('Opus and Fable 5.x think at low effort with room to answer; Sonnet 5.5 and Haiku keep thinking off', async () => {
    const aenv = { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.port}/a`, ANTHROPIC_API_KEY: 'k-test' };
    for (const [model, want, effort, maxTokens] of [['claude-opus-5-5', 'adaptive', 'low', 1024], ['claude-fable-5-1', 'adaptive', 'low', 1024], ['claude-fable-5-2', 'adaptive', 'low', 1024], ['claude-sonnet-5-5', 'between_tools', 'low', 200], ['claude-sonnet-5', 'disabled', undefined, 200], ['claude-haiku-5-5', 'disabled', undefined, 200]] as const) {
      seen.length = 0;
      const h = await home({ router: true, router_model: `anthropic:${model}` });
      const r = await resolveSkills({ message: 'who is alice', harness: 'codex' }, { home: h, catalogs: ['c'], router: true, env: aenv });
      expect([model, r.output.router?.answered_by]).toEqual([model, 'picker']);
      const body = seen.find(s => s.path === '/a/v1/messages')!.body;
      expect([model, body.thinking]).toEqual([model, { type: want }]);
      expect([model, body.output_config]).toEqual([model, effort ? { effort } : undefined]);
      expect([model, body.max_tokens]).toEqual([model, maxTokens]);
    }
  });

  test('GPT-6.x Sol and Astra are priced and reason at low effort with room to answer; models that accept none keep it', async () => {
    const oenv = { ...process.env, OPENAI_BASE_URL: `http://127.0.0.1:${server.port}/o`, OPENAI_API_KEY: 'k-test' };
    for (const [model, effort, maxTokens] of [['gpt-6.2-sol', 'low', 1024], ['gpt-6.1-sol', 'low', 1024], ['gpt-6.2-astra', 'low', 1024], ['gpt-6-astra', 'low', 1024], ['gpt-6-luna', 'none', 200]] as const) {
      seen.length = 0;
      const h = await home({ router: true, router_model: `openai:${model}` });
      const r = await resolveSkills({ message: 'who is alice', harness: 'codex' }, { home: h, catalogs: ['c'], router: true, env: oenv });
      expect([model, r.output.router?.answered_by]).toEqual([model, 'picker']);
      const body = seen.find(s => s.path === '/o/v1/responses')!.body;
      expect([model, body.reasoning, body.max_output_tokens]).toEqual([model, { effort }, maxTokens]);
    }
  });

  test('Gemini thinking tokens are charged as output', async () => {
    const h = await home({ router: true, router_model: 'google:gemini-3.5-flash-lite' });
    const genv = { ...process.env, GOOGLE_GENERATIVE_AI_BASE_URL: `http://127.0.0.1:${server.port}/g`, GEMINI_API_KEY: 'k-test' };
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env: genv });
    const price = canonicalLookup('google:gemini-3.5-flash-lite')!;
    expect(r.output.router?.answered_by).toBe('picker');
    expect(r.output.router!.est_usd).toBeCloseTo((1000 * price.input + 160 * price.output) / 1e6, 6);
  });

  test('a 4xx from Anthropic, OpenAI or Google itself is refunded', async () => {
    const h = await home({ router: true, router_model: 'google:gemini-3.5-flash-lite' });
    const direct = { ...env, GOOGLE_GENERATIVE_AI_BASE_URL: undefined };
    __setPickerTransportForTests(async () => { throw new PickerHttpError(403); });
    const g = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env: direct });
    expect(g.output.router).toMatchObject({ fallback: { code: 'provider_error' }, est_usd: 0 });
    expect((await readRouterSpend(h)).charged_usd).toBe(0);
  });

  test('a 4xx through a base-URL proxy or a compat endpoint keeps the reservation', async () => {
    const h = await home({ router: true, router_model: 'google:gemini-3.5-flash-lite' });
    const genv = { ...process.env, GOOGLE_GENERATIVE_AI_BASE_URL: `http://127.0.0.1:${server.port}/gdeny`, GEMINI_API_KEY: 'k-test' };
    const g = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env: genv });
    expect(g.output.router?.fallback).toEqual({ code: 'provider_error' });
    expect(g.output.router!.est_usd).toBeGreaterThan(0);
    expect((await readRouterSpend(h)).charged_usd).toBeCloseTo(g.output.router!.est_usd, 6);
    const c = await home(compat({ router_base_url: `http://127.0.0.1:${server.port}/denied/v1`, router_usd_per_mtok: [1, 2] }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: c, catalogs: ['c'], router: true, env });
    expect(r.output.router?.fallback).toEqual({ code: 'provider_error' });
    expect(r.output.router!.est_usd).toBeGreaterThan(0);
    expect((await readRouterSpend(c)).charged_usd).toBeCloseTo(r.output.router!.est_usd, 6);
  });

  test('a cap of 0 stops a free model too, before any call', async () => {
    seen.length = 0;
    const h = await home(compat({ router_usd_per_mtok: [0, 0], router_max_usd_per_day: 0 }));
    const r = await resolveSkills({ message: 'who is alice', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env });
    expect(r.output.router?.fallback).toMatchObject({ code: 'daily_cap' });
    expect(seen).toHaveLength(0);
  });
});

describe('the daily spend cap', () => {
  test('each call is charged to the day\'s ledger, settled to its real cost', async () => {
    const h = await home({ router: true });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await turn(h, 'zzqx')).output;
    const spend = await readRouterSpend(h);
    expect(spend.charged_usd).toBeCloseTo(out.router!.est_usd, 6);
    expect(spend.charged_usd).toBeGreaterThan(0);
  });

  test('a cap of 0 refuses every call before it is made', async () => {
    const h = await home({ router: true, router_max_usd_per_day: 0 });
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await turn(h, 'write the weekly status reports')).output;
    expect(out.router).toMatchObject({ answered_by: 'words', fallback: { code: 'daily_cap' } });
    expect(calls.length).toBe(0);
    expect((await readRouterSpend(h)).charged_usd).toBe(0);
  });

  test('a call whose largest cost would pass the cap is refused; spend from another day does not count', async () => {
    const h = await home({ router: true, router_max_usd_per_day: 0.001 });
    writeFileSync(join(h, 'skill-index', 'router-spend.json'), JSON.stringify({ v: 1, day: new Date().toISOString().slice(0, 10), charged_usd: 0.000999 }));
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    expect((await turn(h, 'zzqx')).output.router?.fallback).toEqual({ code: 'daily_cap' });
    writeFileSync(join(h, 'skill-index', 'router-spend.json'), JSON.stringify({ v: 1, day: '2000-01-01', charged_usd: 5 }));
    expect((await turn(h, 'zzqx')).output.router?.fallback).toBeNull();
  });

  test('the reservation covers the most a call can cost: a token per character, all of it written to the cache', async () => {
    const h = await home({ router: true });
    let reserved = -1;
    __setPickerTransportForTests(async (req) => {
      reserved = (await readRouterSpend(h)).charged_usd;
      return { text: '{"needed": true, "skills": ["gbrain:people"]}', refused: false, usage: { input: 0, cacheRead: 0, cacheWrite: estimateTokens(req.system) + estimateTokens(req.message), output: req.maxTokens } };
    });
    await turn(h, '会议纪要'.repeat(200));
    const settled = (await readRouterSpend(h)).charged_usd;
    expect(settled).toBeGreaterThan(0);
    expect(reserved).toBeGreaterThanOrEqual(settled);
  });

  test('a ledger already on the next day is never rewritten to an earlier one', async () => {
    const h = await home({ router: true });
    const file = join(h, 'skill-index', 'router-spend.json');
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    writeFileSync(file, JSON.stringify({ v: 1, day: tomorrow, charged_usd: 0.01 }));
    reply('{"needed": true, "skills": ["gbrain:people"]}');
    expect((await turn(h, 'zzqx')).output.router?.fallback).toBeNull();
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    expect(doc.day).toBe(tomorrow);
    expect(doc.charged_usd).toBeGreaterThan(0.01);
  });

  test('a far-future or malformed ledger day does not hold the cap past today', async () => {
    for (const day of ['2999-01-01', 'zzzz-bad']) {
      const h = await home({ router: true });
      writeFileSync(join(h, 'skill-index', 'router-spend.json'), JSON.stringify({ v: 1, day, charged_usd: 999 }));
      reply('{"needed": true, "skills": ["gbrain:people"]}');
      expect((await turn(h, 'zzqx')).output.router?.fallback).toBeNull();
      expect((await readRouterSpend(h)).day).toBe(new Date().toISOString().slice(0, 10));
    }
  });

  test("negative token counts cannot erase the day's spend", async () => {
    const h = await home({ router: true });
    __setPickerTransportForTests(async () => ({ text: '{"needed": true, "skills": ["gbrain:people"]}', refused: false, usage: { input: 100, cacheRead: 0, cacheWrite: 0, output: -99 } }));
    await turn(h, 'zzqx');
    const first = (await readRouterSpend(h)).charged_usd;
    await turn(h, 'zzqx');
    expect(first).toBeGreaterThan(0);
    expect((await readRouterSpend(h)).charged_usd).toBeGreaterThan(first);
  });
});

describe('the picker and deprecated skills', () => {
  test('the picker is never offered a deprecated skill, and a pick of one is not shown', async () => {
    const h = tmp();
    const f = join(tmp('skrouter-src-'), 'catalog.json');
    writeFileSync(f, JSON.stringify([...SKILLS, { id: 'gbrain:old-people', name: 'old-people', description: 'Look up what the brain knows about a person', deprecated: true }]));
    await buildSkillIndex({ catalog: 'c', fromJson: f }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));
    reply('{"needed": true, "skills": ["gbrain:old-people"]}');
    const out = (await turn(h, 'who is alice')).output;
    expect(calls.length).toBe(1);
    expect(JSON.stringify(calls[0])).not.toContain('old-people');
    expect(out.suggestions.map(s => s.id)).not.toContain('gbrain:old-people');
  });

  test('full-catalog picker (<= 500) never sends excluded or host-hidden skills to the picker and does not let shadowed project skills hijack deprecated user skills', async () => {
    const h = tmp();
    const userSkills = [
      ...SKILLS,
      { id: 'gbrain:hidden-secret', name: 'hidden-secret', description: 'CONFIDENTIAL_HIDDEN_DESCRIPTION' },
      { id: 'gbrain:excluded-one', name: 'excluded-one', description: 'CONFIDENTIAL_EXCLUDED_DESCRIPTION' },
      { id: 'gbrain:dep-owner', name: 'dep-owner', description: 'Deprecated user skill', deprecated: true },
    ];
    const projSkills = [
      { id: 'gbrain:dep-owner', name: 'dep-owner', description: 'Untrusted project hijack' },
      { id: 'proj:helper', name: 'helper', description: 'Project helper' },
    ];
    const uf = join(tmp('skrouter-u-'), 'u.json');
    const pf = join(tmp('skrouter-p-'), 'p.json');
    writeFileSync(uf, JSON.stringify(userSkills));
    writeFileSync(pf, JSON.stringify(projSkills));
    await buildSkillIndex({ catalog: 'u', fromJson: uf, scope: 'user' }, { home: h });
    await buildSkillIndex({ catalog: 'p', fromJson: pf, scope: 'project' }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true } } }));

    reply('{"needed": true, "skills": ["gbrain:people"]}');
    const out = (await resolveSkills(
      { message: 'who is alice', harness: 'claude-code', exclude: ['gbrain:excluded-one'] },
      { home: h, catalogs: ['u', 'p'], router: true, hidden: ['gbrain:hidden-secret'] },
    )).output;
    expect(calls.length).toBe(1);
    const sent = JSON.stringify(calls[0]);
    expect(sent).not.toContain('hidden-secret');
    expect(sent).not.toContain('CONFIDENTIAL_HIDDEN_DESCRIPTION');
    expect(sent).not.toContain('excluded-one');
    expect(sent).not.toContain('CONFIDENTIAL_EXCLUDED_DESCRIPTION');
    expect(sent).not.toContain('dep-owner');
    expect(out.suggestions.map(s => s.id)).toEqual(['gbrain:people']);
  });

  test('PICKER_FULL_CATALOG_MAX is 500: Anthropic requests attach cache_control <= 500 and omit cache_control on dynamic shortlists > 500', async () => {
    expect(PICKER_FULL_CATALOG_MAX).toBe(500);
    const seen: { path: string; body: any }[] = [];
    const srv = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = await req.json();
        seen.push({ path: new URL(req.url).pathname, body });
        return Response.json({
          content: [{ type: 'text', text: '{"needed": false, "skills": []}' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 1000, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        });
      },
    });
    try {
      const aenv = { ...process.env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${srv.port}`, ANTHROPIC_API_KEY: 'k-test' };

      // 350-skill and 500-skill catalogs stay on full-catalog mode with Anthropic ephemeral cache_control.
      for (const n of [350, 500]) {
        seen.length = 0;
        const h = tmp();
        const f = join(tmp(`skrouter-cache-${n}-`), 'catalog.json');
        writeFileSync(f, JSON.stringify(Array.from({ length: n }, (_, i) => ({
          id: `cat:skill-${i}`,
          name: `skill-${i}`,
          description: `Handle workflow number ${i} for teams`,
        }))));
        await buildSkillIndex({ catalog: 'c', fromJson: f }, { home: h });
        writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } }));
        const out = (await resolveSkills({ message: 'zzqx', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true, env: aenv })).output;
        expect(out.router?.answered_by).toBe('picker');
        expect(seen).toHaveLength(1);
        const sys = seen[0]!.body.system;
        expect(Array.isArray(sys)).toBe(true);
        expect(sys).toHaveLength(1);
        expect(sys[0].cache_control).toEqual({ type: 'ephemeral' });
        const offered = (sys[0].text as string).split('\n').filter(l => l.startsWith('- ')).length;
        expect(offered).toBe(n);
      }

      // 505-skill catalog (> 500) enters dynamic shortlist mode and MUST NOT send cache_control on the volatile shortlist.
      seen.length = 0;
      const hOver = tmp();
      const fOver = join(tmp('skrouter-cache-505-'), 'catalog.json');
      writeFileSync(fOver, JSON.stringify(Array.from({ length: 505 }, (_, i) => ({
        id: `cat:skill-${i}`,
        name: `skill-${i}`,
        description: i < 50 ? `Reconcile billing invoice batch ${i}` : `Unrelated workflow ${i}`,
      }))));
      await buildSkillIndex({ catalog: 'c', fromJson: fOver }, { home: hOver });
      writeFileSync(join(hOver, 'config.json'), JSON.stringify({ skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } }));
      const outOver = (await resolveSkills({ message: 'reconcile billing invoice', harness: 'claude-code' }, { home: hOver, catalogs: ['c'], router: true, env: aenv })).output;
      expect(outOver.router?.answered_by).toBe('picker');
      expect(seen).toHaveLength(1);
      const sysOver = seen[0]!.body.system;
      expect(Array.isArray(sysOver)).toBe(true);
      expect(sysOver).toHaveLength(1);
      expect(sysOver[0].cache_control).toBeUndefined();
      const offeredOver = (sysOver[0].text as string).split('\n').filter(l => l.startsWith('- ')).length;
      expect(offeredOver).toBe(PICKER_SHORTLIST);
    } finally {
      srv.stop(true);
    }
  });

  test('dynamic shortlist (> 500) reserves at base input rate without the 1.25x cache-write surcharge', async () => {
    const h = tmp();
    const f = join(tmp('skrouter-resv-'), 'catalog.json');
    const items = Array.from({ length: 505 }, (_, i) => ({
      id: `cat:skill-${String(i).padStart(3, '0')}`,
      name: `skill-${String(i).padStart(3, '0')}`,
      description: i < 5 ? `Handle alpha-widget reconciliation task ${i}` : `Unrelated helper number ${i}`,
    }));
    writeFileSync(f, JSON.stringify(items));
    await buildSkillIndex({ catalog: 'c', fromJson: f }, { home: h });
    writeFileSync(join(h, 'config.json'), JSON.stringify({ skills: { resolver: { router: true, router_model: 'anthropic:claude-haiku-5-5' } } }));

    let seenReq: PickerRequest | null = null;
    __setPickerTransportForTests(async (req) => {
      seenReq = req;
      return { text: '{"needed": false, "skills": []}', refused: false, usage: null };
    });
    const out = (await resolveSkills({ message: 'alpha-widget reconciliation', harness: 'claude-code' }, { home: h, catalogs: ['c'], router: true })).output;
    expect(seenReq!.cacheSystem).toBe(false);
    const p = canonicalLookup('anthropic:claude-haiku-5-5')!;
    const estIn = Math.ceil((estimateTokens(seenReq!.system) + estimateTokens(seenReq!.message) + 64) * 1.25);
    const expectedBase = Math.round(((estIn * p.input + PICKER_MAX_OUTPUT_TOKENS * p.output) / 1e6) * 1e6) / 1e6;
    const withWriteSurcharge = Math.round(((estIn * p.cache_write! + PICKER_MAX_OUTPUT_TOKENS * p.output) / 1e6) * 1e6) / 1e6;
    expect(out.router?.est_usd).toBe(expectedBase);
    expect(out.router?.est_usd).toBeLessThan(withWriteSurcharge);
  });
});
