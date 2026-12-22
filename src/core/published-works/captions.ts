/**
 * Transcript files as speaker turns (#13206): WebVTT, SubRip, plain text and the podcast namespace's JSON. A published
 * work's page belongs to the brain's owner, so in a file that names its speakers, words it gives no name are
 * UNKNOWN_SPEAKER's and never read as the owner's or the last speaker's.
 */
export interface SpeakerTurn { speaker: string | null; lines: string[] }

export const UNKNOWN_SPEAKER = 'Unknown speaker';

const TIMING_RE = /^(?:\d{1,3}:)?\d{1,2}:\d{2}[.,]\d{3}\s*-->/;
const WORD_TIME_RE = /<(?:\d{1,3}:)?\d{1,2}:\d{2}\.\d{3}>/g;
const CUE_STYLE_TAG_RE = /<\/?(?:[cbiu]|ruby|rt|lang|font)(?:[.\s][^<>]*)?>/gi;
const VOICE_RE = /<(?:v(?:\.[^\s<>]*)?(?:\s+([^<>]*))?|\/v)>/gi;

const clockTimes = (line: string): number[] =>
  [...line.matchAll(/(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[.,](\d{3})/g)].map(([, h = '0', m, s, ms]) => ((+h * 60 + +m!) * 60 + +s!) * 1000 + +ms!);

/** Adds words to the last turn when the same speaker goes on, else opens one. */
function say(turns: SpeakerTurn[], speaker: string | null, line: string): void {
  if (!line) return;
  const last = turns.at(-1);
  if (last && last.speaker === speaker) last.lines.push(line);
  else turns.push({ speaker, lines: [line] });
}

const nameUnknowns = (turns: SpeakerTurn[]): SpeakerTurn[] =>
  (turns.some(t => t.speaker) ? turns.map(t => ({ ...t, speaker: t.speaker ?? UNKNOWN_SPEAKER })) : turns);

/** Whether a transcript file is timed captions (WebVTT or SubRip) and not plain text. */
export function isCaptionFile(raw: string): boolean {
  return /^\uFEFF?WEBVTT\b/i.test(raw) || raw.split('\n').some(line => TIMING_RE.test(line.trim()));
}

/** The spoken lines of a WebVTT or SubRip file, as turns: header, cue numbers and ids, timings, notes and styles are left out. */
export function captionTurns(raw: string): SpeakerTurn[] {
  const lines = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
  const turns: SpeakerTurn[] = [];
  let speaker: string | null = null;
  // Automatic captions roll: a cue shows the previous cue's last line again above the new one. A stretch of them opens with
  // a blank (not empty) line and lasts while each cue shows the last line again; after a pause, a repeat may be speech.
  const wordTimes = raw.search(WORD_TIME_RE) !== -1;
  let shown = '', last = '', first = false, rolling = false, follows = false, began = 0, ended = 0;
  let skipping = /^WEBVTT\b/i.test(lines[0] ?? ''), afterBlank = true;
  for (const [i, rawLine] of lines.entries()) {
    const line = rawLine.trim();
    if (TIMING_RE.test(line)) {
      const [start = 0, end = 0] = clockTimes(line);
      [follows, began, ended] = [start >= began && start <= ended, start, end];
      [speaker, shown, last, first, skipping, afterBlank] = [null, last, '', true, false, false];
      continue;
    }
    if (!line) {
      if (first) [first, rolling] = [false, wordTimes && !!rawLine];
      if (!rawLine) [skipping, afterBlank] = [false, true];
      continue;
    }
    if (afterBlank && /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(line)) skipping = true;
    const isCueId = (afterBlank || /^\d+$/.test(line)) && TIMING_RE.test((lines[i + 1] ?? '').trim());
    afterBlank = false;
    if (skipping || isCueId) continue;
    const words = (s: string) => s.replace(WORD_TIME_RE, '').replace(CUE_STYLE_TAG_RE, '').trim();
    if (first) rolling &&= line === shown && !!lines[i + 1] && !TIMING_RE.test(lines[i + 1]!.trim());
    const again = first && rolling && follows;
    [last, first] = [speaker || line.search(VOICE_RE) !== -1 ? '' : words(line), false];
    if (again) continue;
    let from = 0;
    for (const voice of line.matchAll(VOICE_RE)) {
      say(turns, speaker, words(line.slice(from, voice.index)));
      speaker = voice[1]?.trim() || null;
      from = voice.index + voice[0].length;
    }
    say(turns, speaker, words(line.slice(from)));
  }
  return nameUnknowns(turns);
}

/** The podcast namespace's JSON transcript, often one word per segment, as turns; null when the file has another shape. */
export function jsonTranscriptTurns(raw: string): SpeakerTurn[] | null {
  let segments: unknown;
  try {
    segments = (JSON.parse(raw) as { segments?: unknown } | null)?.segments;
  } catch {
    return null;
  }
  if (!Array.isArray(segments)) return null;
  const turns: SpeakerTurn[] = [];
  for (const segment of segments as Array<{ body?: unknown; speaker?: unknown } | null>) {
    if (typeof segment?.body !== 'string') continue;
    say(turns, typeof segment.speaker === 'string' && segment.speaker.trim() ? segment.speaker.trim() : null, segment.body.trim());
  }
  return nameUnknowns(turns);
}
