/**
 * Protects: saving a chat again as it was given changes nothing on a page that hides values. Whatever mix of hidden and
 * plain messages the page holds (equal messages, several in one minute, messages split over pages, speakers, private keys),
 * each message takes its own stored text again. 400 generated chats with a fixed seed. Every credential is made up.
 */
import { expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { loadImportRedactionPatterns, redactSession, renderSessionParts, type RedactedSession } from '../src/core/transcripts/render.ts';
import { keepHidden, readSavedText } from '../src/core/transcripts/saved-redaction.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

const KEY = ['AKIA', 'ABCDEFGHIJKLMNOP'].join('');
const PASSWORD = ['tangerine', 'orchard'].join('');
const PEM = [`${'-----BEGIN'} RSA PRIVATE KEY-----`, ...Array.from({ length: 12 }, () => 'MIIEabcd0123456789EFGH'), `${'-----END'} RSA PRIVATE KEY-----`].join('\n');
const TEXTS = [`deploy ${KEY}`, `password: ${PASSWORD}`, `saved ${PASSWORD} ok`, 'plain words here', 'mail alice@example.com now', PEM, '**X** (2026-01-01 1:00 PM): quoted',
  '', '  indented', `${KEY}${KEY}`, 'trailing  ', '# head', 'x'.repeat(700), `Authorization: Bearer ${'aB3xY9'.repeat(6)}`];

test('a page that hides values reads the same when its chat is saved again', async () => {
  let seed = 7;
  const below = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const patterns = loadImportRedactionPatterns('/nonexistent');
  let hidden = 0;
  for (let run = 0; run < 400; run++) {
    let at = Date.UTC(2026, 9, 1, 10);
    const messages: ParsedSession['messages'] = Array.from({ length: 1 + below(12) }, () => ({
      role: below(2) ? 'user' as const : 'assistant' as const, timestamp: new Date(at += below(3) * 20_000).toISOString(),
      ...(below(4) ? {} : { speaker: below(2) ? 'alice-example' : `bob ${KEY}` }),
      text: Array.from({ length: 1 + below(4) }, () => TEXTS[below(TEXTS.length)]!).join(below(2) ? '\n' : ' '),
    }));
    const session: ParsedSession = { meta: { harness: 'openclaw', sessionId: `chat-${run}`, startedAt: messages[0]!.timestamp!, title: below(2) ? `about ${KEY}` : 'about work' }, messages };
    const earlier = redactSession(session, { patterns, labeledEcho: true });
    const plain = redactSession(session, { patterns: [], credentials: false });
    const redacted = below(2) ? earlier : redactSession(session, { patterns });
    const upTo = below(3) ? messages.length : 1 + below(messages.length);
    const saved: RedactedSession = { ...redacted, session: { meta: redacted.session.meta, messages: redacted.session.messages.map((m, i) => (i < upTo ? m : plain.session.messages[i]!)) } };
    const size = [600, 900, 100_000][below(3)]!;
    const pages = (s: RedactedSession) => renderSessionParts(s, { sourcePath: '', layout: size === 100_000 ? 'single' : 'split', partTargetBytes: size }).parts.map(p => ({ title: p.frontmatter.title as string, body: p.body }));
    const stored = pages(saved);
    const engine = { executeRaw: async () => stored.map((p, id) => ({ id, ...p, body: `${p.body.trimEnd()}\n`, segmented: false, cron_job: null, hides: `${p.title}${p.body}`.includes('<REDACTED:') })) } as unknown as BrainEngine;
    const read = await readSavedText(engine, 'default', 'chat');
    if (!read) continue;
    hidden++;
    expect(pages(keepHidden(session, plain, () => earlier, read)), `chat ${run}`).toEqual(stored);
  }
  expect(hidden).toBeGreaterThan(200);
});
