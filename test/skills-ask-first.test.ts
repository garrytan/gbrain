/**
 * Three skills keep their question in SKILL.md itself, not only in
 * hardening.md: before raw audio goes to a transcriber the user hasn't set up,
 * before a bulk import into a brain others can read, and before a webhook goes
 * live. It sits before the first step it guards, inside the 4,096 body bytes
 * the skill router indexes. No skill holds the user's own text back from the
 * models they set up, or asks again because it is private.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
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

describe('skills ask before audio leaves, others can read or a webhook goes live', () => {
  test('voice-note-ingest: asks only for a transcriber the user has not set up', () => {
    const rule = gate('voice-note-ingest', '## Which transcriber', '## The pipeline');
    expect(rule).toContain('Use the transcriber the user set up,');
    expect(rule).toContain("Ask before raw audio goes to a transcriber the user hasn't set up.");
    expect(rule).toContain('File the note without a second question about its content.');
    expect(rule).toContain('Keep text only by default');
    const text = read('voice-note-ingest');
    expect(text).not.toMatch(/Groq|OpenAI Whisper/);
    const steps = ['1. TRANSCRIBE', '3. WRITE', '5. STORE'].map(s => text.indexOf(s));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
  });

  test('conversation-archive: a bulk import asks when others can read the brain, never for the automatic archive', () => {
    const rule = gate('conversation-archive', '## Before a bulk import: preview, and ask if others can read the brain', '```\ngbrain transcripts ingest');
    expect(rule).toContain("If others can read it, or you can't tell, ask first.");
    expect(rule).toContain('wait for a yes');
    expect(rule).toContain('`backfill` or `setup-import`');
    expect(rule).toContain("The archive's own automatic runs need no question");
    expect(rule).toContain("doesn't prove that only the user can read it");
    expect(rule).toContain("don't hold chats back or ask again because they're personal");
    expect(parseIngestArgs(['conversations.json', '--dry-run', '--json', '--limit', '1']))
      .toEqual({ paths: ['conversations.json'], dryRun: true, json: true, limit: 1 });
  });

  test('webhook-transforms: local by default, explicit yes before each live step', () => {
    const rule = gate('webhook-transforms', '## Ask before going live', '## Phases');
    for (const step of ['start a listener', 'register a webhook', 'connect a sender', 'send a test POST', 'write to the brain']) expect(rule).toContain(step);
    expect(rule).toContain('Wait for an explicit yes');
    expect(rule).toContain('A request for code or a sample is not a yes');
    expect(read('webhook-transforms')).toContain('2. **Register webhook URL,** only after that yes.');
  });

  test('one yes covers the shown plan', () => {
    for (const slug of ['conversation-archive', 'webhook-transforms'])
      expect(flat(read(slug))).toMatch(/covers the (?:whole plan|steps you showed)[^.]*; ask again only if/);
  });
});

describe("skills send the user's own text to the models the user set up", () => {
  test('two-tier-extraction filters credentials and named exclusions, nothing by topic', () => {
    const skill = read('two-tier-extraction');
    const text = flat(skill + readFileSync(join(import.meta.dir, '..', 'skills', 'two-tier-extraction', 'hardening.md'), 'utf8'));
    expect(text).toContain("The user's own text goes to the models they set up");
    expect(text).toContain('quarantine the whole item locally');
    expect(text).toContain('Empty until the user names one.');
    expect(text).not.toMatch(/privacy wall|cloud_opt_in_personal|SENSITIVE_PATTERNS|High-sensitivity keywords/i);
  });

  test.each(['academic-verify', 'fact-check', 'perplexity-research'])('%s asks about cost, not about private text', slug => {
    const dir = join(import.meta.dir, '..', 'skills', slug);
    const text = flat(readFileSync(join(dir, 'SKILL.md'), 'utf8') + (existsSync(join(dir, 'hardening.md')) ? readFileSync(join(dir, 'hardening.md'), 'utf8') : ''));
    expect(text).not.toMatch(/non-disclosing|sanitized (?:query|topic)|never leak to external providers|privacy consent/i);
  });
});
