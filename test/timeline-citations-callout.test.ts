import { describe, expect, test } from 'bun:test';
import {
  parseInlineCitationTimelineEntries,
  supersededInlineCitationEntries,
} from '../src/core/timeline-citations.ts';

describe('inline citations inside a callout or blockquote (#10831)', () => {
  test('summary is the cited line only, not the whole callout block', () => {
    const content = [
      '> [!question] Open design question `Q1`',
      '> > First quoted line',
      '> > Decided on option A [Source: alice-example, notes, 2026-11-29]',
      '> Follow-up note.',
    ].join('\n');

    const entries = parseInlineCitationTimelineEntries(content);
    expect(entries).toEqual([
      { date: '2026-11-29', source: 'alice-example, notes', summary: 'Decided on option A' },
    ]);

    // Prior whole-callout reading is reported as superseded so retraction retires old garbled rows.
    const superseded = supersededInlineCitationEntries(content);
    expect(superseded.some(e => e.date === '2026-11-29' && e.summary.includes('[!question]') && e.summary.includes('Follow-up note.'))).toBe(true);
  });

  test('callout header marker [!type] is stripped when a citation sits on the header line', () => {
    const content = [
      '> [!success] Shipped the widget release [Source: deploy log, 2026-11-26]',
      '> Next step pending.',
    ].join('\n');

    const entries = parseInlineCitationTimelineEntries(content);
    expect(entries).toEqual([
      { date: '2026-11-26', source: 'deploy log', summary: 'Shipped the widget release' },
    ]);

    const superseded = supersededInlineCitationEntries(content);
    expect(superseded.some(e => e.date === '2026-11-26' && e.summary.includes('[!success]'))).toBe(true);
  });

  test('citation alone on a quoted line has an empty summary and mints no row', () => {
    const content = [
      '> [!note] Context line',
      '> [Source: alice-example, notes, 2026-11-29]',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([]);
  });

  test('multiline HTML comment inside a blockquote never mints a timeline event', () => {
    const content = [
      '> <!--',
      '> Internal draft note [Source: alice-example, draft, 2026-11-29]',
      '> -->',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([]);
  });

  test('quoted claim with citation on the next quoted line preserves its timeline event', () => {
    const content = [
      '> Decided on option A after review',
      '> [Source: alice-example, notes, 2026-11-29]',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([
      { date: '2026-11-29', source: 'alice-example, notes', summary: 'Decided on option A after review' },
    ]);
    // Only the old stray-'>' reading is superseded; the clean row replaces it.
    expect(supersededInlineCitationEntries(content)).toEqual([
      { date: '2026-11-29', source: 'alice-example, notes', summary: 'Decided on option A after review >' },
    ]);
  });

  test('quoted citation wrapped across two quoted lines preserves its timeline event', () => {
    const content = [
      '> Decided on option A [Source: alice-example,',
      '> notes, 2026-11-29]',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([
      { date: '2026-11-29', source: 'alice-example, notes', summary: 'Decided on option A' },
    ]);
    // Only the old stray-'>' source reading is superseded; the clean row replaces it.
    expect(supersededInlineCitationEntries(content)).toEqual([
      { date: '2026-11-29', source: 'alice-example, > notes', summary: 'Decided on option A' },
    ]);
  });

  test('multiline inline HTML comment inside a paragraph preserves the timeline event', () => {
    const content = [
      'Decided on option A <!--',
      'comment line',
      '--> [Source: memo, 2026-11-29]',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([
      { date: '2026-11-29', source: 'memo', summary: 'Decided on option A' },
    ]);
  });

  test('quoted line consisting of inline code plus citation is its own event, not a citation-only continuation', () => {
    const content = [
      '> First plan',
      '> `v2.0` [Source: notes, 2026-11-29]',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([
      { date: '2026-11-29', source: 'notes', summary: 'v2.0' },
    ]);
  });

  test('quoted line containing only inline code followed by citation on the next quoted line preserves the event', () => {
    const content = [
      '> `v2.0`',
      '> [Source: notes, 2026-11-29]',
    ].join('\n');

    expect(parseInlineCitationTimelineEntries(content)).toEqual([
      { date: '2026-11-29', source: 'notes', summary: 'v2.0' },
    ]);
  });
});
