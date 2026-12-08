/**
 * Dedupe v2 PR C (GST-3609, GST-3642): what the labelled sample changed, on a repo-less PGLite brain with placeholder
 * people. Candidates: a mirror copy (one page kept under its slug in two sources) is no pair, an id that a page with
 * another name also holds proves nothing, a page that is not a person and a page of the owner's own family never link,
 * and a family office or a school parent is not the owner's family. gbrain dedupe auto: preview, apply, undo, reject,
 * --off and --on, the weekly sample of recorded links, the doctor line, and the pairs it holds back (two full names that
 * disagree, a restricted page, a contact matching two pages under one slug that are not copies of each other).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { runDedupe } from '../src/commands/dedupe.ts';
import { setCliExitVerdict } from '../src/core/cli-force-exit.ts';
import { dedupeAutoLinksEntry } from '../src/commands/doctor/checks/entity-duplicates.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import { classifyPairs, type ClassifiedPair } from '../src/core/entities/evidence/classes.ts';
import { isSharedOrgGithubHandle, phoneHandle, readsAsNonPerson, sensitivityOf } from '../src/core/entities/evidence/people.ts';
import { isRoleAddress } from '../src/core/entities/duplicates.ts';
import { sameTransliteration, transliterationNamesMatch } from '../src/core/entities/name-variants.ts';
import { applyAutoLinks, planAutoLinks } from '../src/core/entities/evidence/auto.ts';
import { recordDecisions } from '../src/core/entities/identity-decisions.ts';

let home: string;
let engine: BrainEngine;
beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-dedupe-auto-'));
  engine = await connectTemplateBrain(join(home, 'database'));
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  for (const s of ['people-b', 'people-c']) await engine.executeRaw(`INSERT INTO sources(id,name) VALUES('${s}','${s}') ON CONFLICT DO NOTHING`);
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

const person = (slug: string, title: string, frontmatter: Record<string, unknown> = {}, sourceId = 'default') =>
  engine.putPage(slug, { type: 'person', title, compiled_truth: `${title} notes.`, timeline: '', frontmatter } as never, { sourceId } as never);
async function dedupe(args: string[]): Promise<string> {
  const lines: string[] = [];
  const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
  try { await runDedupe(engine, args); } finally { spy.mockRestore(); }
  return lines.join('\n');
}
const withTitle = (pairs: ClassifiedPair[], title: string) => pairs.filter(p => p.members.some(m => m.title === title));
const one = (pairs: ClassifiedPair[], title: string) => { const found = withTitle(pairs, title); expect(found.length).toBe(1); return found[0]!; };
const identities = async () => engine.executeRaw<{ slug: string; source_id: string; entity_id: string }>(
  'SELECT p.slug, ei.source_id, ei.entity_id FROM entity_identities ei JOIN pages p ON p.id = ei.page_id ORDER BY p.slug, ei.source_id');
const doctorLine = async () => {
  const ctx = { engine, orphanRatioSourceId: undefined, progress: { heartbeat() {} } } as unknown as DoctorContext;
  const [c] = await dedupeAutoLinksEntry.run(ctx) as Array<{ name: string; status: string; message: string; details: { links: number } }>;
  return c!;
};

describe('candidates after the labelled sample', () => {
  test('a page and its mirror copy are no pair, and a third page pairs with one copy only', async () => {
    await person('people/amy-example', 'Amy Example', { email: 'amy@example.invalid', company: 'Acme Example' });
    await person('people/amy-example', 'Amy Example', { email: 'amy@example.invalid' }, 'people-b');
    await person('contacts/amy-example', 'Amy Example', {}, 'people-c');
    const { report, pairs } = await classifyPairs(engine);
    const amy = one(pairs, 'Amy Example');
    expect(amy.members.map(m => m.source_id).sort()).toEqual(['default', 'people-c']);
    expect(amy.base).toBe('C5');
    expect(report.skipped.copies).toBe(2);
  });

  test('pages under one slug in two sources that disagree stay a pair', async () => {
    await person('people/bea-example', 'Bea Example', { company: 'Acme Example' });
    await person('people/bea-example', 'Bea Example', { company: 'Beta Example' }, 'people-b');
    expect(one((await classifyPairs(engine)).pairs, 'Bea Example').base).toBe('C5');
  });

  test('an id that a page with another name also holds proves nothing; an id only one name holds still does', async () => {
    await person('people/cleo-example', 'Cleo Example', { linkedin: 'in/cleo-co' });
    await person('contacts/cleo-example', 'Cleo Example', { linkedin: 'https://linkedin.com/in/cleo-co' }, 'people-b');
    await person('people/dev-cofounder', 'Dev Cofounder', { linkedin: 'in/cleo-co' });
    await person('people/finn-example', 'Finn Example', { github: 'finn-ex' });
    await person('contacts/finn-example', 'Finn Example', { github: 'https://github.com/finn-ex' }, 'people-b');
    const { pairs } = await classifyPairs(engine);
    const cleo = withTitle(pairs, 'Cleo Example').find(p => p.members.every(m => m.title === 'Cleo Example'))!;
    expect(cleo).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(cleo.why).toContain('shared linkedin also on a page with another name');
    expect(one(pairs, 'Finn Example')).toMatchObject({ base: 'C3', verdict: 'link' });
  });

  test('a page whose title is a room, a team, a mailbox or a business never links', async () => {
    await person('people/example-team-room', 'Example Team Room', { email: 'room@example.invalid' });
    await person('contacts/example-team-room', 'Example Team Room', { email: 'room@example.invalid' }, 'people-b');
    expect(one((await classifyPairs(engine)).pairs, 'Example Team Room')).toMatchObject({ base: 'C1', verdict: 'wait', reason: 'not a person page', hold: 'not_a_person' });
    for (const t of ['Example Partners', 'Room 7', 'Acme Example Construction', 'Acme Example Inc', 'acmeclientservice']) expect(readsAsNonPerson(t)).toBe(true);
    for (const t of ['Alice Example', 'Steamboat', 'Teamore Example', 'Grace Fundy']) expect(readsAsNonPerson(t)).toBe(false);
  });

  test('a family office, family friends or someone else\'s relative is no hold on linking, but still kept from web search', async () => {
    const link = (k: Record<string, unknown>) => sensitivityOf(k, new Date('2026-11-25'), 'link');
    expect(link({ tags: ['Family Office'] })).toBeNull();
    expect(sensitivityOf({ tags: ['Family Office'] })).toBe('family');
    expect(link({ groups: ['Family friends'] })).toBeNull();
    expect(link({ relationship: 'wife of a colleague' })).toBeNull();
    expect(link({ relationship: 'school parent' })).toBeNull();
    expect(link({ relationship: "a friend's son" })).toBeNull();
    expect(sensitivityOf({ relationship: 'school parent' })).toBe('family');
    expect(link({ relationship: 'my sister' })).toBe('family');
    expect(link({ tags: ['Close Family'] })).toBe('family');
    expect(link({ family: true })).toBe('family');
    expect(link({ birth_year: 2015 })).toBe('minor');
    for (const r of ['wife of 12 years', 'mother of my kids', "my wife's sister", 'brother (friends with Bob)', 'daughter, goes to Example school', 'son-in-law']) {
      expect([r, link({ relationship: r })]).toEqual([r, 'family']);
    }
    expect(sensitivityOf({ relationship: 'son-in-law' })).toBe('family');
    expect(link({ relationship: ['spouse', 'sister of a colleague'] })).toBe('family');
    expect(link({ relationship: 'sister', relation: 'wife of Bob' })).toBe('family');
    for (const r of ['mother of Emma', 'husband of ten years', 'wife of many years', 'mother of the kids']) {
      expect([r, link({ relationship: r })]).toEqual([r, 'family']);
    }
    expect(link({ tags: ['friends-and-family'] })).toBe('family');
    const at = new Date('2026-11-25');
    expect(sensitivityOf({ birthdate: '2008-12-31' }, at, 'link')).toBe('minor');
    expect(sensitivityOf({ birthdate: new Date('2010-05-01') }, at, 'link')).toBe('minor');
    expect(sensitivityOf({ birth_year: 2008 }, at, 'link')).toBe('minor');
    expect(sensitivityOf({ birthdate: '2008-01-01' }, at, 'link')).toBeNull();
    expect(sensitivityOf({ birth_year: 2007 }, at, 'link')).toBeNull();
    await person('people/gus-example', 'Gus Example', { email: 'gus@example.invalid', tags: ['family-office'] });
    await person('contacts/gus-example', 'Gus Example', { email: 'gus@example.invalid' }, 'people-b');
    await person('people/hope-example', 'Hope Example', { email: 'hope@example.invalid', relationship: 'sister' });
    await person('contacts/hope-example', 'Hope Example', { email: 'hope@example.invalid' }, 'people-b');
    const { pairs } = await classifyPairs(engine);
    expect(one(pairs, 'Gus Example')).toMatchObject({ base: 'C1', verdict: 'link' });
    expect(one(pairs, 'Hope Example')).toMatchObject({ base: 'C1', verdict: 'wait', reason: 'family or minor page', hold: 'family' });
  });
});

describe('gbrain dedupe auto', () => {
  let linked = '';
  test('preview links C2 pairs only and changes nothing; a family page and a page in two pairs are left out', async () => {
    await person('people/hal-example', 'Hal Example', { phone: '+1 555-555-0201' });
    await person('contacts/hal-card', 'halcard', { phones: ['(555) 555-0201'] }, 'people-c');
    await person('people/ivo-example', 'Ivo Example', { phone: '+1 555-555-0202', tags: ['Family'] });
    await person('contacts/ivo-card', 'Ivan Card', { phone: '+1 555-555-0202' }, 'people-c');
    await person('people/jo-example', 'Jo Example', { phones: ['+1 555-555-0203', '+1 555-555-0204'] });
    await person('contacts/jo-one', 'jayone', { phone: '+1 555-555-0203' }, 'people-b');
    await person('contacts/jo-two', 'jaytwo', { phone: '+1 555-555-0204' }, 'people-c');
    const before = await identities();
    const plan = JSON.parse(await dedupe(['auto', '--json']));
    expect(plan).toMatchObject({ mode: 'preview', switches: { C2: 'on' } });
    expect(plan.links.map((l: any) => l.members.map((m: any) => m.slug).sort())).toEqual([['contacts/hal-card', 'people/hal-example']]);
    expect(plan.links[0]).toMatchObject({ class: 'C2', canonical: { source_id: 'default', slug: 'people/hal-example' } });
    expect(plan.set_aside.map((s: any) => s.reason)).toEqual(['shared_member', 'shared_member']);
    expect(await identities()).toEqual(before);
    expect((await engine.listIdentityDecisions()).decisions).toHaveLength(0);
  });

  test('--apply records one undoable decision per pair, links the pages, and a second run finds nothing new', async () => {
    const text = await dedupe(['auto', '--apply']);
    const decisions = (await engine.listIdentityDecisions()).decisions;
    expect(decisions).toHaveLength(1);
    linked = decisions[0]!.decision_id;
    expect(decisions[0]).toMatchObject({ verdict: 'same', decided_by: 'dedupe:auto:C2', entity_id: `person-${linked}` });
    expect(text).toContain(`undo: gbrain dedupe undo ${linked}`);
    expect((await identities()).filter(r => r.entity_id === `person-${linked}`).map(r => r.slug).sort()).toEqual(['contacts/hal-card', 'people/hal-example']);
    expect(JSON.parse(await dedupe(['auto', '--json'])).links).toEqual([]);
  });

  test('the doctor line and the weekly sample read the recorded links', async () => {
    const line = await doctorLine();
    expect(line).toMatchObject({ name: 'dedupe_auto_links', status: 'ok', details: { links: 1 } });
    expect(line.message).toContain(`C2 1 (a wrong one for good: gbrain dedupe reject <identity id>; undo: gbrain dedupe undo ${linked}; all of them: gbrain dedupe auto --off C2)`);
    expect(await dedupe(['sample', '--class', 'C2', '--since', '7d'])).toContain(`keep it apart for good: gbrain dedupe reject person-${linked}`);
    const sample = JSON.parse(await dedupe(['sample', '--class', 'C2', '--since', '7d', '--json']));
    expect(sample).toMatchObject({ class: 'C2', total: 1, n: 20 });
    expect(sample.links[0].decision).toBe(linked);
    const err = spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await dedupe(['sample', '--class', 'C5', '--since', '7d', '--json'])).toBe('');
      expect(String(err.mock.calls[0]?.[0])).toContain('with --since, pass --class with one of the automatic classes: C2');
    } finally { err.mockRestore(); setCliExitVerdict(0); }
  });

  test('undo unlinks and a later run links again; reject keeps the pair apart for good', async () => {
    await dedupe(['undo', linked]);
    expect((await identities()).some(r => r.entity_id === `person-${linked}`)).toBe(false);
    await dedupe(['auto', '--apply']);
    expect((await identities()).filter(r => r.entity_id === `person-${linked}`)).toHaveLength(2);
    await dedupe(['reject', `person-${linked}`]);
    expect((await identities()).some(r => r.entity_id === `person-${linked}`)).toBe(false);
    expect(JSON.parse(await dedupe(['auto', '--json'])).links).toEqual([]);
  });

  test('--off removes every link of the class and stops it; --on starts it again', async () => {
    await person('people/kai-example', 'Kai Example', { email: 'kai@example.invalid' });
    await person('contacts/kai-card', 'kaiwork', { email: 'kai@example.invalid' }, 'people-c');
    await dedupe(['auto', '--apply']);
    const kai = (await engine.listIdentityDecisions()).decisions.find(d => d.decided_by === 'dedupe:auto:C2' && d.verdict === 'same')!;
    expect(kai.members.map(m => m.slug).sort()).toEqual(['contacts/kai-card', 'people/kai-example']);
    const off = JSON.parse(await dedupe(['auto', '--off', 'c2', '--json']));
    expect(off).toEqual({ class: 'C2', switch: 'off', removed: [kai.decision_id] });
    expect((await identities()).some(r => r.slug === 'people/kai-example')).toBe(false);
    expect(JSON.parse(await dedupe(['auto', '--json']))).toMatchObject({ switches: { C2: 'off' }, links: [] });
    await dedupe(['auto', '--on', 'C2']);
    expect(JSON.parse(await dedupe(['auto', '--apply', '--json'])).links).toHaveLength(1);
  });

  test('a page in two pairs is set aside whatever --source a run names, and a page already in a group takes no new page', async () => {
    await person('people/max-example', 'Max Example', { phone: '+1 555-555-0301', email: 'max@example.invalid' });
    await person('contacts/max-b', 'mo.other', { phone: '+1 555-555-0301' }, 'people-b');
    await person('contacts/max-c', 'zedother', { email: 'max@example.invalid' }, 'people-c');
    const scoped = JSON.parse(await dedupe(['auto', '--source', 'people-b', '--apply', '--json']));
    expect(scoped.links).toEqual([]);
    expect(scoped.set_aside).toContainEqual(expect.objectContaining({ reason: 'shared_member', members: [{ source_id: 'default', slug: 'people/max-example' }, { source_id: 'people-b', slug: 'contacts/max-b' }] }));
    await person('people/nia-example', 'Nia Example', { phone: '+1 555-555-0302', email: 'nia@example.invalid' });
    await person('contacts/nia-b', 'nellb', { phone: '+1 555-555-0302' }, 'people-b');
    expect(JSON.parse(await dedupe(['auto', '--apply', '--json'])).links.map((l: any) => l.members.map((m: any) => m.slug).sort())).toEqual([['contacts/nia-b', 'people/nia-example']]);
    await person('contacts/nia-c', 'norac', { email: 'nia@example.invalid' }, 'people-c');
    const later = JSON.parse(await dedupe(['auto', '--apply', '--json']));
    expect(later.links).toEqual([]);
    expect(later.set_aside).toContainEqual(expect.objectContaining({ reason: 'in_group', members: [{ source_id: 'default', slug: 'people/nia-example' }, { source_id: 'people-c', slug: 'contacts/nia-c' }] }));
    expect((await identities()).some(r => r.slug === 'contacts/nia-c')).toBe(false);
  });

  test('two full names that disagree, a restricted page, and a contact matching two pages under one slug that are not copies are held', async () => {
    await person('people/rex-example', 'Rex Example', { email: 'rex@example.invalid' });
    await person('contacts/rex-card', 'Rita Sample', { email: 'rex@example.invalid' }, 'people-c');
    await person('people/sol-example', 'Sol Example', { email: 'sol@example.invalid', readable_by: ['alice-example'] });
    await person('contacts/sol-card', 'solcard', { email: 'sol@example.invalid' }, 'people-c');
    await person('people/pat-example', 'Pat Example', { email: 'pat.one@example.invalid' });
    await person('people/pat-example', 'Pat Example', { email: 'pat.two@example.invalid' }, 'people-b');
    await person('people/pat-example', 'Pat Example', {}, 'people-c');
    await person('contacts/pat-card', 'patcard', { emails: ['pat.one@example.invalid', 'pat.two@example.invalid'] }, 'people-c');
    const { pairs } = await classifyPairs(engine);
    expect(one(pairs, 'Rex Example')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Sol Example')).toMatchObject({ base: 'C2', hold: 'restricted' });
    expect(withTitle(pairs, 'patcard').map(p => p.members.map(m => m.source_id).sort().join('+')).sort()).toEqual(['default+people-c', 'people-b+people-c']);
    const plan = JSON.parse(await dedupe(['auto', '--json']));
    const slugs = plan.links.flatMap((l: any) => l.members.map((m: any) => m.slug));
    for (const s of ['people/rex-example', 'people/sol-example', 'contacts/pat-card']) expect([s, slugs.includes(s)]).toEqual([s, false]);
    expect(plan.set_aside.filter((s: any) => s.members.some((m: any) => m.slug === 'contacts/pat-card')).map((s: any) => s.reason)).toEqual(['shared_member', 'shared_member']);
  });
});

describe('the notes ruled on #10300', () => {
  test('a plan gone stale does not write over a reject or --off that landed after it', async () => {
    await person('people/uma-example', 'Uma Example', { email: 'uma@example.invalid' });
    await person('contacts/uma-card', 'umacard', { email: 'uma@example.invalid' }, 'people-c');
    await person('people/vic-example', 'Vic Example', { email: 'vic@example.invalid' });
    await person('contacts/vic-card', 'viccard', { email: 'vic@example.invalid' }, 'people-c');
    const plan = await planAutoLinks(engine);
    const uma = plan.links.find(l => l.members.some(m => m.slug === 'people/uma-example'))!;
    const vic = plan.links.find(l => l.members.some(m => m.slug === 'people/vic-example'))!;
    await recordDecisions(engine, [{ verdict: 'different', members: uma.members, group_id: null, entity_id: null, canonical: null, decided_by: 'owner' }], 'test: reject');
    const r = await applyAutoLinks(engine, plan);
    expect(r.changed).toContain(uma.decision);
    expect(r.linked).toContain(vic.decision);
    expect((await engine.listIdentityDecisions()).decisions.find(d => d.decision_id === uma.decision)).toMatchObject({ verdict: 'different', decided_by: 'owner' });
    await dedupe(['undo', vic.decision]);
    const again = await planAutoLinks(engine);
    await engine.setConfig('dedupe.auto.c2', 'off');
    const off = await applyAutoLinks(engine, again);
    expect(off.linked).toEqual([]);
    expect((await engine.listIdentityDecisions()).decisions.some(d => d.decision_id === vic.decision)).toBe(false);
    await engine.setConfig('dedupe.auto.c2', 'on');
  });

  test('a cross-source distinct_from and the rejection of a page that later changed slug keep a shared-email pair apart', async () => {
    await person('people/wes-example', 'Wes Example', { email: 'wes@example.invalid', distinct_from: ['contacts/wes-card'] });
    await person('contacts/wes-card', 'wescard', { email: 'wes@example.invalid' }, 'people-c');
    await person('people/xan-example', 'Xan Example', { email: 'xan@example.invalid', github: 'xan-example' });
    await person('contacts/xan-card', 'xancard', { email: 'xan@example.invalid', linkedin: 'https://www.linkedin.com/in/xan-example-card' }, 'people-c');
    const before = await classifyPairs(engine);
    expect(withTitle(before.pairs, 'Wes Example')).toEqual([]);
    expect(one(before.pairs, 'Xan Example').base).toBe('C2');
    const applied = JSON.parse(await dedupe(['auto', '--apply', '--json']));
    const xan = applied.links.find((l: any) => l.members.some((m: any) => m.slug === 'people/xan-example'));
    await dedupe(['reject', xan.entity_id]);
    expect((await engine.listIdentityDecisions()).decisions.find(d => d.decision_id === xan.decision)).toMatchObject({ verdict: 'different', decided_by: 'owner:corrects:dedupe:auto:C2' });
    expect(withTitle((await classifyPairs(engine)).pairs, 'Xan Example')).toEqual([]);
    await engine.executeRaw("UPDATE pages SET slug = 'contacts/xan-card-renamed' WHERE slug = 'contacts/xan-card' AND source_id = 'people-c'");
    expect(withTitle((await classifyPairs(engine)).pairs, 'Xan Example')).toEqual([]);
  });

  test('a phone extension is part of the number: two extensions of one switchboard are no pair, the same extension still is', async () => {
    expect(phoneHandle('+1 555-555-0400 x12', '1')).toBe('p:+15555550400;ext=12');
    expect(phoneHandle('(555) 555-0400 ext. 12', '1')).toBe('p:+15555550400;ext=12');
    expect(phoneHandle('+1 555-555-0400', '1')).toBe('p:+15555550400');
    expect(phoneHandle('+1 555-555-0400;ext=12', '1')).toBe('p:+15555550400;ext=12');
    await person('people/yara-example', 'Yara Example', { phone: '+1 555-555-0400 x12' });
    await person('contacts/zed-card', 'zedcard', { phone: '+1 555-555-0400 x34' }, 'people-c');
    await person('contacts/yara-card', 'yaracard', { phone: '(555) 555-0400 ext 12' }, 'people-b');
    const { pairs } = await classifyPairs(engine);
    expect(withTitle(pairs, 'zedcard')).toEqual([]);
    expect(one(pairs, 'yaracard')).toMatchObject({ base: 'C2' });
  });

  test('names that disagree link only when one is a handle: a title with a digit and a one-word given name are held', async () => {
    await person('people/abe-example', 'Abe Example', { email: 'abe@example.invalid' });
    await person('contacts/abe-card', 'Sarah', { email: 'abe@example.invalid' }, 'people-c');
    await person('people/bo-example', 'Bo Example', { email: 'bo@example.invalid' });
    await person('contacts/bo-card', 'bo2work', { email: 'bo@example.invalid' }, 'people-c');
    await person('people/cy-example', 'Cy Example', { email: 'cy@example.invalid' });
    await person('contacts/cy-card', 'cyworks', { email: 'cy@example.invalid' }, 'people-c');
    const { pairs } = await classifyPairs(engine);
    expect(one(pairs, 'Sarah')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'bo2work')).toMatchObject({ hold: 'names_disagree' });
    expect(one(pairs, 'cyworks').hold).toBeUndefined();
  });

  test('a copy with no email does not stand in for two pages that are not copies of each other', async () => {
    await person('people/dot-example', 'Dot Example', { phone: '+1 555-555-0500' });
    await person('people/dot-example', 'Dot Example', { email: 'dot.one@example.invalid', phone: '+1 555-555-0500' }, 'people-b');
    await person('people/dot-example', 'Dot Example', { email: 'dot.two@example.invalid', phone: '+1 555-555-0500' }, 'people-c');
    await person('contacts/dot-card', 'dotcard', { emails: ['dot.one@example.invalid', 'dot.two@example.invalid'], phone: '+1 555-555-0500' }, 'people-c');
    const { pairs } = await classifyPairs(engine);
    expect(withTitle(pairs, 'dotcard').map(p => p.members.map(m => m.source_id).sort().join('+')).sort()).toEqual(['default+people-c', 'people-b+people-c', 'people-c+people-c']);
  });

  test('a founder, an investor, a client or a boss can be the owner, so their relatives are the owner\'s family', () => {
    const link = (relationship: string) => sensitivityOf({ relationship }, new Date('2026-11-25'), 'link');
    for (const r of ['wife of the founder', 'son of an investor', "the client's daughter", 'husband of the boss']) expect([r, link(r)]).toEqual([r, 'family']);
    expect(link('wife of a colleague')).toBeNull();
  });
});

describe('person dedupe auto integrity (GST-4595)', () => {
  let isoHome: string;
  let isoEngine: BrainEngine;
  beforeAll(async () => {
    isoHome = mkdtempSync(join(tmpdir(), 'gbrain-dedupe-gst4595-'));
    isoEngine = await connectTemplateBrain(join(isoHome, 'database'));
    await isoEngine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    for (const s of ['work', 'home']) await isoEngine.executeRaw(`INSERT INTO sources(id,name) VALUES('${s}','${s}') ON CONFLICT DO NOTHING`);
  }, 120_000);
  afterAll(async () => { await isoEngine.disconnect(); rmSync(isoHome, { recursive: true, force: true }); });

  const addPerson = (slug: string, title: string, frontmatter: Record<string, unknown>, sourceId: string, body?: string) =>
    isoEngine.putPage(slug, { type: 'person', title, compiled_truth: body ?? `${title} is a contact.`, timeline: '', frontmatter } as never, { sourceId } as never);
  async function runIsoDedupe(args: string[]): Promise<string> {
    const lines: string[] = [];
    const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    try { await runDedupe(isoEngine, args); } finally { spy.mockRestore(); setCliExitVerdict(0); }
    return lines.join('\n');
  }

  test('C2 links transliteration and explicit former-name duplicates while holding assistant lookalikes and role mailboxes', async () => {
    // Valid C2: transliterated given names with exclusive email (including one also sharing LinkedIn)
    await addPerson('people/aleksandr-ulloa', 'Aleksandr Ulloa', { email: 'alexander.ulloa@ionic-example.invalid' }, 'work');
    await addPerson('people/alexander-ulloa', 'Alexander Ulloa', { email: 'alexander.ulloa@ionic-example.invalid' }, 'home');
    await addPerson('people/ksenia-ibsen', 'Ksenia Ibsen', { email: 'xenia.ibsen@ionic-example.invalid', linkedin: 'https://linkedin.com/in/ksenia-ibsen-ex' }, 'work');
    await addPerson('people/xenia-ibsen', 'Xenia Ibsen', { email: 'xenia.ibsen@ionic-example.invalid', linkedin: 'https://linkedin.com/in/ksenia-ibsen-ex' }, 'home');

    // Valid C2: married/former name with exclusive email + explicit former-name marker (body and frontmatter)
    await addPerson('people/iris-yilmaz', 'Iris Yilmaz', { email: 'iris.yilmaz50@mail.invalid' }, 'home');
    await addPerson('people/iris-mabry', 'Iris Mabry', { email: 'iris.yilmaz50@mail.invalid' }, 'work', 'Iris Mabry (née Yilmaz) is a contact.');
    await addPerson('people/nadia-feld', 'Nadia Feld', { email: 'nadia.feld22@mail.invalid' }, 'home');
    await addPerson('people/nadia-strand', 'Nadia Strand', { email: 'nadia.feld22@mail.invalid', maiden_name: 'Feld' }, 'work');

    // Unsafe C2 lookalikes: assistant email collisions sharing given name OR surname must stay held
    await addPerson('people/mateo-kowal', 'Mateo Kowal', { email: 'mateo.brandt@lumen-example.invalid', github: 'mateokowal-ex' }, 'work', 'Mateo Kowal: book meetings through the assistant.');
    await addPerson('people/mateo-brandt', 'Mateo Brandt', { email: 'mateo.brandt@lumen-example.invalid' }, 'home', 'Mateo Brandt is an executive assistant.');
    await addPerson('people/idris-nakata', 'Idris Nakata', { email: 'yara.nakata@drift-example.invalid' }, 'work', 'Idris Nakata: book meetings through the assistant.');
    await addPerson('people/yara-nakata', 'Yara Nakata', { email: 'yara.nakata@drift-example.invalid' }, 'home', 'Yara Nakata is an executive assistant.');

    // Digit-suffixed shared mailbox must route to C6 (role address), never C2
    await addPerson('people/samir-lorne', 'Samir Lorne', { email: 'support42@meridian-example.invalid' }, 'work');
    await addPerson('people/noor-galloway', 'Noor Galloway', { emails: ['support42@meridian-example.invalid', 'noor.galloway@mail.invalid'] }, 'home');

    const { pairs } = await classifyPairs(isoEngine);
    expect(one(pairs, 'Aleksandr Ulloa')).toMatchObject({ base: 'C2' });
    expect(one(pairs, 'Aleksandr Ulloa').hold).toBeUndefined();
    expect(one(pairs, 'Ksenia Ibsen')).toMatchObject({ base: 'C2' });
    expect(one(pairs, 'Ksenia Ibsen').hold).toBeUndefined();
    expect(one(pairs, 'Iris Yilmaz')).toMatchObject({ base: 'C2' });
    expect(one(pairs, 'Iris Yilmaz').hold).toBeUndefined();
    expect(one(pairs, 'Nadia Feld')).toMatchObject({ base: 'C2' });
    expect(one(pairs, 'Nadia Feld').hold).toBeUndefined();

    expect(one(pairs, 'Mateo Kowal')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Idris Nakata')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Samir Lorne')).toMatchObject({ base: 'C6', verdict: 'wait' });

    const applied = JSON.parse(await runIsoDedupe(['auto', '--apply', '--json']));
    expect(applied.linked).toHaveLength(4);
    const linkedRows = await isoEngine.executeRaw<{ slug: string; entity_id: string }>(
      'SELECT p.slug, ei.entity_id FROM entity_identities ei JOIN pages p ON p.id = ei.page_id ORDER BY p.slug');
    const linkedSlugs = linkedRows.map(r => r.slug);
    for (const s of ['people/aleksandr-ulloa', 'people/alexander-ulloa', 'people/ksenia-ibsen', 'people/xenia-ibsen',
      'people/iris-yilmaz', 'people/iris-mabry', 'people/nadia-feld', 'people/nadia-strand']) {
      expect(linkedSlugs).toContain(s);
    }
    for (const s of ['people/mateo-kowal', 'people/mateo-brandt', 'people/idris-nakata', 'people/yara-nakata', 'people/samir-lorne', 'people/noor-galloway']) {
      expect(linkedSlugs).not.toContain(s);
    }
  });

  test('C7 never collapses tokenized role/family aliases, disjoint corporate aliases, or shared org GitHub accounts, while keeping true C7 collapses', async () => {
    // False-merge shape 1: same-source namesakes sharing tokenized team email (diff-transitive-chain)
    await addPerson('people/mira-orsini', 'Mira Orsini', { emails: ['mira.orsini@cobalt-example.invalid', 'team-orsini223@cobalt-example.invalid'] }, 'work');
    await addPerson('people/mira-orsini-2', 'Mira Orsini', { emails: ['mira.orsini2@cobalt-example.invalid', 'team-orsini223@cobalt-example.invalid'] }, 'work');

    // False-merge shape 2: same-source namesakes sharing tokenized family email
    await addPerson('people/kenji-sato', 'Kenji Sato', { emails: ['sato.family14@mail.invalid'] }, 'work');
    await addPerson('people/kenji-sato-2', 'Kenji Sato', { emails: ['kenji.sato@cobalt-example.invalid', 'sato.family14@mail.invalid'] }, 'work');

    // False-merge shape 3: off-list corporate alias alongside distinct personal emails at the same corporate domain
    await addPerson('people/maya-prior', 'Maya Prior', { emails: ['maya.prior@juniper-example.invalid', 'bluebirds161@juniper-example.invalid'] }, 'work');
    await addPerson('people/maya-prior-2', 'Maya Prior', { emails: ['maya.prior2@juniper-example.invalid', 'bluebirds161@juniper-example.invalid'] }, 'work');

    // False-merge shape 4: shared organization/release GitHub handles (with and without cross-source mirror copy)
    await addPerson('people/samir-varga', 'Samir Varga', { github: 'releases-fathom-example-01' }, 'work');
    await addPerson('people/samir-varga', 'Samir Varga', { github: 'releases-fathom-example-01' }, 'home');
    await addPerson('people/samir-varga-2', 'Samir Varga', { github: 'releases-fathom-example-01' }, 'work');
    await addPerson('people/iris-okafor', 'Iris Okafor', { github: 'engineering-harbor-example-02' }, 'work');
    await addPerson('people/iris-okafor', 'Iris Okafor', { github: 'engineering-harbor-example-02' }, 'home');
    await addPerson('people/iris-okafor-2', 'Iris Okafor', { github: 'engineering-harbor-example-02' }, 'work');

    // True C7 duplicates that MUST still collapse: normal same-source duplicate + person whose surname is a role word
    await addPerson('people/mira-halloran', 'Mira Halloran', { email: 'mira.halloran@juniper-example.invalid' }, 'work');
    await addPerson('people/mira-halloran-2', 'Mira Halloran', { email: 'mira.halloran@juniper-example.invalid' }, 'work');
    await addPerson('people/alice-press', 'Alice Press', { email: 'alice.press@acme-example.invalid' }, 'work');
    await addPerson('people/alice-press-2', 'Alice Press', { email: 'alice.press@acme-example.invalid' }, 'work');

    const { pairs } = await classifyPairs(isoEngine);
    expect(one(pairs, 'Mira Orsini')).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(one(pairs, 'Kenji Sato')).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(one(pairs, 'Maya Prior')).toMatchObject({ base: 'C6', verdict: 'wait' });
    const samir = withTitle(pairs, 'Samir Varga');
    expect(samir.length).toBeGreaterThan(0);
    for (const p of samir) expect(p).toMatchObject({ base: 'C6', verdict: 'wait' });
    const iris = withTitle(pairs, 'Iris Okafor');
    expect(iris.length).toBeGreaterThan(0);
    for (const p of iris) expect(p).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(one(pairs, 'Mira Halloran')).toMatchObject({ base: 'C7' });
    expect(one(pairs, 'Alice Press')).toMatchObject({ base: 'C7' });

    const plan = JSON.parse(await runIsoDedupe(['auto', '--json']));
    expect(plan.collapses.map((c: any) => c.canonical).sort()).toEqual(['people/alice-press', 'people/mira-halloran']);
  });

  test('transliteration, role-email and org-github guards separate true variants from false collisions', () => {
    for (const [a, b] of [['Aleksandr', 'Alexander'], ['Dmitri', 'Dmitry'], ['Ksenia', 'Xenia'], ['Yuliya', 'Julia'],
      ['Mohammed', 'Muhammad'], ['Yusuf', 'Youssef'], ['Fyodor', 'Fedor'], ['Mikhail', 'Michail'], ['Viktoriya', 'Victoria']]) {
      expect([a, b, sameTransliteration(a, b)]).toEqual([a, b, true]);
      expect(transliterationNamesMatch(`${a} Example`, `${b} Example`)).toBe(true);
    }
    for (const [a, b] of [['Maria', 'Mario'], ['Daniel', 'Danielle'], ['Alex', 'Alexa'], ['Jon', 'John'],
      ['Kate', 'Katie'], ['Idris', 'Yara'], ['Rex', 'Rita'], ['Maya', 'Mira'], ['Eva', 'Ava'],
      ['Terry', 'Terri'], ['Jerry', 'Jeri'], ['Danny', 'Dani'], ['Tony', 'Toni'], ['Bobby', 'Bobbi'],
      ['Jody', 'Jodi'], ['Ricky', 'Ricki'], ['Mari', 'Mary'], ['Nikki', 'Nicky']]) {
      expect([a, b, sameTransliteration(a, b)]).toEqual([a, b, false]);
      expect(transliterationNamesMatch(`${a} Example`, `${b} Example`)).toBe(false);
    }
    expect(transliterationNamesMatch('Mira Pool', 'Mira Poll')).toBe(false);
    expect(sameTransliteration('小May', '阿May')).toBe(false);
    expect(transliterationNamesMatch('小May Chen', '阿May Chen')).toBe(false);
    expect(transliterationNamesMatch('Aleksandr Example Sr.', 'Alexander Example Jr.')).toBe(false);
    expect(transliterationNamesMatch('Aleksandr Example II', 'Alexander Example III')).toBe(false);
    expect(transliterationNamesMatch('Aleksandr Example Jr.', 'Alexander Example Jr.')).toBe(true);
    expect(isRoleAddress('support42@acme-example.invalid')).toBe(true);
    expect(isRoleAddress('team-orsini223@cobalt-example.invalid', ['Mira Orsini'])).toBe(true);
    expect(isRoleAddress('sato.family14@mail.invalid', ['Kenji Sato'])).toBe(true);
    expect(isRoleAddress('no-reply@acme-example.invalid')).toBe(true);
    expect(isRoleAddress('alice.press@acme-example.invalid', ['Alice Press'])).toBe(false);
    expect(isSharedOrgGithubHandle('releases-fathom-example-01', ['Samir Varga'])).toBe(true);
    expect(isSharedOrgGithubHandle('engineering-harbor-example-02', ['Iris Okafor'])).toBe(true);
    expect(isSharedOrgGithubHandle('acme-example-bot', ['Alice Example'])).toBe(true);
    expect(isSharedOrgGithubHandle('acme-release-west', ['Alice Example'])).toBe(true);
    expect(isSharedOrgGithubHandle('finn-example', ['Finn Example'])).toBe(false);
  });

  test('review regression guards: gendered pairs, surname lookalikes, false former-name prose, mixed/org IDs, mailbox contradictions, and 3-source C3 links', async () => {
    // 1. Gendered given-name pairs & distinct surnames must stay held on C2
    await addPerson('people/terry-smith', 'Terry Smith', { email: 'thesmiths@mail.invalid' }, 'work');
    await addPerson('people/terri-smith', 'Terri Smith', { email: 'thesmiths@mail.invalid' }, 'home');
    await addPerson('people/danny-ortiz', 'Danny Ortiz', { email: 'ortizhouse@mail.invalid' }, 'work');
    await addPerson('people/dani-ortiz', 'Dani Ortiz', { email: 'ortizhouse@mail.invalid' }, 'home');
    await addPerson('people/mira-pool', 'Mira Pool', { phone: '+1 415 555 0177' }, 'work');
    await addPerson('people/mira-poll', 'Mira Poll', { phone: '+1 415 555 0177' }, 'home');

    // 2. Given-name-only alias must NOT clear former-name hold; ambiguous prose about employers, places, venues or relatives must stay held
    await addPerson('people/iris-lane', 'Iris Lane', { email: 'ilane77@mail.invalid', aliases: ['Iris'] }, 'work', 'Her mother, née Stone, ran the office.');
    await addPerson('people/iris-stone', 'Iris Stone', { email: 'ilane77@mail.invalid' }, 'home');
    await addPerson('people/jane-doe-emp', 'Jane Doe', { email: 'jdoe77@mail.invalid' }, 'work', 'Jane Doe, formerly worked at Smith Corp.');
    await addPerson('people/jane-smith-emp', 'Jane Smith', { email: 'jdoe77@mail.invalid' }, 'home');
    await addPerson('people/maria-lopez-emp', 'Maria Lopez', { email: 'mlopez77@mail.invalid' }, 'work', 'Maria Lopez, formerly at Garcia.');
    await addPerson('people/maria-garcia-emp', 'Maria Garcia', { email: 'mlopez77@mail.invalid' }, 'home');
    await addPerson('people/claire-bell', 'Claire Bell', { email: 'cbell77@mail.invalid' }, 'work', 'Claire Bell (born in Jackson, Mississippi) gave her maiden speech at Jackson Hall.');
    await addPerson('people/claire-jackson', 'Claire Jackson', { email: 'cbell77@mail.invalid' }, 'home');
    // Third-person née in lead paragraph must NOT clear subject's hold (p2/outside-voice#1)
    await addPerson('people/mira-lane-tp', 'Mira Lane', { phone: '+1 415 555 0181' }, 'work', 'Met Dana Bell (née Stone) at the summit.');
    await addPerson('people/mira-stone-tp', 'Mira Stone', { phone: '+1 415 555 0181' }, 'home');
    // Same-surname third-person née must NOT clear subject's hold (p3/outside-voice#4)
    await addPerson('people/alice-marlow-tp', 'Alice Marlow', { phone: '+1 415 555 0184' }, 'work', 'The interview was with Robin Marlow (née Vega).');
    await addPerson('people/alice-vega-tp', 'Alice Vega', { phone: '+1 415 555 0184' }, 'home');
    // Conflicting generational suffixes must keep transliteration pair held (p3/outside-voice#5)
    await addPerson('people/aleksandr-sr', 'Aleksandr Orlov Sr.', { phone: '+1 415 555 0185' }, 'work');
    await addPerson('people/alexander-jr', 'Alexander Orlov Jr.', { phone: '+1 415 555 0185' }, 'home');
    // Middle name inside former_name must NOT match candidate surname (p2/outside-voice#2)
    await addPerson('people/jane-reed-mid', 'Jane Reed', { phone: '+1 415 555 0182', former_name: 'Jane Morgan Blake' }, 'work');
    await addPerson('people/jane-morgan-mid', 'Jane Morgan', { phone: '+1 415 555 0182' }, 'home');
    // Mixed-script distinct given names must NOT fold via non-ASCII stripping (p2/outside-voice#7)
    await addPerson('people/xiaomay-chen', '小May Chen', { phone: '+1 415 555 0183' }, 'work');
    await addPerson('people/amay-chen', '阿May Chen', { phone: '+1 415 555 0183' }, 'home');

    // 3. True former-name prose without parentheses (e.g. "née Yilmaz is a contact.") and "(formerly Yilmaz)" MUST clear the hold
    await addPerson('people/elena-kors', 'Elena Kors', { email: 'ekors88@mail.invalid' }, 'work', 'Elena Kors née Lind is a contact.');
    await addPerson('people/elena-lind', 'Elena Lind', { email: 'ekors88@mail.invalid' }, 'home');
    await addPerson('people/tessa-marlow', 'Tessa Marlow', { email: 'tmarlow88@mail.invalid' }, 'work', 'Tessa Marlow (formerly Vance) leads design.');
    await addPerson('people/tessa-vance', 'Tessa Vance', { email: 'tmarlow88@mail.invalid' }, 'home');

    // 4. Interior org GitHub token, mixed disqualified GitHub IDs, company LinkedIn URL, and shared ID + disjoint corporate emails -> all C6
    await addPerson('people/owen-vale', 'Owen Vale', { github: 'acme-release-west' }, 'work');
    await addPerson('people/owen-vale-2', 'Owen Vale', { github: 'acme-release-west' }, 'work');

    await addPerson('people/liam-quinn', 'Liam Quinn', { github: ['acme-bot', 'shared-cofounder-gh'] }, 'work');
    await addPerson('people/liam-quinn-2', 'Liam Quinn', { github: ['acme-bot', 'shared-cofounder-gh'] }, 'work');
    await addPerson('people/zoe-cofounder', 'Zoe Cofounder', { github: 'shared-cofounder-gh' }, 'work');

    await addPerson('people/priya-nair', 'Priya Nair', { linkedin: 'https://www.linkedin.com/company/harbor-example' }, 'work');
    await addPerson('people/priya-nair-2', 'Priya Nair', { linkedin: 'https://www.linkedin.com/company/harbor-example' }, 'work');

    await addPerson('people/alex-harper', 'Alex Harper', {
      linkedin: 'https://www.linkedin.com/in/alex-harper-ex',
      emails: ['team-west@cobalt-example.invalid', 'alex.one@cobalt-example.invalid'],
    }, 'work');
    await addPerson('people/alex-harper-2', 'Alex Harper', {
      linkedin: 'https://www.linkedin.com/in/alex-harper-ex',
      emails: ['team-west@cobalt-example.invalid', 'alex.two@cobalt-example.invalid'],
    }, 'work');

    // 5. Same person across 3 sources under 3 distinct slugs sharing a personal LinkedIn profile MUST stay C3 (not demoted to C6)
    await isoEngine.executeRaw('INSERT INTO sources(id, name) VALUES($1, $1) ON CONFLICT DO NOTHING', ['crm']);
    await addPerson('people/nora-park', 'Nora Park', { linkedin: 'https://www.linkedin.com/in/nora-park-ex' }, 'work');
    await addPerson('contacts/n-park', 'Nora Park', { linkedin: 'https://www.linkedin.com/in/nora-park-ex' }, 'home');
    await addPerson('records/norapark', 'Nora Park', { linkedin: 'https://www.linkedin.com/in/nora-park-ex' }, 'crm');

    const { pairs } = await classifyPairs(isoEngine);
    expect(one(pairs, 'Terry Smith')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Danny Ortiz')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Mira Pool')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Iris Lane')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Jane Doe')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Maria Lopez')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Claire Bell')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Mira Lane')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Alice Marlow')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Aleksandr Orlov Sr.')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, 'Jane Reed')).toMatchObject({ base: 'C2', hold: 'names_disagree' });
    expect(one(pairs, '小May Chen')).toMatchObject({ base: 'C2', hold: 'names_disagree' });

    expect(one(pairs, 'Elena Kors')).toMatchObject({ base: 'C2' });
    expect(one(pairs, 'Elena Kors').hold).toBeUndefined();
    expect(one(pairs, 'Tessa Marlow')).toMatchObject({ base: 'C2' });
    expect(one(pairs, 'Tessa Marlow').hold).toBeUndefined();

    expect(one(pairs, 'Owen Vale')).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(withTitle(pairs, 'Liam Quinn').find(p => p.members.every(m => m.title === 'Liam Quinn'))).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(one(pairs, 'Priya Nair')).toMatchObject({ base: 'C6', verdict: 'wait' });
    expect(one(pairs, 'Alex Harper')).toMatchObject({ base: 'C6', verdict: 'wait' });

    const noraPairs = withTitle(pairs, 'Nora Park');
    expect(noraPairs).toHaveLength(3);
    for (const p of noraPairs) expect(p).toMatchObject({ base: 'C3', verdict: 'link' });
  });
});

