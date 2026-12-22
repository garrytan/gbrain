/**
 * Three skills keep their consent rule in SKILL.md itself, not only
 * in hardening.md. An agent that reads the short path must meet the question
 * before the first step that uploads audio, imports chats or goes live, and
 * inside the 4,096 body bytes the skill router indexes.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boundBody } from '@gskills/core/resolver/frontmatter';
import { parseIngestArgs } from '../src/commands/transcripts.ts';

const read = (slug: string) => readFileSync(join(import.meta.dir, '..', 'skills', slug, 'SKILL.md'), 'utf8');
const flat = (text: string) => text.replace(/\s+/g, ' ');

function gate(slug: string, heading: string, firstAction: string): string {
  const text = read(slug);
  const start = text.indexOf(`\n${heading}\n`);
  expect(start).toBeGreaterThan(-1);
  expect(text.indexOf(firstAction)).toBeGreaterThan(start);
  const rest = text.slice(start + heading.length + 2);
  const end = rest.search(/\n(?:## |\*\*A native importer)/);
  const section = rest.slice(0, end);
  expect(boundBody(text)).toContain(section.trim());
  return flat(section);
}

describe('skills that upload, import or go live ask first in SKILL.md', () => {
  test('voice-note-ingest: local transcription, one preview, audio kept only on its own yes', () => {
    const rule = gate('voice-note-ingest', '## Ask before uploading or filing', '## The pipeline');
    expect(rule).toContain('Transcribe locally by default');
    expect(rule).toContain('a yes before any raw audio leaves the machine');
    expect(rule).toContain('show one preview and wait for a yes');
    expect(rule).toContain('Keep text only by default');
    expect(rule).toContain("can't confirm it's off, keep the note in a private local file and don't file it");
    expect(rule).toContain("Don't promise that only the user can read it");
    const text = read('voice-note-ingest');
    expect(text).not.toMatch(/Groq|OpenAI Whisper/);
    const steps = ['1. TRANSCRIBE', '3. ASK', '4. WRITE', '6. STORE'].map(s => text.indexOf(s));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  test('conversation-archive: plan and yes before a bulk import, never for the automatic archive', () => {
    const rule = gate('conversation-archive', '## Before a bulk import: show the plan and wait', '```\ngbrain transcripts ingest');
    expect(rule).toContain('Wait for a yes');
    expect(rule).toContain('`gbrain config set auto_chronicle false`');
    expect(rule).toContain('`backfill` or `setup-import`');
    expect(rule).toContain("Only the archive's own automatic runs (on by default on a personal brain) need no question");
    for (const off of ['auto_chronicle false', 'set-extract-atoms <id> off', 'cycle.propose_takes.enabled false', 'facts.extraction_enabled false']) expect(rule).toContain(off);
    expect(rule).toContain("If you can't confirm it's off, don't import");
    expect(rule).toContain("doesn't prove that only the user can read it");
    expect(rule).toContain('need a separate yes');
    expect(parseIngestArgs(['conversations.json', '--dry-run', '--json', '--limit', '1']))
      .toEqual({ paths: ['conversations.json'], dryRun: true, json: true, limit: 1 });
  });

  test('webhook-transforms: local by default, explicit yes before each live step', () => {
    const rule = gate('webhook-transforms', '## Ask before going live', '## Phases');
    for (const step of ['start a listener', 'register a webhook', 'connect a sender', 'send a test POST', 'write to the brain']) expect(rule).toContain(step);
    expect(rule).toContain('Wait for an explicit yes');
    expect(rule).toContain('which providers each event's text goes to for money');
    expect(rule).toContain('A request for code or a sample is not a yes');
    expect(read('webhook-transforms')).toContain('2. **Register webhook URL,** only after that yes.');
  });

  test('one yes covers the shown plan', () => {
    for (const slug of ['voice-note-ingest', 'conversation-archive', 'webhook-transforms'])
      expect(flat(read(slug))).toMatch(/covers the (?:whole (?:preview|plan)|steps you showed)[^.]*; ask again only if/);
  });
});
