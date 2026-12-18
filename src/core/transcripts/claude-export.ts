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
    'to user; "assistant" stays. An artifact Claude wrote is a content block {type: "tool_use", name: ' +
    '"artifacts", input: {id, title, type, language?, command, content | old_str/new_str}}; one carrying its whole ' +
    'content follows the message text. Empty-text messages are skipped. Monolithic ' +
    'JSON: over-cap files are REJECTED, never truncated.',
};

/** Fence languages for artifact types that are not documents (`application/vnd.ant.code` names its own `language`). */
const ARTIFACT_LANGUAGES: Record<string, string> = {
  'text/html': 'html',
  'image/svg+xml': 'svg',
  'application/vnd.ant.mermaid': 'mermaid',
  'application/vnd.ant.react': 'jsx',
};

/** A fence longer than any backtick run in the text, so the artifact cannot close it early. */
function fenced(text: string, language: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

/**
 * Artifacts Claude wrote in the message. The export keeps them only as content blocks, `{type: 'tool_use', name:
 * 'artifacts', input: {id, title, type, language?, command, content}}`; the message's `text` shows each as a placeholder
 * or nothing. An artifact that carries its whole content (`create`, or a rewrite) follows the text, headed
 * `Artifact: <title>`: a markdown document as written, anything else fenced in its language. An `update` carries only
 * `old_str`/`new_str` and cannot be shown without replaying every version, so it adds nothing, like other tool blocks.
 */
function artifactBlocks(r: Record<string, unknown>): string[] {
  if (!Array.isArray(r.content)) return [];
  const out: string[] = [];
  for (const block of r.content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type !== 'tool_use' || b.name !== 'artifacts' || typeof b.input !== 'object' || b.input === null) continue;
    const input = b.input as Record<string, unknown>;
    if (typeof input.content !== 'string' || !input.content.trim()) continue;
    const title = typeof input.title === 'string' && input.title.trim() ? input.title.trim() : 'untitled';
    const type = typeof input.type === 'string' ? input.type : '';
    const language = typeof input.language === 'string' && input.language.trim()
      ? input.language.trim()
      : ARTIFACT_LANGUAGES[type] ?? '';
    const body = type === 'text/markdown' ? input.content.trim() : fenced(input.content, language);
    out.push(`Artifact: ${title}\n\n${body}`);
  }
  return out;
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
      for (const row of rows) {
        if (typeof row !== 'object' || row === null) continue;
        const r = row as Record<string, unknown>;
        const role = r.sender === 'human' ? 'user' : r.sender === 'assistant' ? 'assistant' : null;
        if (!role) continue;
        const typed = typeof r.text === 'string' ? r.text.trim() : '';
        const text = [typed, ...(role === 'assistant' ? artifactBlocks(r) : [])].filter(Boolean).join('\n\n');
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
