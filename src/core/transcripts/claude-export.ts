/**
 * claude-export.ts — Claude.ai data-export adapter (cathedral-4, CP1).
 *
 * v1 consumes the EXTRACTED conversations.json from the account export
 * ("unzip first" documented; zip wrapper is a filed TODO). Flat shape — the
 * cheap sibling of the ChatGPT mapping-tree walk. One file = MANY
 * conversations.
 *
 * PROVISIONAL: shape assembled from the documented export format, not
 * verified against a fresh export on this machine; drift alarm is the
 * runtime backstop.
 */

import type { HostSpecTarget } from '../bootstrap/host-specs.ts';
import type {
  FileDiagnostics,
  ParsedSession,
  ParseSessionsOpts,
  TranscriptAdapter,
  TranscriptMessage,
} from './types.ts';
import { withholdReply } from '../libraries/session-mark.ts';
import { afterLibraryText, unclearClaudeReads, withheldKey, type ExportRow } from './export-library-check.ts';
import { loadExportConversations } from './export-json.ts';
import { scanOnly } from './render.ts';
import { utcTimestamp } from './types.ts';

export const CLAUDE_EXPORT_SPEC_TARGET: HostSpecTarget = {
  id: 'claude-ai-export-2026-08',
  status: 'provisional',
  verifiedAt: '2026-08-14',
  references: [
    'Claude.ai account data export: conversations.json',
    'test/fixtures/transcripts/claude-export.json',
  ],
  note:
    'Top level: ARRAY of conversations {uuid, name, created_at ISO, ' +
    'chat_messages:[{uuid, text, sender, created_at}]}. sender "human" maps ' +
    'to user; "assistant" stays. Empty-text messages are skipped. Monolithic ' +
    'JSON: over-cap files are REJECTED, never truncated.',
};

/** The words displayed for one message, shared with the connector before it writes its export. */
export function claudeMessageText(row: { text?: unknown; content?: unknown; sender?: unknown; attachments?: unknown }): string {
  const flat = typeof row.text === 'string' ? row.text.trim() : '';
  const blocks = Array.isArray(row.content) ? row.content : [];
  const words = flat || blocks.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim();
  if (row.sender !== 'human' || !Array.isArray(row.attachments)) return words;

  const parts = words ? [words] : [];
  for (const [i, attachment] of row.attachments.entries()) {
    const body = attachment?.extracted_content;
    if (typeof body !== 'string' || !body.trim()) continue;
    // Keep pasted words distinct from typed ones, including when a paste quotes a closing tag.
    const quoted = body.replace(/<\/pasted_content(?=[ \t>])/g, '&lt;/pasted_content');
    parts.push(`<pasted_content id="${i + 1}">\n${quoted}\n</pasted_content id="${i + 1}">`);
  }
  return parts.join('\n\n');
}

export const claudeExportAdapter: TranscriptAdapter = {
  format: 'claude-export',
  specTarget: CLAUDE_EXPORT_SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    if (!path.endsWith('.json')) return false;
    const head = sample.toString('utf8');
    // Symmetric guard with the chatgpt detector: a ChatGPT export whose
    // early message TEXT contains the literal key name must not misdetect.
    return head.includes('"chat_messages"') && !head.includes('"mapping"');
  },

  async *parse(path: string, opts: ParseSessionsOpts = {}): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const { data, bytes: size } = loadExportConversations(path, {
      maxBytes: opts.maxBytes,
      label: 'claude',
    });

    let sessions = 0;
    let flatSessions = 0;
    for (const conv of data) {
      if (typeof conv !== 'object' || conv === null) continue;
      const c = conv as Record<string, unknown>;
      const rows = Array.isArray(c.chat_messages) ? c.chat_messages : null;
      if (!rows) continue;
      const records = rows.filter((row): row is ExportRow => typeof row === 'object' && row !== null);
      const messages: TranscriptMessage[] = [];
      const unclear = unclearClaudeReads(records, claudeMessageText);
      const after = afterLibraryText(records);
      for (const r of records) {
        const role = r.sender === 'human' ? 'user' : r.sender === 'assistant' ? 'assistant' : null;
        const text = claudeMessageText(r);
        if (!role || !text) continue;
        const message: TranscriptMessage = { role, timestamp: utcTimestamp(r.created_at), text };
        messages.push(role === 'assistant' && after.has(r) ? withholdReply(message) : message);
      }
      if (!messages.length) continue;
      // A newly readable turn or conversation must not change an existing page's fallback id or date.
      const firstFlat = records.find(r => (r.sender === 'human' || r.sender === 'assistant') && typeof r.text === 'string' && r.text.trim());
      const firstTime = firstFlat ? utcTimestamp(firstFlat.created_at) : messages[0].timestamp;
      const place = firstFlat ? String(flatSessions++) : `content-${sessions}-${withheldKey(null, messages[0].text)}`;
      // Content-derived fallback (see chatgpt-export.ts): a bare per-file
      // ordinal collides across export files.
      // Claude writes the name from the conversation, so it can repeat what an excerpt said.
      const name = typeof c.name === 'string' && !after.size ? c.name : null;
      const idWith = (label: string) =>
        (typeof c.uuid === 'string' && c.uuid) ||
        `claude-export-fallback-${label}-${
          typeof c.created_at === 'string' ? c.created_at : ''
        }-${firstTime}-${place}`;
      const hiddenName = withheldKey(c.name, records.find((r) => r.sender === 'human')?.text);
      const sessionId = idWith(typeof c.name === 'string' && name === null ? hiddenName : name ?? '');
      const safeId = idWith(hiddenName);
      sessions++;
      yield scanOnly({
        ...(unclear ? { unchecked: { ...unclear, safeId } } : {}),
        meta: {
          harness: 'claude-export',
          sessionId,
          title: name || undefined,
          startedAt: utcTimestamp(c.created_at) || firstTime || undefined,
          raw: {
            conversation_uuid: sessionId,
            name,
            source_path: path,
          },
          ownerBasis: 'export_user',
        },
        messages,
      }, name === null && typeof c.name === 'string' ? c.name : undefined);
    }
    return {
      bytesRead: size,
      skippedLines: 0,
      truncated: false,
      sessions,
      zeroSessionsReason:
        sessions === 0 ? 'no conversations with human/assistant text messages' : undefined,
    };
  },
};
