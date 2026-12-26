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
import { setFilteredMessages } from './types.ts';
import { LibraryMarkTracker } from '../libraries/session-mark.ts';
import { fencedBlock, loadExportConversations, markdownDocument } from './export-json.ts';
import { unclearChatgptReads, withheldKey, type UnclearReads } from './export-library-check.ts';
import { scanOnly } from './render.ts';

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
    'non-empty string parts and audio_transcription parts (a spoken turn: ' +
    '{content_type, text, direction}); other dict parts (audio, image and ' +
    'video pointers) skipped. An assistant message with recipient ' +
    'canmore.create_textdoc holds a canvas document as JSON {name, type, ' +
    'content}, in content.text (content_type code) or, in 2024 exports, in ' +
    'parts; canmore.update_textdoc with one ".*" update rewrites it whole. ' +
    'system/tool roles skipped. Canonical path = current_node parent walk; fallback = ' +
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
    author?: { role?: string; name?: string };
    recipient?: string;
    create_time?: number | null;
    content?: { content_type?: string; parts?: unknown[]; text?: unknown; result?: unknown };
  } | null;
}

/** The canvas document last created on the path, which a rewrite names only by position. */
interface CanvasPath { doc?: { name: string; type: string } }

const oneLine = (v: unknown): string => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

const bare = (text: string): string => text.replace(/\s+/g, '');

const stringParts = (parts: unknown): string[] => (Array.isArray(parts) ? parts : []).filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

/**
 * The document a call to the canvas tool carries whole (a new one, or a rewrite of all of it), as readable text. Null
 * for a call that can't be shown (an edit of a part, a comment, a payload that isn't readable): never its raw JSON.
 */
function canvasText(tool: string, raw: string, path: CanvasPath): string | null {
  const creates = tool === 'canmore.create_textdoc';
  if (creates) path.doc = undefined;
  let call: { name?: unknown; type?: unknown; content?: unknown; updates?: unknown } | null;
  try {
    call = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!call || typeof call !== 'object') return null;
  let body: unknown;
  if (creates) {
    path.doc = { name: oneLine(call.name), type: oneLine(call.type) };
    body = call.content;
  } else if (tool === 'canmore.update_textdoc' && Array.isArray(call.updates) && call.updates.length === 1) {
    const update = call.updates[0] as { pattern?: unknown; replacement?: unknown } | null;
    if (update?.pattern === '.*') body = update.replacement;
  }
  if (typeof body !== 'string' || !body.trim()) return null;
  const language = /^code\/([\w+#.-]+)$/.exec(path.doc?.type ?? '')?.[1];
  const heading = `Canvas${path.doc?.name ? `: ${path.doc.name}` : ''}${creates ? '' : ' (edited)'}`;
  return `${heading}\n\n${language ? fencedBlock(body, language) : markdownDocument(body)}`;
}

interface NodeTurns {
  turns: TranscriptMessage[];
  /** What releases before voice and canvas support read from the node: a page they wrote is found by it. */
  earlier: TranscriptMessage | null;
}

/** The turns a user or assistant node holds. Spoken words are a dict part of their own; every other dict part points to media. */
function nodeTurns(node: MappingNode, canvas: CanvasPath): NodeTurns {
  const none = { turns: [], earlier: null };
  const msg = node.message;
  if (!msg || typeof msg !== 'object') return none;
  const role = msg.author?.role;
  if (role !== 'user' && role !== 'assistant') return none;
  const timestamp = epochToIso(msg.create_time);
  const strings = stringParts(msg.content?.parts);
  const written = strings.join('\n').trim();
  const earlier = written ? { role, timestamp, text: written } as const : null;
  if (role === 'assistant' && typeof msg.recipient === 'string' && /^canmore(?:\.|$)/.test(msg.recipient)) {
    const inText = typeof msg.content?.text === 'string' && msg.content.text.trim() ? msg.content.text : null;
    const document = canvasText(msg.recipient, inText ?? strings.join(''), canvas);
    // Beside a call in `text`, the parts are words of their own.
    const text = [inText !== null && bare(inText) !== bare(written) ? written : '', document].filter(Boolean).join('\n\n');
    return { turns: text ? [{ role, timestamp, text }] : [], earlier };
  }
  const turns: Array<TranscriptMessage & { spoken: boolean }> = [];
  for (const part of Array.isArray(msg.content?.parts) ? msg.content.parts : []) {
    const p = part as { content_type?: unknown; text?: unknown; direction?: unknown } | null;
    const spoken = p?.content_type === 'audio_transcription';
    const text = (typeof part === 'string' ? part : spoken && typeof p!.text === 'string' ? p!.text : '').trim();
    // What ChatGPT said aloud is its own, whoever the message is filed under.
    const speaker: TranscriptMessage['role'] = spoken && p!.direction === 'out' ? 'assistant' : role;
    if (!text || (spoken && speaker === role && strings.some((s) => s.trim() === text))) continue;
    const last = turns.at(-1);
    if (last && last.spoken === spoken && last.role === speaker) last.text += `\n${typeof part === 'string' ? part : text}`;
    else turns.push({ role: speaker, timestamp, text: typeof part === 'string' ? part : text, spoken });
  }
  return { turns: turns.map(({ spoken: _spoken, ...turn }) => ({ ...turn, text: turn.text.trim() })), earlier };
}

/** What a tool returned: in `parts`, or for some content types in `text` or `result`. */
function toolOutput(content: NonNullable<MappingNode['message']>['content']): unknown[] {
  return [...(Array.isArray(content?.parts) ? content.parts : []), content?.text, content?.result].filter((p) => p != null && p !== '');
}

/** Walk parent pointers from a leaf to the root; missing parents terminate. */
function walkFrom(mapping: Record<string, MappingNode>, leafId: string, library: LibraryMarkTracker): { messages: TranscriptMessage[]; unclear: UnclearReads | undefined; earlier: TranscriptMessage[]; retold: TranscriptMessage[] } {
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
  const out: TranscriptMessage[] = [];
  const earlierTurns: TranscriptMessage[] = [];
  /** Earlier readings whose words are all in turns that read otherwise now: a page that has one gets the turns in its place. */
  const retold: TranscriptMessage[] = [];
  const canvas: CanvasPath = {};
  for (const node of path.reverse()) {
    const { author, content } = node.message ?? {};
    if (author?.role === 'tool') {
      const output = toolOutput(content);
      // `record` holds the whole message, so an excerpt marks the conversation in whichever field it stands.
      library.observe({ role: 'tool', name: author.name, content: output.length ? output : content, record: node.message });
    }
    const { turns, earlier } = nodeTurns(node, canvas);
    const kept = turns.map((turn) => library.keep(turn));
    out.push(...kept);
    if (!earlier) continue;
    earlierTurns.push(earlier);
    if (turns.length && turns.every((turn, i) => kept[i] === turn && turn.text !== earlier.text)) retold.push(earlier);
  }
  return { messages: out, earlier: earlierTurns, retold, unclear: unclearChatgptReads(path.flatMap((n) => n.message ?? []), (c) => toolOutput(c as Parameters<typeof toolOutput>[0])) };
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
    /** Conversations an earlier release read, in their own count: an id made up for one of them has to stay the same. */
    let known = 0;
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
      const library = new LibraryMarkTracker(undefined, { callsMayBeMissing: true });
      const { messages, unclear, earlier, retold } = walkFrom(mapping, leaf, library);
      const place = earlier.length ? `${earlier[0]!.timestamp}-${known++}` : `${messages[0]?.timestamp ?? ''}-spoken-${sessions}-${withheldKey(null, messages[0]?.text)}`;
      if (!messages.length) continue;
      // Fallback ids are CONTENT-DERIVED, never a bare per-file ordinal: two
      // export files' first id-less conversations would otherwise both hash
      // from the same string and dedup-skip or abort each other.
      // ChatGPT writes the title from the conversation, so it can repeat what an excerpt said.
      const title = typeof c.title === 'string' && !library.marked ? c.title : null;
      const idWith = (label: string) =>
        (typeof c.conversation_id === 'string' && c.conversation_id) ||
        (typeof c.id === 'string' && c.id) ||
        `chatgpt-fallback-${label}-${
          typeof c.create_time === 'number' ? c.create_time : ''
        }-${place}`;
      const hiddenTitle = withheldKey(c.title, (earlier.length ? earlier : messages).find((m) => m.role === 'user')?.text);
      const sessionId = idWith(typeof c.title === 'string' && title === null ? hiddenTitle : title ?? '');
      const safeId = idWith(hiddenTitle);
      sessions++;
      const session = scanOnly({
        ...(unclear ? { unchecked: { ...unclear, safeId } } : {}),
        meta: {
          harness: 'chatgpt',
          sessionId,
          title: title ?? undefined,
          startedAt: epochToIso(c.create_time) || earlier[0]?.timestamp || messages[0].timestamp || undefined,
          raw: {
            conversation_id: sessionId,
            title,
            source_path: path,
          },
          ownerBasis: 'export_user',
        },
        messages,
      }, title === null && typeof c.title === 'string' ? c.title : undefined);
      setFilteredMessages(session, retold);
      yield session;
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
