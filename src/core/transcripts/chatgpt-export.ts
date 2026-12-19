/**
 * chatgpt-export.ts — ChatGPT data-export adapter (cathedral-4, CP1).
 *
 * v1 consumes the EXTRACTED conversations.json (the export zip is not
 * unwrapped here — "unzip first" is documented; a zip wrapper is a filed
 * TODO so this module stays dependency-free). One file = MANY conversations.
 *
 * The mapping is a TREE, not a list: regenerated answers create sibling
 * branches. The canonical transcript is the `current_node` parent-pointer
 * walk (root-ward, then reversed) — off-path branches are dropped BY DESIGN
 * (they were regenerated away). When `current_node` is missing, the fallback
 * is the leaf with the latest message create_time. Orphaned parents (pointer
 * to a missing node) terminate the walk without error. This walk is the
 * intricate part of the whole adapter set — the edge fixture pins branched,
 * orphaned, and fallback cases.
 *
 * PROVISIONAL: shape assembled from the widely-documented export format, not
 * verified against a fresh export on this machine; the drift alarm
 * (bytesRead > 0, sessions == 0) is the runtime backstop.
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

export const CHATGPT_SPEC_TARGET: HostSpecTarget = {
  id: 'chatgpt-export-2026-08',
  status: 'provisional',
  verifiedAt: '2026-08-14',
  references: [
    'ChatGPT settings data-export archive: conversations.json',
    'test/fixtures/transcripts/chatgpt-conversations.json',
  ],
  note:
    'Top level: ARRAY of conversations {title, create_time epoch, ' +
    'conversation_id|id, current_node, mapping}. mapping: {node_id: {id, ' +
    'parent, children, message}}. message: {author:{role}, create_time, ' +
    "content:{content_type, parts:[...]}}. Kept: role user/assistant with " +
    'non-empty STRING parts (multimodal dict parts skipped). system/tool ' +
    'roles skipped. Canvas: an assistant message to recipient canmore.create_textdoc carries ' +
    '{name, type, content} as JSON in parts (content_type text, 2024) or content.text (content_type ' +
    'code); canmore.update_textdoc a list of regex updates. Canonical path = current_node parent walk; fallback = ' +
    'latest-create_time leaf. Monolithic JSON: over-cap files are REJECTED, ' +
    'never truncated (a partial parse is invalid JSON).',
};

function epochToIso(v: unknown): string {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return '';
  return new Date(Math.round(v * 1000)).toISOString();
}

interface MappingNode {
  id?: string;
  parent?: string | null;
  message?: {
    author?: { role?: string };
    create_time?: number | null;
    recipient?: string;
    content?: { content_type?: string; parts?: unknown[]; text?: unknown };
  } | null;
}

/** The canvas document the conversation last created on this path (a whole-document rewrite keeps its name and type). */
interface CanvasState { name: string; type: string }

/** A fence longer than any backtick run in the text, so the document cannot close it early. */
function fenced(text: string, language: string): string {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}${language}\n${text}\n${fence}`;
}

/**
 * ChatGPT canvas. The assistant writes a document by addressing the canmore tool, not the person: an assistant message
 * with `recipient: 'canmore.create_textdoc'` whose payload `{name, type, content}` is JSON in `content.parts` (2024
 * exports, content_type `text`) or in `content.text` (later exports, content_type `code`). A rewrite of the whole
 * document is `canmore.update_textdoc` with a single update whose pattern is `.*`. The document is what the person reads
 * in the conversation, so it becomes the assistant's turn: `Canvas: <name>` and the text, fenced when its type is
 * `code/<language>`. Partial edits and comments (other update patterns, `canmore.comment_textdoc`) cannot be shown
 * without replaying every version, and are left out like other tool traffic.
 * Returns null for a message that is not a canvas call, '' for a canvas call that adds no turn.
 */
function canvasText(msg: NonNullable<MappingNode['message']>, state: { last?: CanvasState }): string | null {
  const recipient = msg.recipient;
  if (typeof recipient !== 'string' || !recipient.startsWith('canmore.')) return null;
  const content = msg.content;
  const raw = content?.content_type === 'code'
    ? (typeof content.text === 'string' ? content.text : '')
    : (Array.isArray(content?.parts) ? content.parts.filter((p): p is string => typeof p === 'string').join('') : '');
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return '';
    body = parsed as Record<string, unknown>;
  } catch {
    return '';
  }
  let doc: CanvasState;
  let text: string;
  let label: string;
  if (recipient === 'canmore.create_textdoc' && typeof body.content === 'string') {
    doc = { name: typeof body.name === 'string' ? body.name.trim() : '', type: typeof body.type === 'string' ? body.type : '' };
    state.last = doc;
    text = body.content;
    label = doc.name ? `Canvas: ${doc.name}` : 'Canvas';
  } else {
    const updates = recipient === 'canmore.update_textdoc' && Array.isArray(body.updates) ? body.updates : [];
    const only = updates.length === 1 && typeof updates[0] === 'object' && updates[0] !== null ? updates[0] as Record<string, unknown> : null;
    if (!only || only.pattern !== '.*' || typeof only.replacement !== 'string') return '';
    doc = state.last ?? { name: '', type: '' };
    text = only.replacement;
    label = doc.name ? `Canvas: ${doc.name} (edited)` : 'Canvas (edited)';
  }
  if (!text.trim()) return '';
  const code = /^code\/(.+)$/.exec(doc.type);
  return `${label}\n\n${code ? fenced(text, code[1]!.trim()) : text.trim()}`;
}

/** Text of a node's message when it is a keepable user/assistant turn. */
function nodeToMessage(node: MappingNode, canvas: { last?: CanvasState } = {}): TranscriptMessage | null {
  const msg = node.message;
  if (!msg || typeof msg !== 'object') return null;
  const role = msg.author?.role;
  if (role !== 'user' && role !== 'assistant') return null;
  const document = role === 'assistant' ? canvasText(msg, canvas) : null;
  if (document !== null) return document ? { role, timestamp: epochToIso(msg.create_time), text: document } : null;
  const parts = msg.content?.parts;
  if (!Array.isArray(parts)) return null;
  const text = parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join('\n')
    .trim();
  if (!text) return null;
  return { role, timestamp: epochToIso(msg.create_time), text };
}

/** Walk parent pointers from a leaf to the root; missing parents terminate. */
function walkFrom(mapping: Record<string, MappingNode>, leafId: string): TranscriptMessage[] {
  const path: MappingNode[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = leafId;
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const node: MappingNode | undefined = mapping[cur];
    if (!node) break; // orphaned pointer — stop quietly
    path.push(node);
    cur = typeof node.parent === 'string' ? node.parent : undefined;
  }
  // Root first, so a canvas rewrite knows the document it rewrites.
  const canvas: { last?: CanvasState } = {};
  const out: TranscriptMessage[] = [];
  for (const node of path.reverse()) {
    const m = nodeToMessage(node, canvas);
    if (m) out.push(m);
  }
  return out;
}

/** Fallback when current_node is absent: leaf with the newest create_time. */
function latestLeaf(mapping: Record<string, MappingNode>): string | undefined {
  const hasChild = new Set<string>();
  for (const node of Object.values(mapping)) {
    const parent = node?.parent;
    if (typeof parent === 'string') hasChild.add(parent);
  }
  let best: string | undefined;
  let bestTime = -Infinity;
  for (const [id, node] of Object.entries(mapping)) {
    if (hasChild.has(id)) continue;
    const t = typeof node?.message?.create_time === 'number' ? node.message.create_time : 0;
    if (t >= bestTime) {
      bestTime = t;
      best = id;
    }
  }
  return best;
}

export const chatgptExportAdapter: TranscriptAdapter = {
  format: 'chatgpt',
  specTarget: CHATGPT_SPEC_TARGET,

  detect(path: string, sample: Buffer): boolean {
    if (!path.endsWith('.json')) return false;
    const head = sample.toString('utf8');
    return head.includes('"mapping"') && !head.includes('"chat_messages"');
  },

  async *parse(path: string, opts: ParseSessionsOpts = {}): AsyncGenerator<ParsedSession, FileDiagnostics> {
    const { data, bytes: size } = loadExportConversations(path, {
      maxBytes: opts.maxBytes,
      label: 'chatgpt',
    });

    let sessions = 0;
    for (const conv of data) {
      if (typeof conv !== 'object' || conv === null) continue;
      const c = conv as Record<string, unknown>;
      const mapping = (typeof c.mapping === 'object' && c.mapping !== null ? c.mapping : null) as
        | Record<string, MappingNode>
        | null;
      if (!mapping) continue;
      const leaf =
        typeof c.current_node === 'string' && c.current_node in mapping
          ? c.current_node
          : latestLeaf(mapping);
      if (!leaf) continue;
      const messages = walkFrom(mapping, leaf);
      if (!messages.length) continue;
      // Fallback ids are CONTENT-DERIVED, never a bare per-file ordinal: two
      // export files' first id-less conversations would otherwise both hash
      // from the same string and dedup-skip or abort each other.
      const sessionId =
        (typeof c.conversation_id === 'string' && c.conversation_id) ||
        (typeof c.id === 'string' && c.id) ||
        `chatgpt-fallback-${typeof c.title === 'string' ? c.title : ''}-${
          typeof c.create_time === 'number' ? c.create_time : ''
        }-${messages[0]?.timestamp ?? ''}-${sessions}`;
      sessions++;
      yield {
        meta: {
          harness: 'chatgpt',
          sessionId,
          title: typeof c.title === 'string' ? c.title : undefined,
          startedAt: epochToIso(c.create_time) || messages[0].timestamp || undefined,
          raw: {
            conversation_id: sessionId,
            title: typeof c.title === 'string' ? c.title : null,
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
        sessions === 0 ? 'no conversations with user/assistant text on the canonical path' : undefined,
    };
  },
};
