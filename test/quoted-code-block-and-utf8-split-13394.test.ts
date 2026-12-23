/**
 * #13394: Model replies that quote a fenced code block inside JSON strings and
 * UTF-8 streams split mid-character across pipe/socket reads.
 *
 * Clean-room tests using only pre-fix exports so every regression case fails
 * red before the fix and passes green after it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { LanguageModelV2CallOptions } from '@ai-sdk/provider';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseAtomsOutcome } from '../src/core/cycle/extract-atoms-parse.ts';
import { parseJudgeJson, runChronicleExtract } from '../src/core/chronicle/extract-events.ts';
import { parseLlmJson } from '../src/core/llm-json.ts';
import { ClaudeCliLanguageModel, claudeCliSpawnRetry } from '../src/core/ai/providers/claude-cli-language-model.ts';
import { IPC_UNAVAILABLE, resolveSocketPath, resolveViaIpc } from '../src/core/context/resolve-ipc.ts';
import type { PointerBlock } from '../src/core/context/retrieval-reflex.ts';
import type { ChatOpts, ChatResult } from '../src/core/ai/gateway.ts';
import { runPhaseWithStoredPageFixtures as runPhaseExtractAtoms } from './helpers/extract-atoms-page-fixtures.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';

const TICKS = '```';
const fence = (body: string, lang = 'json') => `${TICKS}${lang}\n${body}\n${TICKS}`;

const ATOM_ORDINARY_CODE = {
  title: 'Serialize writer access through one lock',
  atom_type: 'insight' as const,
  body: 'Concurrent hooks corrupt state unless one queue serializes writes.',
  source_quote: `Example:\n${TICKS}ts\nconst lock = acquire();\n${TICKS}`,
  lesson: 'Guard shared writes behind one lock.',
};

const ATOM_EMPTY_ARRAY_CODE = {
  title: 'Reset visited tracking per traversal',
  atom_type: 'insight' as const,
  body: 'Initializing a fresh visited array prevents stale cross-run skips.',
  source_quote: `Snippet:\n${TICKS}ts\nconst seen = [];\n${TICKS}`,
  lesson: 'Allocate per-run traversal state.',
};

const EVENT_EMPTY_ARRAY_CODE = {
  when: '2026-12-10T16:00:00Z',
  who: ['people/alice-example'],
  what: `Alice shipped the parser fix for ${TICKS}ts\nconst seen = [];\n${TICKS}`,
  kind: 'milestone' as const,
};

const EVENT_ORDINARY_CODE = {
  when: '2026-12-11T10:00:00Z',
  who: ['people/alice-example'],
  what: `Alice reviewed ${TICKS}sh\nbun test\n${TICKS} output`,
  kind: 'decision' as const,
};

describe('quoted code blocks in JSON replies (#13394)', () => {
  test('parseAtomsOutcome parses unfenced and fenced replies quoting ordinary code', () => {
    const raw = JSON.stringify([ATOM_ORDINARY_CODE]);
    for (const input of [raw, fence(raw), fence(raw, '')]) {
      const outcome = parseAtomsOutcome(input);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.atoms).toHaveLength(1);
        expect(outcome.atoms[0]!.title).toBe(ATOM_ORDINARY_CODE.title);
        expect(outcome.atoms[0]!.source_quote).toBe(ATOM_ORDINARY_CODE.source_quote);
      }
    }
  });

  test('parseAtomsOutcome parses replies quoting [] inside a code block instead of returning empty []', () => {
    const raw = JSON.stringify([ATOM_EMPTY_ARRAY_CODE]);
    const withPreamble = `Notes [Source: arch-note]:\n${raw}`;
    for (const input of [raw, fence(raw), withPreamble]) {
      const outcome = parseAtomsOutcome(input);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.atoms).toHaveLength(1);
        expect(outcome.atoms[0]!.title).toBe(ATOM_EMPTY_ARRAY_CODE.title);
      }
    }
  });

  test('parseAtomsOutcome refuses truncated unfenced or fenced replies quoting [] instead of retiring as []', () => {
    const full = JSON.stringify([ATOM_EMPTY_ARRAY_CODE, ATOM_ORDINARY_CODE]);
    const cutAt = full.indexOf(ATOM_ORDINARY_CODE.title);
    const truncatedUnfenced = full.slice(0, cutAt);
    const truncatedFenced = `${TICKS}json\n${truncatedUnfenced}`;
    expect(parseAtomsOutcome(truncatedUnfenced).ok).toBe(false);
    expect(parseAtomsOutcome(truncatedFenced).ok).toBe(false);
  });

  test('parseAtomsOutcome control: honest empty array stays ok with 0 atoms', () => {
    expect(parseAtomsOutcome('[]')).toEqual({ ok: true, atoms: [] });
    expect(parseAtomsOutcome(fence('[]'))).toEqual({ ok: true, atoms: [] });
  });

  test('parseJudgeJson parses unfenced and fenced replies quoting ordinary code and []', () => {
    for (const ev of [EVENT_ORDINARY_CODE, EVENT_EMPTY_ARRAY_CODE]) {
      const raw = JSON.stringify([ev]);
      for (const input of [raw, fence(raw)]) {
        const parsed = parseJudgeJson(input);
        expect(parsed).toEqual([ev]);
      }
    }
  });

  test('parseJudgeJson refuses truncated unfenced reply quoting []', () => {
    const full = JSON.stringify([EVENT_EMPTY_ARRAY_CODE, EVENT_ORDINARY_CODE]);
    const truncated = full.slice(0, full.indexOf(EVENT_ORDINARY_CODE.what));
    expect(parseJudgeJson(truncated)).toBeNull();
  });

  test('parseJudgeJson control: honest empty array stays []', () => {
    expect(parseJudgeJson('[]')).toEqual([]);
    expect(parseJudgeJson(fence('[]'))).toEqual([]);
  });

  test('parseLlmJson preserves full array/object when unfenced reply quotes [] or {} inside code', () => {
    const arr = [ATOM_EMPTY_ARRAY_CODE];
    expect(parseLlmJson<unknown[]>(JSON.stringify(arr), { array: true })).toEqual(arr);

    const obj = { facts: [{ claim: 'Use empty map', quote: `${TICKS}ts\nconst m = {};\n${TICKS}` }] };
    expect(parseLlmJson<typeof obj>(JSON.stringify(obj), { array: false })).toEqual(obj);

    const truncatedArr = JSON.stringify([ATOM_EMPTY_ARRAY_CODE, ATOM_ORDINARY_CODE]).slice(0, 210);
    expect(parseLlmJson<unknown[]>(truncatedArr, { array: true })).toBeNull();
  });

  test('D1: malformed outer array quoting code with nested [] is refused, never accepted as empty', () => {
    const atomWithConcepts = { ...ATOM_ORDINARY_CODE, concepts: [] };
    const malformedTrailingComma = `[${JSON.stringify(atomWithConcepts)},]`;
    const malformedMissingComma = `[${JSON.stringify(atomWithConcepts)} ${JSON.stringify(atomWithConcepts)}]`;
    for (const input of [malformedTrailingComma, fence(malformedTrailingComma), malformedMissingComma, fence(malformedMissingComma)]) {
      expect(parseAtomsOutcome(input).ok).toBe(false);
    }

    const eventWithEmptyWho = { ...EVENT_ORDINARY_CODE, who: [] };
    const malformedEvent = `[${JSON.stringify(eventWithEmptyWho)},]`;
    expect(parseJudgeJson(malformedEvent)).toBeNull();
    expect(parseJudgeJson(fence(malformedEvent))).toBeNull();
  });

  test('D2: prose or <think> code block quoting [] before the real answer never hides the answer', () => {
    const validAtomJson = JSON.stringify([ATOM_ORDINARY_CODE]);
    const validEventJson = JSON.stringify([EVENT_ORDINARY_CODE]);
    const proseThenFenced = `The page quotes:\n${TICKS}ts\nconst seen = [];\n${TICKS}\n\n${fence(validAtomJson)}`;
    const proseThenUnfenced = `The page quotes:\n${TICKS}ts\nconst seen = [];\n${TICKS}\n\n${validAtomJson}`;
    const thinkCodeThenAnswer = `<think>It has ${TICKS}ts\nconst seen = [];\n${TICKS}</think>\n${validAtomJson}`;
    const thinkEmptyFenceThenAnswer = `<think>First try:\n${fence('[]')}</think>\n${validAtomJson}`;

    for (const input of [proseThenFenced, proseThenUnfenced, thinkCodeThenAnswer, thinkEmptyFenceThenAnswer]) {
      const outcome = parseAtomsOutcome(input);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) expect(outcome.atoms).toHaveLength(1);
    }

    expect(parseJudgeJson(`The page quotes:\n${TICKS}ts\nconst seen = [];\n${TICKS}\n\n${fence(validEventJson)}`)).toEqual([EVENT_ORDINARY_CODE]);
    expect(parseJudgeJson(`<think>It has ${TICKS}ts\nconst seen = [];\n${TICKS}</think>\n${validEventJson}`)).toEqual([EVENT_ORDINARY_CODE]);
    expect(parseJudgeJson(`<think>First try:\n${fence('[]')}</think>\n${validEventJson}`)).toEqual([EVENT_ORDINARY_CODE]);

    // Honest empty fenced reply followed by a bracketed citation stays empty []
    expect(parseAtomsOutcome(`${fence('[]')}\nNote: see [Source: notes/example]`)).toEqual({ ok: true, atoms: [] });
    expect(parseJudgeJson(`${fence('[]')}\nNote: see [Source: notes/example]`)).toEqual([]);

    // Malformed odd quote before a ts code block containing [] is refused, never empty []
    const oddQuoteMalformed = `[{"title":"A","atom_type":"insight","body":"B","source_quote":"5" ${TICKS}ts\nconst seen = [];\n${TICKS}"}]`;
    expect(parseAtomsOutcome(oddQuoteMalformed).ok).toBe(false);
    expect(parseJudgeJson(oddQuoteMalformed)).toBeNull();
  });

  test('R1: odd-quote with trailing concepts:[], 4-backtick fences, and js/javascript fences never drop enclosing brackets', () => {
    const oddQuoteWithConcepts = `[{"title":"T","atom_type":"insight","body":"B","source_quote":"5" ${TICKS}ts\nconst x = 1;\n${TICKS}","concepts":[]}]`;
    expect(parseAtomsOutcome(oddQuoteWithConcepts).ok).toBe(false);

    const oddQuoteEventWithWho = `[{"when":"2026-12-10T16:00:00Z","what":"5" ${TICKS}ts\nconst x = 1;\n${TICKS}","who":[],"kind":"decision"}]`;
    expect(parseJudgeJson(oddQuoteEventWithWho)).toBeNull();

    const FOUR = '`'.repeat(4);
    const fourTickAtom = `${FOUR}json\n[{"title":"T","atom_type":"insight","body":"B","source_quote":"use ${TICKS} here","concepts":[]}]\n${FOUR}`;
    const fourTickOutcome = parseAtomsOutcome(fourTickAtom);
    expect(fourTickOutcome.ok).toBe(true);
    if (fourTickOutcome.ok) expect(fourTickOutcome.atoms).toHaveLength(1);

    const fourTickEvent = `${FOUR}json\n[{"when":"2026-12-10T16:00:00Z","who":[],"what":"use ${TICKS} here","kind":"decision"}]\n${FOUR}`;
    expect(parseJudgeJson(fourTickEvent)).toHaveLength(1);

    const jsFenceTruncated = `${TICKS}js\n[{"title":"T","atom_type":"insight","body":"B","source_quote":"${TICKS}ts\nconst x = 1;\n${TICKS}","concepts":[]}`;
    expect(parseAtomsOutcome(jsFenceTruncated).ok).toBe(false);

    const jsFenceValid = `${TICKS}javascript\n${JSON.stringify([ATOM_ORDINARY_CODE])}\n${TICKS}`;
    const jsValidOutcome = parseAtomsOutcome(jsFenceValid);
    expect(jsValidOutcome.ok).toBe(true);
    if (jsValidOutcome.ok) expect(jsValidOutcome.atoms).toHaveLength(1);
  });

  test('R2: quoted JSON object before real array and empty <think> draft before truncated answer never return silent []', () => {
    const validAtomJson = JSON.stringify([ATOM_ORDINARY_CODE]);
    const validEventJson = JSON.stringify([EVENT_ORDINARY_CODE]);
    const quotedObjThenAtom = `The page quotes:\n${fence('{"seen": []}')}\n\n${fence(validAtomJson)}`;
    const quotedObjAtomOut = parseAtomsOutcome(quotedObjThenAtom);
    expect(quotedObjAtomOut.ok).toBe(true);
    if (quotedObjAtomOut.ok) expect(quotedObjAtomOut.atoms).toHaveLength(1);

    const quotedObjThenEvent = `The page quotes:\n${fence('{"seen": []}')}\n\n${fence(validEventJson)}`;
    expect(parseJudgeJson(quotedObjThenEvent)).toEqual([EVENT_ORDINARY_CODE]);

    const msgs = [{ speaker: 'Alice Example', timestamp: '2024-03-15T18:37:00Z', text: 'hello' }];
    const quotedObjThenMsgs = `The page quotes:\n${fence('{"seen": []}')}\n\n${fence(JSON.stringify(msgs))}`;
    expect(parseLlmJson<unknown[]>(quotedObjThenMsgs, { array: true })).toEqual(msgs);

    // Empty <think> draft followed by truncated or malformed real answer must be refused, not []
    const thinkEmptyThenTruncated = `<think>maybe ${fence('[]')} no</think>\n[{"title":"T","when":"2026`;
    expect(parseAtomsOutcome(thinkEmptyThenTruncated).ok).toBe(false);
    expect(parseJudgeJson(thinkEmptyThenTruncated)).toBeNull();
    expect(parseLlmJson<unknown[]>(thinkEmptyThenTruncated, { array: true })).toBeNull();

    const thinkEmptyThenTrailingComma = `<think>maybe ${fence('[]')} no</think>\n[${JSON.stringify(msgs[0])},]`;
    expect(parseLlmJson<unknown[]>(thinkEmptyThenTrailingComma, { array: true })).toBeNull();

    // Honest empty fenced reply followed by numeric citation [1] stays empty []
    expect(parseAtomsOutcome(`${fence('[]')}\nSee [1].`)).toEqual({ ok: true, atoms: [] });
    expect(parseJudgeJson(`${fence('[]')}\nSee [1].`)).toEqual([]);
  });

  test('B1 (S1-S5): [] outside the answer never causes silent empty, and S2/S4/S5 recover the real answer', () => {
    const atomJson = JSON.stringify(ATOM_ORDINARY_CODE);
    const eventJson = JSON.stringify(EVENT_ORDINARY_CODE);

    // S1: malformed fenced answer followed by ts fence with [] -> refused (never silent [])
    const s1Atom = `${fence(`[${atomJson},]`)}\n\nFrom:\n${TICKS}ts\nconst seen = [];\n${TICKS}`;
    expect(parseAtomsOutcome(s1Atom).ok).toBe(false);
    const s1Event = `${fence(`[${eventJson},]`)}\n\nFrom:\n${TICKS}ts\nconst seen = [];\n${TICKS}`;
    expect(parseJudgeJson(s1Event)).toBeNull();

    // S2: lead-in line inside json fence followed by json object fence -> extracts atom/event
    const s2Atom = `${fence(`Atoms:\n[${atomJson}]`)}\n\nFrom:\n${fence('{"seen": []}')}`;
    const s2AtomOut = parseAtomsOutcome(s2Atom);
    expect(s2AtomOut.ok).toBe(true);
    if (s2AtomOut.ok) expect(s2AtomOut.atoms).toHaveLength(1);
    const s2Event = `${fence(`Events:\n[${eventJson}]`)}\n\nFrom:\n${fence('{"seen": []}')}`;
    expect(parseJudgeJson(s2Event)).toEqual([EVENT_ORDINARY_CODE]);

    // S3: quoted json object before cut-off fenced answer -> refused (never silent [])
    const s3Atom = `Q:\n${fence('{"seen": []}')}\n\n${TICKS}json\n[${atomJson},{"title":"T","atom_ty`;
    expect(parseAtomsOutcome(s3Atom).ok).toBe(false);
    const s3Event = `Q:\n${fence('{"seen": []}')}\n\n${TICKS}json\n[${eventJson},{"when":"2026`;
    expect(parseJudgeJson(s3Event)).toBeNull();

    // S4: markdown checklist fence [ ] before real json fence -> extracts atom/event
    const s4Atom = `Q:\n${TICKS}\n[ ] buy milk\n[x] done\n${TICKS}\n\n${fence(`[${atomJson}]`)}`;
    const s4AtomOut = parseAtomsOutcome(s4Atom);
    expect(s4AtomOut.ok).toBe(true);
    if (s4AtomOut.ok) expect(s4AtomOut.atoms).toHaveLength(1);
    const s4Event = `Q:\n${TICKS}\n[ ] buy milk\n[x] done\n${TICKS}\n\n${fence(`[${eventJson}]`)}`;
    expect(parseJudgeJson(s4Event)).toEqual([EVENT_ORDINARY_CODE]);

    // S5: unfenced answer followed by json object fence -> extracts atom/event
    const s5Atom = `[${atomJson}]\n\nFrom:\n${fence('{"seen": []}')}`;
    const s5AtomOut = parseAtomsOutcome(s5Atom);
    expect(s5AtomOut.ok).toBe(true);
    if (s5AtomOut.ok) expect(s5AtomOut.atoms).toHaveLength(1);
    const s5Event = `[${eventJson}]\n\nFrom:\n${fence('{"seen": []}')}`;
    expect(parseJudgeJson(s5Event)).toEqual([EVENT_ORDINARY_CODE]);

    // Honest empty control: <think> drafts atom/event keys, then real answer is []
    const thinkDraftAtomThenEmpty = '<think>draft {"title":"X","atom_type":"insight","body":"B"} — nothing worth saving</think>\n[]';
    expect(parseAtomsOutcome(thinkDraftAtomThenEmpty)).toEqual({ ok: true, atoms: [] });
    const thinkDraftEventThenEmpty = '<think>draft {"when":"2026-12-10","what":"X"} — not a real event</think>\n[]';
    expect(parseJudgeJson(thinkDraftEventThenEmpty)).toEqual([]);
  });

  test('Red Team 1: leading <think> draft quoting a code block never replaces the final answer', () => {
    const draftEvent = {
      when: '2026-12-10',
      who: [],
      what: `Draft: ${TICKS}ts\nconst x = 1;\n${TICKS}`,
      kind: 'decision' as const,
    };
    const finalEvent = {
      when: '2026-12-10',
      who: [],
      what: 'Confirmed release',
      kind: 'decision' as const,
    };
    const eventReply = `<think>draft ${JSON.stringify([draftEvent])}</think>\n${JSON.stringify([finalEvent])}`;
    expect(parseJudgeJson(eventReply)).toEqual([finalEvent]);

    const draftAtom = { ...ATOM_ORDINARY_CODE, title: 'Draft atom inside think' };
    const finalAtom = { ...ATOM_ORDINARY_CODE, title: 'Confirmed final atom', source_quote: 'Plain quote' };
    const atomReply = `<think>draft ${JSON.stringify([draftAtom])}</think>\n${JSON.stringify([finalAtom])}`;
    const atomOut = parseAtomsOutcome(atomReply);
    expect(atomOut.ok).toBe(true);
    if (atomOut.ok) expect(atomOut.atoms.map((a) => a.title)).toEqual(['Confirmed final atom']);

    const draftMsg = [{ speaker: 'Draft', timestamp: '2026-12-10T00:00:00Z', text: `${TICKS}ts\nconst x = 1;\n${TICKS}` }];
    const finalMsg = [{ speaker: 'Alice Example', timestamp: '2026-12-10T00:00:00Z', text: 'Confirmed' }];
    const msgReply = `<think>draft ${JSON.stringify(draftMsg)}</think>\n${JSON.stringify(finalMsg)}`;
    expect(parseLlmJson<unknown[]>(msgReply, { array: true })).toEqual(finalMsg);

    // Even when the real answer after </think> is empty [], never publish the draft inside <think>
    const draftThenEmptyAtom = `<think>draft ${JSON.stringify([draftAtom])}</think>\n[]`;
    expect(parseAtomsOutcome(draftThenEmptyAtom)).toEqual({ ok: true, atoms: [] });
    const draftThenEmptyEvent = `<think>draft ${JSON.stringify([draftEvent])}</think>\n[]`;
    expect(parseJudgeJson(draftThenEmptyEvent)).toEqual([]);
  });

  test('Red Team 2: excluded hypothetical example after explicit fenced [] is rejected, never published', () => {
    const hypotheticalEvent = [{
      when: '2026-12-10',
      who: [],
      what: 'Hypothetical release',
      kind: 'decision' as const,
    }];
    const eventReply = `${fence('[]')}\nThe following example from the source was excluded as hypothetical:\n${fence(JSON.stringify(hypotheticalEvent))}`;
    expect(parseJudgeJson(eventReply)).toBeNull();

    const hypotheticalAtom = [{ ...ATOM_ORDINARY_CODE, title: 'Hypothetical atom', source_quote: 'Plain' }];
    const atomReply = `${fence('[]')}\nThe following example was excluded as hypothetical:\n${fence(JSON.stringify(hypotheticalAtom))}`;
    expect(parseAtomsOutcome(atomReply).ok).toBe(false);

    const hypotheticalMsg = [{ speaker: 'Alice Example', timestamp: '2026-12-10T00:00:00Z', text: 'Hypothetical' }];
    const msgReply = `${fence('[]')}\nThe following example was excluded:\n${fence(JSON.stringify(hypotheticalMsg))}`;
    expect(parseLlmJson<unknown[]>(msgReply, { array: true })).toBeNull();

    // Bare [] followed by a fenced excluded example must also be rejected, never published
    const bareEmptyThenExcludedEvent = `[]\nThe following example was excluded:\n${fence(JSON.stringify(hypotheticalEvent))}`;
    expect(parseJudgeJson(bareEmptyThenExcludedEvent)).toBeNull();
    const bareEmptyThenExcludedAtom = `[]\nThe following example was excluded:\n${fence(JSON.stringify(hypotheticalAtom))}`;
    expect(parseAtomsOutcome(bareEmptyThenExcludedAtom).ok).toBe(false);
    const bareEmptyThenExcludedMsg = `[]\nThe following example was excluded:\n${fence(JSON.stringify(hypotheticalMsg))}`;
    expect(parseLlmJson<unknown[]>(bareEmptyThenExcludedMsg, { array: true })).toBeNull();

    // Red Team 2b: fenced or bare empty answer wrapper (with or without sibling keys in any order) + excluded example is rejected
    for (const wrapper of [
      '{"items":[]}',
      '{"atoms":[]}',
      '{"events":[]}',
      '{"events":[],"reason":"nothing dated"}',
      '{"reason":"nothing dated","atoms":[]}',
      '{"meta":{"checked":true},"items":[]}',
    ]) {
      expect(parseJudgeJson(`${fence(wrapper)}\nExcluded as hypothetical:\n${fence(JSON.stringify(hypotheticalEvent))}`)).toBeNull();
      expect(parseAtomsOutcome(`${fence(wrapper)}\nExcluded as hypothetical:\n${fence(JSON.stringify(hypotheticalAtom))}`).ok).toBe(false);
      expect(parseLlmJson<unknown[]>(`${fence(wrapper)}\nExcluded as hypothetical:\n${fence(JSON.stringify(hypotheticalMsg))}`, { array: true })).toBeNull();
      expect(parseJudgeJson(`${wrapper}\nExcluded as hypothetical:\n${fence(JSON.stringify(hypotheticalEvent))}`)).toBeNull();
      expect(parseAtomsOutcome(`${wrapper}\nExcluded as hypothetical:\n${fence(JSON.stringify(hypotheticalAtom))}`).ok).toBe(false);
    }
    // Control: {"atoms":[]} alone stays honest empty
    expect(parseAtomsOutcome(fence('{"atoms":[]}'))).toEqual({ ok: true, atoms: [] });
  });

  test('Red Team 1b + Outside Voice T1 (A-D): prose-prefixed <think> stripped without altering literal <think> tags inside answers', () => {
    const draftEvent = {
      when: '2026-12-10',
      who: [],
      what: `Draft: ${TICKS}ts\nconst x = 1;\n${TICKS}`,
      kind: 'decision' as const,
    };
    const finalEvent = {
      when: '2026-12-10',
      who: [],
      what: 'Confirmed release',
      kind: 'decision' as const,
    };

    // Citation-prefixed (including numeric [1]), chained reasoning, and inline-code-prefixed <think> drafts never replace final answer
    for (const prefix of [
      '[Source: notes/example]\n',
      'See `note`:\n',
      'See `note`: ',
      'See [1].\n',
      '<think>plan</think>\n[Source: notes/example]\n',
    ]) {
      const evReply = `${prefix}<think>draft ${JSON.stringify([draftEvent])}</think>\n${JSON.stringify([finalEvent])}`;
      expect(parseJudgeJson(evReply)).toEqual([finalEvent]);

      const draftAtom = { ...ATOM_ORDINARY_CODE, title: 'Draft atom inside think' };
      const finalAtom = { ...ATOM_ORDINARY_CODE, title: 'Confirmed final atom', source_quote: 'Plain quote' };
      const atReply = `${prefix}<think>draft ${JSON.stringify([draftAtom])}</think>\n${JSON.stringify([finalAtom])}`;
      const atOut = parseAtomsOutcome(atReply);
      expect(atOut.ok).toBe(true);
      if (atOut.ok) expect(atOut.atoms.map((a) => a.title)).toEqual(['Confirmed final atom']);

      const draftMsg = [{ speaker: 'Draft', timestamp: '2026-12-10T00:00:00Z', text: `${TICKS}ts\nconst x = 1;\n${TICKS}` }];
      const finalMsg = [{ speaker: 'Alice Example', timestamp: '2026-12-10T00:00:00Z', text: 'Confirmed' }];
      const msgReply = `${prefix}<think>draft ${JSON.stringify(draftMsg)}</think>\n${JSON.stringify(finalMsg)}`;
      expect(parseLlmJson<unknown[]>(msgReply, { array: true })).toEqual(finalMsg);
    }

    // T1-A & Astra literal-tag preservation: <think>...</think> inside final JSON strings stays verbatim
    const litEvent = { when: '2026-12-10', who: [], what: 'Confirmed <think>do not remove</think> release', kind: 'decision' as const };
    expect(parseJudgeJson(`<think>plan</think>\n${JSON.stringify([litEvent])}`)).toEqual([litEvent]);

    const litAtom = { ...ATOM_ORDINARY_CODE, title: 'Tag quote', source_quote: 'Model emits <think>secret</think> first' };
    const litAtomOut = parseAtomsOutcome(`<think>plan</think>\n${JSON.stringify([litAtom])}`);
    expect(litAtomOut.ok).toBe(true);
    if (litAtomOut.ok) expect(litAtomOut.atoms[0]!.source_quote).toBe('Model emits <think>secret</think> first');

    const litMsg = [{ speaker: 'Alice Example', timestamp: '2026-12-10T00:00:00Z', text: 'Model emits <think>secret</think> first' }];
    expect(parseLlmJson<unknown[]>(`<think>plan</think>\n${JSON.stringify(litMsg)}`, { array: true })).toEqual(litMsg);

    // T1-B: opening <think> in item 1 and closing </think> in item 2 must keep BOTH items verbatim
    const twoAtoms = [
      { ...ATOM_ORDINARY_CODE, title: 'Item 1', source_quote: 'opens with <think> tag' },
      { ...ATOM_ORDINARY_CODE, title: 'Item 2', source_quote: 'ends with </think> tag' },
    ];
    const twoAtomsOut = parseAtomsOutcome(`<think>plan</think>\n${JSON.stringify(twoAtoms)}`);
    expect(twoAtomsOut.ok).toBe(true);
    if (twoAtomsOut.ok) {
      expect(twoAtomsOut.atoms.map((a) => a.source_quote)).toEqual(['opens with <think> tag', 'ends with </think> tag']);
    }
    const twoEvents = [
      { when: '2026-12-10', who: [], what: 'opens with <think> tag', kind: 'decision' as const },
      { when: '2026-12-11', who: [], what: 'ends with </think> tag', kind: 'decision' as const },
    ];
    expect(parseJudgeJson(`<think>plan</think>\n${JSON.stringify(twoEvents)}`)).toEqual(twoEvents);

    // T1-C & C2: unclosed prose mention of <think> before an answer quoting tags must never eat the answer
    const cAtom = { ...ATOM_ORDINARY_CODE, title: 'C item', source_quote: 'has <think>x</think> pair', concepts: [] };
    const cOut = parseAtomsOutcome(`The page covers <think> tags.\n${JSON.stringify([cAtom])}`);
    expect(cOut.ok).toBe(true);
    if (cOut.ok) expect(cOut.atoms[0]!.source_quote).toBe('has <think>x</think> pair');

    const c2Atom = { ...ATOM_ORDINARY_CODE, title: 'C2 item', source_quote: 'ends with </think> tag', concepts: [] };
    const c2Out = parseAtomsOutcome(`The page covers <think> tags.\n${JSON.stringify([c2Atom])}`);
    expect(c2Out.ok).toBe(true);
    if (c2Out.ok) expect(c2Out.atoms[0]!.source_quote).toBe('ends with </think> tag');

    const cEvent = { when: '2026-12-10', who: [], what: 'has <think>x</think> pair', kind: 'decision' as const };
    expect(parseJudgeJson(`The page covers <think> tags.\n${JSON.stringify([cEvent])}`)).toEqual([cEvent]);
    const c2Event = { when: '2026-12-10', who: [], what: 'ends with </think> tag', kind: 'decision' as const };
    expect(parseJudgeJson(`The page covers <think> tags.\n${JSON.stringify([c2Event])}`)).toEqual([c2Event]);

    // T1-D: single unclosed <think> inside final JSON string after a real leading <think> block
    const dAtom = { ...ATOM_ORDINARY_CODE, title: 'D item', source_quote: 'use the <think> tag' };
    const dOut = parseAtomsOutcome(`<think>plan</think>\n${JSON.stringify([dAtom])}`);
    expect(dOut.ok).toBe(true);
    if (dOut.ok) expect(dOut.atoms[0]!.source_quote).toBe('use the <think> tag');

    const dEvent = { when: '2026-12-10', who: [], what: 'use the <think> tag', kind: 'decision' as const };
    expect(parseJudgeJson(`<think>plan</think>\n${JSON.stringify([dEvent])}`)).toEqual([dEvent]);
    const dMsg = [{ speaker: 'Alice Example', timestamp: '2026-12-10T00:00:00Z', text: 'use the <think> tag' }];
    expect(parseLlmJson<unknown[]>(`<think>plan</think>\n${JSON.stringify(dMsg)}`, { array: true })).toEqual(dMsg);
  });

  test('Outside Voice T2: malformed answer quoting <think> tags is refused, never silently empty', () => {
    // Raw newline inside JSON string quoting <think>x</think> with trailing concepts:[]
    const rawNewlineAtom = '[{"title":"T","atom_type":"insight","body":"B","source_quote":"Model emits <think>x</think>\nfirst","concepts":[]}]';
    expect(parseAtomsOutcome(rawNewlineAtom).ok).toBe(false);

    // Unescaped quotes inside JSON string quoting <think>x</think>
    const unescapedQuotesAtom = '[{"title":"T","atom_type":"insight","body":"B","source_quote":"Model "emits" <think>x</think> first","concepts":[]}]';
    expect(parseAtomsOutcome(unescapedQuotesAtom).ok).toBe(false);

    // Prose <think> mention before a malformed answer quoting </think> with concepts:[]
    const proseThenMalformedAtom = 'The page covers <think> tags.\n[{"title":"T","atom_type":"insight","body":"B","source_quote":"ends </think>\nfirst","concepts":[]}]';
    expect(parseAtomsOutcome(proseThenMalformedAtom).ok).toBe(false);

    // Chronicle with who:[] after malformed what quoting <think>x</think> or </think>
    const rawNewlineEvent = '[{"when":"2026-12-10","what":"Model emits <think>x</think>\nfirst","who":[],"kind":"decision"}]';
    expect(parseJudgeJson(rawNewlineEvent)).toBeNull();
    const proseThenMalformedEvent = 'The page covers <think> tags.\n[{"when":"2026-12-10","what":"ends </think>\nfirst","who":[],"kind":"decision"}]';
    expect(parseJudgeJson(proseThenMalformedEvent)).toBeNull();
  });

  test('Outside Voice T3: start-of-reply unclosed or mismatched <think> never pairs with </think> inside answer', () => {
    const t3Atom = {
      ...ATOM_ORDINARY_CODE,
      title: 'T3 item',
      source_quote: 'ends with </think> tag',
      concepts: [],
    };
    const t3Event = {
      when: '2026-12-10',
      what: 'ends with </think> tag',
      who: [],
      kind: 'decision' as const,
    };
    const t3Msg = [{ speaker: 'Alice Example', timestamp: '2026-12-10T00:00:00Z', text: 'ends with </think> tag' }];

    for (const leadIn of ['<think> tags are the topic.\n', '<think>plan</thinking>\n']) {
      const aOut = parseAtomsOutcome(`${leadIn}${JSON.stringify([t3Atom])}`);
      expect(aOut.ok).toBe(true);
      if (aOut.ok) expect(aOut.atoms[0]!.source_quote).toBe('ends with </think> tag');

      expect(parseJudgeJson(`${leadIn}${JSON.stringify([t3Event])}`)).toEqual([t3Event]);
      expect(parseLlmJson<unknown[]>(`${leadIn}${JSON.stringify(t3Msg)}`, { array: true })).toEqual(t3Msg);
    }

    // Malformed L1 (raw newline inside quote) must be refused, never silently empty
    const malformedL1Atom = '<think> tags are the topic.\n[{"title":"T","atom_type":"insight","body":"B","source_quote":"ends with </think>\ntag","concepts":[]}]';
    expect(parseAtomsOutcome(malformedL1Atom).ok).toBe(false);
    const malformedL1Event = '<think> tags are the topic.\n[{"when":"2026-12-10","what":"ends with </think>\ntag","who":[],"kind":"decision"}]';
    expect(parseJudgeJson(malformedL1Event)).toBeNull();

    // Red Team 1 + T3 combined: a quoted </think> inside a draft never hides the real </think> boundary
    const draftWithCloseEvent = {
      when: '2026-12-10',
      who: [],
      what: `Draft: ${TICKS}ts\nconst x = 1;\n${TICKS} ends with </think> tag`,
      kind: 'decision' as const,
    };
    const finalKeepTagEvent = {
      when: '2026-12-10',
      who: [],
      what: 'Confirmed </think> release',
      kind: 'decision' as const,
    };
    const draftWithCloseAtom = {
      ...ATOM_ORDINARY_CODE,
      title: 'Draft atom',
      source_quote: `${ATOM_ORDINARY_CODE.source_quote} ends with </think> tag`,
    };
    const finalKeepTagAtom = {
      ...ATOM_ORDINARY_CODE,
      title: 'Confirmed final atom',
      source_quote: 'Plain </think> quote',
    };
    const draftWithCloseMsg = [{
      speaker: 'Draft',
      timestamp: '2026-12-10T00:00:00Z',
      text: `${TICKS}ts\nconst x = 1;\n${TICKS} ends with </think> tag`,
    }];
    const finalKeepTagMsg = [{
      speaker: 'Alice Example',
      timestamp: '2026-12-10T00:00:00Z',
      text: 'Confirmed </think> message',
    }];
    for (const prefix of ['', '[Source: notes/example]\n']) {
      expect(
        parseJudgeJson(`${prefix}<think>draft ${JSON.stringify([draftWithCloseEvent])}</think>\n${JSON.stringify([finalKeepTagEvent])}`),
      ).toEqual([finalKeepTagEvent]);

      const aRes = parseAtomsOutcome(`${prefix}<think>draft ${JSON.stringify([draftWithCloseAtom])}</think>\n${JSON.stringify([finalKeepTagAtom])}`);
      expect(aRes.ok).toBe(true);
      if (aRes.ok) {
        expect(aRes.atoms.map((a) => ({ title: a.title, source_quote: a.source_quote }))).toEqual([
          { title: 'Confirmed final atom', source_quote: 'Plain </think> quote' },
        ]);
      }

      expect(
        parseLlmJson<unknown[]>(`${prefix}<think>draft ${JSON.stringify(draftWithCloseMsg)}</think>\n${JSON.stringify(finalKeepTagMsg)}`, { array: true }),
      ).toEqual(finalKeepTagMsg);
    }

    // Red Team 1d: quoted <think>...</think> PAIR inside prose-prefixed draft never hides the real boundary
    const draftPairEvent = {
      when: '2026-12-10',
      who: [],
      what: `Draft: ${TICKS}ts\nconst x = 1;\n${TICKS} ends with <think>example</think> tag`,
      kind: 'decision' as const,
    };
    const draftPairAtom = {
      ...ATOM_ORDINARY_CODE,
      title: 'Draft pair atom',
      source_quote: `${ATOM_ORDINARY_CODE.source_quote} ends with <think>example</think> tag`,
    };
    const draftPairMsg = [{
      speaker: 'Draft',
      timestamp: '2026-12-10T00:00:00Z',
      text: `${TICKS}ts\nconst x = 1;\n${TICKS} ends with <think>example</think> tag`,
    }];
    expect(
      parseJudgeJson(`[Source: notes/example]\n<think>draft ${JSON.stringify([draftPairEvent])}</think>\n${JSON.stringify([finalKeepTagEvent])}`),
    ).toEqual([finalKeepTagEvent]);
    const pairAtomOut = parseAtomsOutcome(`[Source: notes/example]\n<think>draft ${JSON.stringify([draftPairAtom])}</think>\n${JSON.stringify([finalKeepTagAtom])}`);
    expect(pairAtomOut.ok).toBe(true);
    if (pairAtomOut.ok) expect(pairAtomOut.atoms.map((a) => a.title)).toEqual(['Confirmed final atom']);
    expect(
      parseLlmJson<unknown[]>(`[Source: notes/example]\n<think>draft ${JSON.stringify(draftPairMsg)}</think>\n${JSON.stringify(finalKeepTagMsg)}`, { array: true }),
    ).toEqual(finalKeepTagMsg);
  });

  test('Outside Voice T4 & T5: closing note </think> with [] never causes silent empty, and fallback keeps literal tags', () => {
    // T4: prose <think> before valid answer quoting </think>, followed by closing note with </think> and []
    const t4Atom = { ...ATOM_ORDINARY_CODE, title: 'T4 atom', source_quote: 'use </think> tag' };
    const t4AtomReply = `The page covers <think> tags.\n${JSON.stringify([t4Atom])}\nThe </think> tag has no others: [].`;
    const t4AtomOut = parseAtomsOutcome(t4AtomReply);
    expect(t4AtomOut.ok === false || (t4AtomOut.ok && t4AtomOut.atoms.length === 1)).toBe(true);

    const t4Event = { when: '2026-12-10', who: [], what: 'use </think> tag', kind: 'decision' as const };
    const t4EventReply = `The page covers <think> tags.\n${JSON.stringify([t4Event])}\nThe </think> tag has no others: [].`;
    const t4EventOut = parseJudgeJson(t4EventReply);
    expect(t4EventOut === null || t4EventOut.length === 1).toBe(true);

    // T5: prose-prefixed cut-off <think> draft quoting </think>, followed by fenced final event quoting <think>y</think>
    const t5Event = { when: '2026-12-10', who: [], what: 'F <think>y</think> x', kind: 'decision' as const };
    const t5Reply = `[Source: a]\n<think>draft [{"what":"cut </think> tail\n</think>\n${fence(JSON.stringify([t5Event]))}`;
    expect(parseJudgeJson(t5Reply)).toEqual([t5Event]);

    // T6: prose mentioning <think> before a real <think>draft</think> block must strip the draft and return the final answer
    const t6DraftAtom = { ...ATOM_ORDINARY_CODE, title: 'T6 draft atom' };
    const t6FinalAtom = { ...ATOM_ORDINARY_CODE, title: 'T6 final atom', source_quote: 'Real final quote' };
    const t6AtomReply = `The page covers <think> tags.\n<think>draft ${JSON.stringify([t6DraftAtom])}</think>\n${JSON.stringify([t6FinalAtom])}`;
    const t6AtomOut = parseAtomsOutcome(t6AtomReply);
    expect(t6AtomOut.ok).toBe(true);
    if (t6AtomOut.ok) expect(t6AtomOut.atoms.map((a) => a.title)).toEqual(['T6 final atom']);

    const t6DraftEvent = {
      when: '2026-12-10',
      who: [],
      what: `Draft: ${TICKS}ts\nconst x = 1;\n${TICKS}`,
      kind: 'decision' as const,
    };
    const t6FinalEvent = { when: '2026-12-10', who: [], what: 'T6 final event', kind: 'decision' as const };
    const t6EventReply = `The page covers <think> tags.\n<think>draft ${JSON.stringify([t6DraftEvent])}</think>\n${JSON.stringify([t6FinalEvent])}`;
    expect(parseJudgeJson(t6EventReply)).toEqual([t6FinalEvent]);
  });

  test('Capy Round 1: populated answer wrapper in first fence is preserved over later excluded example', () => {
    const realEvent = {
      title: 'Signed enterprise pilot',
      summary: 'Acme Example signed its enterprise pilot agreement.',
      event_date: '2026-04-12',
      event_date_precision: 'day',
      category: 'work',
      significance: 4,
      sentiment: 'positive',
      confidence: 0.9,
      people: [],
    };
    const excludedEvent = {
      title: 'Hypothetical future merger',
      summary: 'Excluded hypothetical example that must not be published.',
      event_date: '2026-05-01',
      event_date_precision: 'day',
      category: 'work',
      significance: 3,
      sentiment: 'neutral',
      confidence: 0.5,
      people: [],
    };
    const eventsReply = `${fence(JSON.stringify({ events: [realEvent] }))}\n\nExcluded hypothetical example:\n${fence(JSON.stringify([excludedEvent]))}`;
    const parsedEvents = parseJudgeJson(eventsReply);
    expect(parsedEvents).toHaveLength(1);
    expect(parsedEvents?.[0]?.title).toBe('Signed enterprise pilot');

    const eventsWithSibling = `${fence(JSON.stringify({ note: 'verified', events: [realEvent] }))}\n\nExcluded:\n${fence(JSON.stringify([excludedEvent]))}`;
    const parsedEventsSibling = parseJudgeJson(eventsWithSibling);
    expect(parsedEventsSibling).toHaveLength(1);
    expect(parsedEventsSibling?.[0]?.title).toBe('Signed enterprise pilot');

    const excludedAtom = {
      title: 'Excluded draft atom',
      atom_type: 'insight' as const,
      body: 'Must not replace the real atom.',
      source_quote: 'Draft only.',
      concepts: [],
    };
    const atomsReply = `${fence(JSON.stringify({ atoms: [ATOM_ORDINARY_CODE] }))}\n\nExcluded example:\n${fence(JSON.stringify([excludedAtom]))}`;
    const parsedAtoms = parseAtomsOutcome(atomsReply);
    expect(parsedAtoms.ok).toBe(true);
    expect(parsedAtoms.atoms).toHaveLength(1);
    expect(parsedAtoms.atoms[0]?.title).toBe(ATOM_ORDINARY_CODE.title);

    const messagesReply = `${fence(JSON.stringify({ messages: [{ role: 'user', text: 'Real message' }] }))}\n\nExcluded:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded message' }]))}`;
    const parsedMsgs = parseLlmJson<Array<{ role: string; text: string }>>(messagesReply, { array: true });
    expect(parsedMsgs).toEqual([{ role: 'user', text: 'Real message' }]);
  });

  test('Outside Voice T7 & Red Team: custom/nested fenced and bare populated wrappers beat later excluded examples', () => {
    const realEvent = {
      title: 'Signed enterprise pilot',
      summary: 'Acme Example signed its enterprise pilot agreement.',
      event_date: '2026-04-12',
      event_date_precision: 'day',
      category: 'work',
      significance: 4,
      sentiment: 'positive',
      confidence: 0.9,
      people: [],
    };
    const excludedEvent = {
      title: 'Hypothetical future merger',
      summary: 'Excluded hypothetical example that must not be published.',
      event_date: '2026-05-01',
      event_date_precision: 'day',
      category: 'work',
      significance: 3,
      sentiment: 'neutral',
      confidence: 0.5,
      people: [],
    };
    const excludedAtom = {
      title: 'Excluded draft atom',
      atom_type: 'insight' as const,
      body: 'Must not replace the real atom.',
      source_quote: 'Draft only.',
      concepts: [],
    };

    // Outside Voice T7: custom wrapper keys & nested wrappers in first fence
    const customAtoms = `${fence(JSON.stringify({ extracted_atoms: [ATOM_ORDINARY_CODE] }))}\n\nExcluded hypothetical example:\n${fence(JSON.stringify([excludedAtom]))}`;
    const parsedCustomAtoms = parseAtomsOutcome(customAtoms);
    expect(parsedCustomAtoms.ok).toBe(true);
    expect(parsedCustomAtoms.atoms).toHaveLength(1);
    expect(parsedCustomAtoms.atoms[0]?.title).toBe(ATOM_ORDINARY_CODE.title);

    const customEvents = `${fence(JSON.stringify({ proposals: [realEvent] }))}\n\nExcluded:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(customEvents)?.map((e) => e.title)).toEqual(['Signed enterprise pilot']);

    const nestedEvents = `${fence(JSON.stringify({ result: { events: [realEvent] } }))}\n\nExcluded:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(nestedEvents)?.map((e) => e.title)).toEqual(['Signed enterprise pilot']);

    const customMsgs = `${fence(JSON.stringify({ data: [{ role: 'user', text: 'Real message' }] }))}\n\nExcluded:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded message' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(customMsgs, { array: true })).toEqual([
      { role: 'user', text: 'Real message' },
    ]);

    // Red Team: bare populated wrapper before later fenced excluded example
    const bareEvents = `${JSON.stringify({ events: [realEvent] })}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(bareEvents)?.map((e) => e.title)).toEqual(['Signed enterprise pilot']);

    const bareAtoms = `${JSON.stringify({ atoms: [ATOM_ORDINARY_CODE] })}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([excludedAtom]))}`;
    const parsedBareAtoms = parseAtomsOutcome(bareAtoms);
    expect(parsedBareAtoms.ok).toBe(true);
    expect(parsedBareAtoms.atoms).toHaveLength(1);
    expect(parsedBareAtoms.atoms[0]?.title).toBe(ATOM_ORDINARY_CODE.title);

    const bareMsgs = `${JSON.stringify({ messages: [{ role: 'user', text: 'Real message' }] })}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded message' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(bareMsgs, { array: true })).toEqual([
      { role: 'user', text: 'Real message' },
    ]);
  });

  test('Outside Voice T8 & Red Team: malformed wrappers refuse instead of returning excluded examples, and non-answer leading objects never beat fenced answers', () => {
    const realEvent = {
      title: 'Signed enterprise pilot',
      summary: 'Acme Example signed its enterprise pilot agreement.',
      event_date: '2026-04-12',
      event_date_precision: 'day',
      category: 'work',
      significance: 4,
      sentiment: 'positive',
      confidence: 0.9,
      people: [],
    };
    const excludedEvent = {
      title: 'Hypothetical future merger',
      summary: 'Excluded hypothetical example that must not be published.',
      event_date: '2026-05-01',
      event_date_precision: 'day',
      category: 'work',
      significance: 3,
      sentiment: 'neutral',
      confidence: 0.5,
      people: [],
    };
    const excludedAtom = {
      title: 'Excluded draft atom',
      atom_type: 'insight' as const,
      body: 'Must not replace the real atom.',
      source_quote: 'Draft only.',
      concepts: [],
    };

    // T8: malformed fenced wrapper + excluded example must refuse (never publish excluded)
    const malformedEvents = `${fence(`{"events":[${JSON.stringify(realEvent)},]}`)}\n\nExcluded hypothetical example:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(malformedEvents)).toBeNull();

    const malformedAtoms = `${fence(`{"atoms":[${JSON.stringify(ATOM_ORDINARY_CODE)},]}`)}\n\nExcluded hypothetical example:\n${fence(JSON.stringify([excludedAtom]))}`;
    expect(parseAtomsOutcome(malformedAtoms).ok).toBe(false);

    const malformedMsgs = `${fence('{"messages":[{"role":"user","text":"Real"},]}')}\n\nExcluded:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(malformedMsgs, { array: true })).toBeNull();

    // T8 atoms: cut-off fenced wrapper and unfenced malformed array quoting code block + excluded example
    const cutoffAtoms = `${fence('{"atoms":[{"title":"Real","atom_type":"insight","body":"B"')}\n\nExcluded:\n${fence(JSON.stringify([excludedAtom]))}`;
    expect(parseAtomsOutcome(cutoffAtoms).ok).toBe(false);

    const unfencedMalformed = `[${JSON.stringify(ATOM_ORDINARY_CODE)},]\n\nExcluded:\n${fence(JSON.stringify([excludedAtom]))}`;
    expect(parseAtomsOutcome(unfencedMalformed).ok).toBe(false);

    // Red Team: bare non-answer object {"excluded":[...]} before fenced final answer must return final answer
    const bareExcludedBeforeEvents = `${JSON.stringify({ excluded: [excludedEvent] })}\n\nFinal answer:\n${fence(JSON.stringify([realEvent]))}`;
    expect(parseJudgeJson(bareExcludedBeforeEvents)?.map((e) => e.title)).toEqual(['Signed enterprise pilot']);

    const bareExcludedBeforeAtoms = `${JSON.stringify({ excluded: [excludedAtom] })}\n\nFinal answer:\n${fence(JSON.stringify([ATOM_ORDINARY_CODE]))}`;
    const resAtoms = parseAtomsOutcome(bareExcludedBeforeAtoms);
    expect(resAtoms.ok).toBe(true);
    expect(resAtoms.atoms.map((a) => a.title)).toEqual([ATOM_ORDINARY_CODE.title]);

    const bareExcludedBeforeMsgs = `${JSON.stringify({ excluded: [{ role: 'user', text: 'Excluded' }] })}\n\nFinal answer:\n${fence(JSON.stringify([{ role: 'user', text: 'Real' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(bareExcludedBeforeMsgs, { array: true })).toEqual([
      { role: 'user', text: 'Real' },
    ]);

    // Red Team: bare object with sibling "excluded" array before named "events" prefers "events"
    const siblingExcluded = `${JSON.stringify({ excluded: [excludedEvent], events: [realEvent] })}\n\nExcluded:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(siblingExcluded)?.map((e) => e.title)).toEqual(['Signed enterprise pilot']);
  });

  test('Outside Voice T9 & Red Team: spanned sibling excluded prefers named answer, single object and bare malformed wrapper refuse excluded fence', () => {
    const excludedEvent = {
      when: '2026-12-10T09:00:00Z',
      who: ['people/alice-example'],
      what: 'Excluded hypothetical example that must not be published.',
      kind: 'decision' as const,
    };
    const excludedAtom = {
      title: 'Excluded draft atom',
      atom_type: 'insight' as const,
      body: 'Must not replace the real atom.',
      source_quote: 'Draft only.',
      concepts: [],
    };

    // T9: unfenced wrapper with sibling excluded array before named key whose value quotes a code block
    const t9Events = JSON.stringify({ excluded: [excludedEvent], events: [EVENT_ORDINARY_CODE] });
    expect(parseJudgeJson(t9Events)?.map((e) => e.what)).toEqual([EVENT_ORDINARY_CODE.what]);

    const t9Atoms = JSON.stringify({ excluded: [excludedAtom], atoms: [ATOM_ORDINARY_CODE] });
    const t9AtomsOut = parseAtomsOutcome(t9Atoms);
    expect(t9AtomsOut.ok).toBe(true);
    expect(t9AtomsOut.atoms.map((a) => a.title)).toEqual([ATOM_ORDINARY_CODE.title]);

    // Red Team single-object ruling: fenced {"note":"none"} followed by excluded array must refuse
    const singleObjEvents = `${fence('{"note":"none"}')}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(singleObjEvents)).toBeNull();

    const singleObjAtoms = `${fence('{"note":"none"}')}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([excludedAtom]))}`;
    expect(parseAtomsOutcome(singleObjAtoms).ok).toBe(false);

    const singleObjMsgs = `${fence('{"note":"none"}')}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(singleObjMsgs, { array: true })).toBeNull();

    // Red Team bare malformed wrapper followed by excluded fence must refuse across all three parsers
    const bareMalformedEvents = `{"events":[${JSON.stringify(EVENT_ORDINARY_CODE)},]}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([excludedEvent]))}`;
    expect(parseJudgeJson(bareMalformedEvents)).toBeNull();

    const bareMalformedAtoms = `{"atoms":[${JSON.stringify(ATOM_ORDINARY_CODE)},]}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([excludedAtom]))}`;
    expect(parseAtomsOutcome(bareMalformedAtoms).ok).toBe(false);

    const bareMalformedMsgs = `{"messages":[{"role":"user","text":"Real"},]}\n\nExcluded as hypothetical:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(bareMalformedMsgs, { array: true })).toBeNull();
  });

  test('Outside Voice T10 & Red Team T9-empty: lead-in single object with [] refuses excluded fence, and empty named answer with sibling excluded array refuses', () => {
    const excludedEventWithCode = {
      when: '2026-12-10T09:00:00Z',
      who: [],
      what: `Excluded ${TICKS}ts\nconst x = 1;\n${TICKS}`,
      kind: 'decision' as const,
    };
    const excludedAtomWithCode = {
      title: `Excluded ${TICKS}ts\nconst x = 1;\n${TICKS}`,
      atom_type: 'insight' as const,
      body: 'B',
      source_quote: 'Draft only.',
      concepts: [],
    };

    // Red Team T9 empty variant: sibling excluded array (with or without quoted code) + empty events/atoms/messages must refuse
    const bareEmptyEvents = JSON.stringify({ excluded: [excludedEventWithCode], events: [] });
    expect(parseJudgeJson(bareEmptyEvents)).toBeNull();
    expect(parseJudgeJson(fence(bareEmptyEvents))).toBeNull();

    const plainEmptyEvents = JSON.stringify({
      excluded: [{ when: '2026-12-10', who: [], what: 'Excluded', kind: 'decision' }],
      events: [],
    });
    expect(parseJudgeJson(plainEmptyEvents)).toBeNull();

    const bareEmptyAtoms = JSON.stringify({ excluded: [excludedAtomWithCode], atoms: [] });
    expect(parseAtomsOutcome(bareEmptyAtoms).ok).toBe(false);
    expect(parseAtomsOutcome(fence(bareEmptyAtoms)).ok).toBe(false);

    const plainEmptyAtoms = JSON.stringify({
      excluded: [{ title: 'Excluded', atom_type: 'insight', body: 'B', concepts: [] }],
      atoms: [],
    });
    expect(parseAtomsOutcome(plainEmptyAtoms).ok).toBe(false);

    const plainEmptyMsgs = JSON.stringify({
      excluded: [{ role: 'user', text: 'Excluded' }],
      messages: [],
    });
    expect(parseLlmJson<Array<{ role: string; text: string }>>(plainEmptyMsgs, { array: true })).toBeNull();

    // Outside Voice T10: lead-in sentence + single record containing who:[]/concepts:[] + excluded array must refuse
    const realSingleEvent = { when: '2026-12-10', what: 'REAL', who: [], kind: 'work' };
    const leadInEvents = `Here is the result:\n${fence(JSON.stringify(realSingleEvent))}\nExcluded hypothetical example:\n${fence(JSON.stringify([excludedEventWithCode]))}`;
    expect(parseJudgeJson(leadInEvents)).toBeNull();

    const realSingleAtom = { title: 'REAL', atom_type: 'insight', body: 'B', source_quote: 'Q', concepts: [] };
    const leadInAtoms = `Here is the result:\n${fence(JSON.stringify(realSingleAtom))}\nExcluded hypothetical example:\n${fence(JSON.stringify([excludedAtomWithCode]))}`;
    expect(parseAtomsOutcome(leadInAtoms).ok).toBe(false);

    // T10 blank-line gap in parseLlmJson
    const blankLineMsgs = `\n${fence('{"seen":[]}')}\nExcluded:\n${fence(JSON.stringify([{ role: 'user', text: 'Excluded' }]))}`;
    expect(parseLlmJson<Array<{ role: string; text: string }>>(blankLineMsgs, { array: true })).toBeNull();
  });

  test('D3: parseLlmJson handles citation preamble, malformed trailing comma, and prose code before answer', () => {
    const msgs = [{ speaker: 'Alice Example', timestamp: '2024-03-15T18:37:00Z', text: `${TICKS}ts\nconst seen = [];\n${TICKS}` }];
    const withCitation = `Parsed [Source: chat]:\n${JSON.stringify(msgs)}`;
    expect(parseLlmJson<unknown[]>(withCitation, { array: true })).toEqual(msgs);

    const malformed = `[${JSON.stringify(msgs[0])},]`;
    expect(parseLlmJson<unknown[]>(malformed, { array: true })).toBeNull();

    const proseThenJson = `The transcript quotes:\n${TICKS}ts\nconst seen = [];\n${TICKS}\n\n${fence(JSON.stringify(msgs))}`;
    expect(parseLlmJson<unknown[]>(proseThenJson, { array: true })).toEqual(msgs);
  });
});

describe('PGLite end-to-end: quoted code block never tombstones page or drops atoms/events (#13394)', () => {
  let engine: PGLiteEngine;
  const HASH = 'a'.repeat(16);

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 60000);
  afterAll(async () => { await engine.disconnect(); });
  beforeEach(async () => { await resetPgliteState(engine); });

  const chatReply = (text: string): ChatResult => ({
    text,
    blocks: [{ type: 'text', text }],
    stopReason: 'end',
    usage: { input_tokens: 120, output_tokens: 80, cache_read_tokens: 0, cache_creation_tokens: 0 },
    model: 'anthropic:claude-haiku-4-5',
    providerId: 'anthropic',
  } as ChatResult);

  test('extract_atoms saves atom instead of retiring page as empty when source_quote quotes []', async () => {
    const body = 'Synthetic coding note discussing traversal state initialization. '.repeat(6);
    await engine.putPage('notes/coding-empty-array', {
      title: 'Coding note',
      type: 'note',
      compiled_truth: body,
    } as never, { sourceId: 'default' });

    const res = await runPhaseExtractAtoms(engine, {
      sourceId: 'default',
      _transcripts: [],
      _pages: [{ slug: 'notes/coding-empty-array', content: body, contentHash: HASH }],
      _chat: async (_o: ChatOpts) => chatReply(JSON.stringify([ATOM_EMPTY_ARRAY_CODE])),
    });

    expect(res.details.atoms_extracted).toBe(1);
    expect(res.details.malformed_outputs ?? 0).toBe(0);
    const atoms = await engine.executeRaw<{ title: string }>(
      `SELECT title FROM pages WHERE type = 'atom' AND deleted_at IS NULL`,
    );
    expect(atoms.map(a => a.title)).toContain(ATOM_EMPTY_ARRAY_CODE.title);
    const states = await engine.executeRaw<{ tombstoned: boolean; fail_count: number }>(
      `SELECT scan.tombstoned, scan.fail_count FROM extract_atoms_page_state scan JOIN pages p ON p.id = scan.page_id WHERE p.slug = 'notes/coding-empty-array'`,
    );
    expect(states).toEqual([{ tombstoned: true, fail_count: 0 }]);
  });

  test('runChronicleExtract writes event when judge reply quotes [] inside a code block', async () => {
    const body = 'Synthetic meeting notes covering the parser release and test run. '.repeat(5);
    await engine.putPage('meetings/2026-12-10-parser', {
      type: 'meeting',
      title: 'Parser review',
      compiled_truth: body,
      frontmatter: { attendees: ['people/alice-example'] },
      effective_date: new Date('2026-12-10T16:00:00Z'),
    } as never, { sourceId: 'default' });

    const parsed = parseJudgeJson(JSON.stringify([EVENT_EMPTY_ARRAY_CODE]));
    const out = await runChronicleExtract(engine, {
      slug: 'meetings/2026-12-10-parser',
      judge: async () => (parsed === null ? { events: [], failure: 'parse_failed' } : { events: parsed }),
    });
    expect(out.status).toBe('extracted');
    expect(out.events_written).toBe(1);
  });
});

describe('multi-byte UTF-8 split across stream chunks (#13394)', () => {
  const SAMPLE = 'Reunión con Íñigo en Málaga — 東京 🧠';
  const originalSpawn = claudeCliSpawnRetry.spawn;
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    claudeCliSpawnRetry.spawn = originalSpawn;
    for (const s of servers.splice(0)) {
      try { s.close(); } catch { /* noop */ }
    }
  });

  test('ClaudeCliLanguageModel preserves multi-byte UTF-8 split mid-character across stdout chunks', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'claude-utf8-13394-'));
    const stubBin = join(binDir, 'claude');
    writeFileSync(stubBin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.334 (Claude Code)"; exit 0; fi\nexit 0\n');
    chmodSync(stubBin, 0o755);
    try {
    await withEnv({ GBRAIN_CLAUDE_CLI_BIN: stubBin }, async () => {
    const envelopeJson = JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: SAMPLE,
      stop_reason: 'end_turn',
      session_id: 'utf8-split-session',
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 12, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
    const rawBytes = Buffer.from(envelopeJson, 'utf8');
    // Split directly inside 2-byte ñ, 3-byte —, and 4-byte 🧠
    const cuts = [
      rawBytes.indexOf(Buffer.from('ñ', 'utf8')) + 1,
      rawBytes.indexOf(Buffer.from('—', 'utf8')) + 2,
      rawBytes.indexOf(Buffer.from('🧠', 'utf8')) + 2,
    ].sort((a, b) => a - b);

    claudeCliSpawnRetry.spawn = (() => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: EventEmitter & { write: () => boolean; end: () => void };
        kill: () => boolean;
      };
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = Object.assign(new EventEmitter(), {
        write: () => true,
        end: () => {
          queueMicrotask(() => {
            let offset = 0;
            for (const cut of cuts) {
              child.stdout.emit('data', rawBytes.subarray(offset, cut));
              offset = cut;
            }
            child.stdout.emit('data', rawBytes.subarray(offset));
            child.emit('close', 0);
          });
        },
      });
      child.kill = () => true;
      return child as unknown as ChildProcess;
    }) as typeof claudeCliSpawnRetry.spawn;

    const model = new ClaudeCliLanguageModel('sonnet');
    const res = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'echo sample' }] }],
    } as LanguageModelV2CallOptions);
    const text = res.content.map(c => (c.type === 'text' ? c.text : '')).join('');
    expect(text).toBe(SAMPLE);
    expect(text).not.toContain('\uFFFD');
    });
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('ClaudeCliLanguageModel preserves multi-byte UTF-8 split mid-character across stderr chunks', async () => {
    const binDir = mkdtempSync(join(tmpdir(), 'claude-utf8-err-13394-'));
    const stubBin = join(binDir, 'claude');
    writeFileSync(stubBin, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.334 (Claude Code)"; exit 0; fi\nexit 0\n');
    chmodSync(stubBin, 0o755);
    try {
      await withEnv({ GBRAIN_CLAUDE_CLI_BIN: stubBin }, async () => {
      const errBytes = Buffer.from(`error: ${SAMPLE}`, 'utf8');
      const splitAt = errBytes.indexOf(Buffer.from('ñ', 'utf8')) + 1;
      claudeCliSpawnRetry.spawn = (() => {
        const child = new EventEmitter() as EventEmitter & {
          stdout: EventEmitter;
          stderr: EventEmitter;
          stdin: EventEmitter & { write: () => boolean; end: () => void };
          kill: () => boolean;
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = Object.assign(new EventEmitter(), {
          write: () => true,
          end: () => {
            queueMicrotask(() => {
              child.stderr.emit('data', errBytes.subarray(0, splitAt));
              child.stderr.emit('data', errBytes.subarray(splitAt));
              child.emit('close', 1);
            });
          },
        });
        child.kill = () => true;
        return child as unknown as ChildProcess;
      }) as typeof claudeCliSpawnRetry.spawn;

      const model = new ClaudeCliLanguageModel('sonnet');
      await expect(
        model.doGenerate({
          prompt: [{ role: 'user', content: [{ type: 'text', text: 'fail' }] }],
        } as LanguageModelV2CallOptions),
      ).rejects.toThrow(SAMPLE);
      });
    } finally {
      rmSync(binDir, { recursive: true, force: true });
    }
  });

  test('resolveViaIpc preserves multi-byte UTF-8 split mid-character across socket writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rr-ipc-utf8-13394-'));
    try {
      const sockPath = resolveSocketPath(dir);
      const block: PointerBlock = {
        pointers: [{ display: 'Íñigo', slug: 'people/inigo-example', source_id: 'default', synopsis: SAMPLE, arm: 'alias', confidence: 0.9 }],
        text: SAMPLE,
      };
      const payload = Buffer.from(JSON.stringify({ ok: true, block }) + '\n', 'utf8');
      const splitAt = payload.indexOf(Buffer.from('ñ', 'utf8')) + 1;

      const server = net.createServer((conn) => {
        conn.once('data', () => {
          conn.write(payload.subarray(0, splitAt));
          setTimeout(() => {
            conn.write(payload.subarray(splitAt));
          }, 15);
        });
      });
      await new Promise<void>((resolve) => server.listen(sockPath, resolve));
      servers.push(server);

      const got = await resolveViaIpc(sockPath, { candidates: [{ display: 'Íñigo', query: 'Íñigo' }] }, { timeoutMs: 2000 });
      expect(got).not.toBe(IPC_UNAVAILABLE);
      expect(got).toEqual(block);
      expect(JSON.stringify(got)).not.toContain('\uFFFD');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
