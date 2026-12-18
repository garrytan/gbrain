/**
 * A ChatGPT export records a voice-mode turn as a `multimodal_text` message whose parts are objects: the transcript
 * `{content_type: 'audio_transcription', text}` beside pointers to the audio. The adapter kept only string parts, so
 * every spoken turn was dropped, and a conversation held in voice mode imported as nothing. Pinned here: spoken turns
 * import with their transcript, in order; asset pointers and image parts still add nothing; a voice-only conversation
 * imports. Parser only; synthetic exports.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatgptExportAdapter } from '../src/core/transcripts/chatgpt-export.ts';
import type { FileDiagnostics, ParsedSession } from '../src/core/transcripts/types.ts';

const T0 = Date.parse('2026-11-12T08:00:00Z') / 1000;
const node = (id: string, parent: string | null, role: string | null, contentType: string, parts: unknown[], offset: number) => ({
  id, parent, message: role === null ? null : { id, author: { role }, create_time: T0 + offset, content: { content_type: contentType, parts } },
});
const spoken = (text: string, direction: 'in' | 'out') => ({ content_type: 'audio_transcription', text, direction, decoding_id: null });
const audio = { content_type: 'audio_asset_pointer', asset_pointer: 'sediment://file_00000000000000000000000000000001', size_bytes: 48_000, format: 'wav' };
const image = { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_00000000000000000000000000000002', width: 640, height: 480 };
const conversation = (id: string, title: string, mapping: Record<string, unknown>, current: string) =>
  ({ title, create_time: T0, update_time: T0 + 120, conversation_id: id, current_node: current, mapping });

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-chatgpt-voice-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function parse(conversations: unknown[]): Promise<{ sessions: ParsedSession[]; diag: FileDiagnostics }> {
  const file = join(dir, `conversations-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(conversations));
  const sessions: ParsedSession[] = [];
  const gen = chatgptExportAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  return { sessions, diag: step.value as FileDiagnostics };
}
const turns = (s: ParsedSession) => s.messages.map(m => `${m.role}: ${m.text}`);

describe('ChatGPT export: voice-mode turns', () => {
  test('spoken turns import with their transcript, in order, beside typed ones', async () => {
    const { sessions } = await parse([conversation('6a1b2c3d-0000-4000-8000-0000000000a1', 'Trip plan', {
      root: node('root', null, null, 'text', [], 0),
      n1: node('n1', 'root', 'user', 'text', ['Plan a day in the old town.'], 1),
      n2: node('n2', 'n1', 'assistant', 'text', ['Start at the market, then the cathedral.'], 2),
      n3: node('n3', 'n2', 'user', 'multimodal_text', [spoken('Swap the cathedral for the museum, it closes Mondays.', 'in'), audio], 30),
      n4: node('n4', 'n3', 'assistant', 'multimodal_text', [spoken('Done: the market, then the museum.', 'out'), audio], 35),
    }, 'n4')]);
    expect(turns(sessions[0]!)).toEqual([
      'user: Plan a day in the old town.',
      'assistant: Start at the market, then the cathedral.',
      'user: Swap the cathedral for the museum, it closes Mondays.',
      'assistant: Done: the market, then the museum.',
    ]);
  });

  test('a conversation held entirely in voice mode imports', async () => {
    const { sessions, diag } = await parse([conversation('6a1b2c3d-0000-4000-8000-0000000000a2', 'Voice only', {
      root: node('root', null, null, 'text', [], 0),
      v1: node('v1', 'root', 'user', 'multimodal_text', [audio, spoken('What should I pack for two days?', 'in')], 1),
      v2: node('v2', 'v1', 'assistant', 'multimodal_text', [spoken('Two shirts, a jacket and a charger.', 'out'), audio], 4),
    }, 'v2')]);
    expect(diag.sessions).toBe(1);
    expect(turns(sessions[0]!)).toEqual(['user: What should I pack for two days?', 'assistant: Two shirts, a jacket and a charger.']);
  });

  test('asset pointers and image parts add no text', async () => {
    const { sessions } = await parse([conversation('6a1b2c3d-0000-4000-8000-0000000000a3', 'Pointers', {
      root: node('root', null, null, 'text', [], 0),
      p1: node('p1', 'root', 'user', 'multimodal_text', [image, 'What is on this receipt?'], 1),
      p2: node('p2', 'p1', 'assistant', 'multimodal_text', [audio], 2),
      p3: node('p3', 'p2', 'assistant', 'text', ['Two coffees and a croissant.'], 3),
    }, 'p3')]);
    expect(turns(sessions[0]!)).toEqual(['user: What is on this receipt?', 'assistant: Two coffees and a croissant.']);
  });
});
