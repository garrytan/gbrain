/**
 * #8586: a harness session-start recall pull wrapped in <gbrain_recall> (or
 * <gbrain_turn_context>) at the top of the first user turn must be stripped by
 * corpusTextForExtraction so corpus sweeps do not re-extract pulled facts back
 * into memory, while genuine user text and later turns remain intact.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { extractableCorpusText as corpusTextForExtraction } from '../src/core/context/ambient-recall-strip.ts';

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
});
