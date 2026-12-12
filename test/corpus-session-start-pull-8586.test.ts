/**
 * #8586: a harness session-start recall pull wrapped in <gbrain_recall> (or
 * <gbrain_turn_context>) at the top of the first user turn must be stripped by
 * corpusTextForExtraction so corpus sweeps do not re-extract pulled facts back
 * into memory, while genuine user text and later turns remain intact.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractableCorpusText as corpusTextForExtraction } from '../src/core/context/ambient-recall-strip.ts';
import { corpusFileStat, parseCorpusTurns, planCorpusWindows, runCorpusWindows } from '../src/core/context/corpus-windows.ts';
import { classifyCapturedFacts } from '../src/core/repair/captured-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';

describe('#8586 skip harness session-start pull block in first user turn', () => {
  test('strips <gbrain_recall> block in first [user] turn while keeping user message and later turns', () => {
    const corpus = [
      '[user]',
      '<gbrain_recall>',
      '## Entity: alice-example',
      '- Prefers tea over coffee (saved 2026-10-01)',
      '</gbrain_recall>',
      'Let us review the Q4 roadmap today.',
      '',
      '[assistant]',
      'Sounds good, starting with the Q4 roadmap.',
      '',
      '[user]',
      'I just moved to Seattle.',
    ].join('\n');

    const extracted = corpusTextForExtraction('sess-1.txt', corpus);
    expect(extracted).not.toContain('Prefers tea over coffee');
    expect(extracted).not.toContain('<gbrain_recall>');
    expect(extracted).toContain('Let us review the Q4 roadmap today.');
    expect(extracted).toContain('I just moved to Seattle.');
  });

  test('strips <gbrain_turn_context> block in first [user] turn and in writeback turn files', () => {
    const wb = '<gbrain_turn_context>\nStanding fact: Acme Corp is in Austin.\n</gbrain_turn_context>\nMy new office is in Denver.';
    const wbOut = corpusTextForExtraction('sess-1.wb-0123456789abcdef01234567.txt', wb);
    expect(wbOut).not.toContain('Acme Corp is in Austin');
    expect(wbOut).toContain('My new office is in Denver.');

    const corpusOnlyPull = [
      '[user]',
      '<gbrain_recall>',
      'Standing fact: Acme Corp is in Austin.',
      '</gbrain_recall>',
      '',
      '[assistant]',
      'Ready.',
    ].join('\n');
    const out = corpusTextForExtraction('sess-2.txt', corpusOnlyPull);
    expect(out).not.toContain('Acme Corp is in Austin');
    expect(out).toContain('[assistant]');
  });

  test('strips <gbrain_recall> in first [user] turn even when recalled text contains a [tool] line', () => {
    const corpus = [
      '[user]',
      '<gbrain_recall>',
      'Recalled line one.',
      '[tool] read_file notes/a.md',
      'Recalled fact: Acme uses Go.',
      '</gbrain_recall>',
      'Let us discuss the Q4 budget.',
      '',
      '[assistant]',
      'Sure.',
    ].join('\n');
    const extracted = corpusTextForExtraction('sess-tool.txt', corpus);
    expect(extracted).not.toContain('Acme uses Go');
    expect(extracted).not.toContain('<gbrain_recall>');
    expect(extracted).toContain('Let us discuss the Q4 budget.');
  });

  test('captured-facts repair keeps paste-only word subtraction paste-specific (does not classify recalled words as paste)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-8586-cf-'));
    try {
      writeFileSync(join(dir, 'sess-cf.txt'), [
        '[user]',
        '<gbrain_recall>',
        'Alice works on quantum cryptography.',
        '</gbrain_recall>',
        '<pasted_content>unrelated boilerplate snippet</pasted_content>',
        'Sounds good.',
      ].join('\n'));
      const stubDb = {
        listCapturedFactsForClassification: async () => [{
          id: 1,
          source_id: 'default',
          source: 'sweep:corpus',
          source_session: 'sweep:corpus:sess-cf.txt',
          fact: 'Alice works on quantum cryptography',
          visibility: 'world',
          entity_slug: 'alice-example',
          row_num: null,
          source_markdown_slug: null,
          fingerprint: 'fp1',
          legit_twin: false,
        }],
      } as unknown as BrainEngine;
      const res = await classifyCapturedFacts(stubDb, ['default'], { corpusDir: dir, projectsRoot: join(dir, 'empty-projects') });
      expect(res.candidates).toHaveLength(0);
      expect(res.not_suspect).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('does not strip literal tag discussion in later user turns or assistant turns', () => {
    const corpus = [
      '[user]',
      'First message with no pull block.',
      '',
      '[assistant]',
      'Use <gbrain_recall>...</gbrain_recall> when prepending context.',
      '',
      '[user]',
      'We documented <gbrain_recall>wrapper example</gbrain_recall> in the runbook.',
    ].join('\n');

    const extracted = corpusTextForExtraction('sess-3.txt', corpus);
    expect(extracted).toContain('Use <gbrain_recall>...</gbrain_recall>');
    expect(extracted).toContain('wrapper example');
  });

  test('docs/guides/ambient-recall.md instructs placing pull in system prompt or hook context and documents <gbrain_recall>', () => {
    const doc = readFileSync(join(import.meta.dir, '..', 'docs', 'guides', 'ambient-recall.md'), 'utf8');
    expect(doc).toContain('--append-system-prompt');
    expect(doc).toContain('<gbrain_recall>');
  });

  test('planCorpusWindows strips <gbrain_recall> and <gbrain_turn_context> from the first [user] turn in all scrubber modes while preserving turn hashes and offsets', () => {
    const recalled = 'Prefers tea over coffee (recalled).';
    const corpus = [
      '[user]',
      '<gbrain_recall>',
      recalled,
      '</gbrain_recall>',
      '',
      'Let us review the Q4 roadmap today.',
      '',
      '[assistant]',
      'Ready.',
      '',
      '[user]',
      'Documented <gbrain_recall>literal tag example</gbrain_recall> in docs.',
    ].join('\n');
    const turns = parseCorpusTurns(corpus);
    expect(turns).toHaveLength(3);
    const rawHash = turns[0]!.sha256;
    const rawBodyLen = turns[0]!.body.length;

    for (const scrubberMode of ['on', 'off', 'shadow'] as const) {
      const wins = planCorpusWindows(turns, { turn: 0, offset: 0 }, 8000, new Set(), { scrubberMode });
      const combined = wins.map(w => w.text).join('\n');
      expect(combined).not.toContain(recalled);
      expect(combined).not.toContain('<gbrain_recall>\n' + recalled);
      expect(combined).toContain('Let us review the Q4 roadmap today.');
      expect(combined).toContain('literal tag example');
    }

    const splitWins = planCorpusWindows(turns, { turn: 0, offset: 0 }, 48, new Set(), { scrubberMode: 'on' });
    const splitCombined = splitWins.map(w => w.text).join('\n');
    expect(splitCombined).not.toContain(recalled);
    expect(splitCombined).toContain('Let us review the Q4 roadmap today.');
    expect(turns[0]!.sha256).toBe(rawHash);
    expect(turns[0]!.body.length).toBe(rawBodyLen);

    const onlyPull = parseCorpusTurns('[user]\n<gbrain_turn_context>\nPulled context\n</gbrain_turn_context>');
    const emptyWins = planCorpusWindows(onlyPull, { turn: 0, offset: 0 }, 8000, new Set(), { scrubberMode: 'on' });
    expect(emptyWins.map(w => w.text).join('').trim()).toBe('');

    const noisePlusPull = parseCorpusTurns([
      '[user]',
      '<command-name>/clear</command-name>',
      '<gbrain_recall>',
      'Pulled fact only.',
      '</gbrain_recall>',
    ].join('\n'));
    const shadowWins = planCorpusWindows(noisePlusPull, { turn: 0, offset: 0 }, 8000, new Set(), { scrubberMode: 'shadow' });
    expect(shadowWins[0]?.shadowWouldSkip).toBe(true);
    expect(shadowWins[0]?.text).not.toContain('Pulled fact only.');
  });

  test('runCorpusWindows strips first-user-turn <gbrain_recall> before calling extract on SessionEnd transcripts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-8586-cw-'));
    try {
      const full = join(dir, 'sess-end.txt');
      const raw = [
        '[user]',
        '<gbrain_recall>',
        'Pulled fact: Alice prefers green tea.',
        '</gbrain_recall>',
        '',
        'We shipped the v2 parser today.',
      ].join('\n');
      writeFileSync(full, raw);
      const seen: string[] = [];
      const res = await runCorpusWindows({
        full,
        raw,
        fileStat: corpusFileStat(statSync(full)),
        overBudget: () => false,
        signal: new AbortController().signal,
        maxWindows: 4,
        scrubberMode: 'on',
        extract: async (text) => {
          seen.push(text);
          return { inserted: 0, duplicate: 0, superseded: 0, fact_ids: [], entity_slugs: [] };
        },
      });
      expect(res.status).toBe('complete');
      expect(seen).toHaveLength(1);
      expect(seen[0]).not.toContain('Alice prefers green tea');
      expect(seen[0]).toContain('We shipped the v2 parser today.');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
