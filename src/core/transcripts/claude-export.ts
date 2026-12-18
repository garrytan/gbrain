/**
 * claude-export.ts — Claude.ai data-export adapter (cathedral-4, CP1).
 *
 * v1 consumes the EXTRACTED conversations.json from the account export
 * ("unzip first" documented; zip wrapper is a filed TODO). One file = MANY
 * conversations. `chat_messages` is a flat list; when its messages carry
 * `parent_message_uuid` it is also a tree whose edited and regenerated turns
 * are siblings, and only the current path is imported (currentPath).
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
import { loadExportConversations } from './export-json.ts';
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
    'to user; "assistant" stays. Empty-text messages are skipped. Messages may carry ' +
    'parent_message_uuid (roots point at a sentinel id): edited and regenerated turns are siblings, and the ' +
    'newest leaf with its ancestors is the conversation. Monolithic ' +
    'JSON: over-cap files are REJECTED, never truncated.',
};

/**
 * The conversation as it now reads. Messages that carry `parent_message_uuid` form a tree: an edited question or a
 * regenerated answer is a sibling of the one it replaced, and the export keeps both, with no pointer to the current
 * one. As for a ChatGPT export without `current_node`, the path is the leaf with the newest `created_at` and its
 * ancestors; a root's parent is a sentinel id no message has, so the walk stops there. An export whose messages carry
 * no parent keeps its list order.
 */
function currentPath(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  if (!rows.length || !rows.every((r) => typeof r.uuid === 'string' && typeof r.parent_message_uuid === 'string')) return rows;
  const byId = new Map(rows.map((r) => [r.uuid as string, r]));
  const parents = new Set(rows.map((r) => r.parent_message_uuid as string));
  const at = (r: Record<string, unknown>) => {
    const ms = typeof r.created_at === 'string' ? Date.parse(r.created_at) : NaN;
    return Number.isNaN(ms) ? -Infinity : ms;
  };
  let leaf: Record<string, unknown> | undefined;
  for (const r of rows) {
    if (!parents.has(r.uuid as string) && (!leaf || at(r) >= at(leaf))) leaf = r;
  }
  const path: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (let cur = leaf; cur && !seen.has(cur.uuid as string); cur = byId.get(cur.parent_message_uuid as string)) {
    seen.add(cur.uuid as string);
    path.push(cur);
  }
  return path.reverse();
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
    for (const conv of data) {
      if (typeof conv !== 'object' || conv === null) continue;
      const c = conv as Record<string, unknown>;
      const rows = Array.isArray(c.chat_messages) ? c.chat_messages : null;
      if (!rows) continue;
      const messages: TranscriptMessage[] = [];
      for (const r of currentPath(rows.filter((row): row is Record<string, unknown> => typeof row === 'object' && row !== null))) {
        const role = r.sender === 'human' ? 'user' : r.sender === 'assistant' ? 'assistant' : null;
        if (!role) continue;
        const text = typeof r.text === 'string' ? r.text.trim() : '';
        if (!text) continue;
        messages.push({
          role,
          timestamp: utcTimestamp(r.created_at),
          text,
        });
      }
      if (!messages.length) continue;
      // Content-derived fallback (see chatgpt-export.ts): a bare per-file
      // ordinal collides across export files.
      const sessionId =
        (typeof c.uuid === 'string' && c.uuid) ||
        `claude-export-fallback-${typeof c.name === 'string' ? c.name : ''}-${
          typeof c.created_at === 'string' ? c.created_at : ''
        }-${messages[0]?.timestamp ?? ''}-${sessions}`;
      sessions++;
      yield {
        meta: {
          harness: 'claude-export',
          sessionId,
          title: typeof c.name === 'string' && c.name ? c.name : undefined,
          startedAt: utcTimestamp(c.created_at) || messages[0].timestamp || undefined,
          raw: {
            conversation_uuid: sessionId,
            name: typeof c.name === 'string' ? c.name : null,
            source_path: path,
          },
          ownerBasis: 'export_user',
        },
        messages,
      };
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
