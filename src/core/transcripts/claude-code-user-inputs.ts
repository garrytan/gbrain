/**
 * Pure, engine-free Claude Code human-input extraction & anti-spoofing guards
 * shared by both parseTranscript and parseClaudeSessionFile (#13066/#12395/#12638).
 *
 * Covers:
 *  - Standalone non-human-origin relayed/wrapper envelope guards
 *  - Mid-turn queued_command attachment classification and rendering
 *  - Host-provenanced is_error:true tool-rejection reason extraction
 *  - tool_use.input.questions-anchored AskUserQuestion answer extraction
 */

import { stripPastedContent } from './pasted-content.ts';

export interface ExtractedWindowTurn {
  role: 'user' | 'assistant';
  text: string;
}

export type ExtractedToolItem =
  | { kind: 'turn'; turn: ExtractedWindowTurn; genuineUser: boolean }
  | { kind: 'ask_pair'; question: string; answer: string };

/**
 * Claude Code writes slash-command bookkeeping (`/clear`, its stdout) as
 * `user` records whose content is ONLY harness tags. They stay in the window
 * (archival) but are not something the human said, so they never count as a
 * genuine user prompt for the writeback lane. A turn that is only pasted
 * content (#5812) is classified the same way; its text is never rewritten.
 */
const HARNESS_TAG_RE = /<(local-command-stdout|local-command-stderr|command-name|command-message|command-args)>[\s\S]*?<\/\1>/g;
export function isGenuineUserText(text: string): boolean {
  return stripPastedContent(text.replace(HARNESS_TAG_RE, '')).text.trim().length > 0;
}

export function isSkippedTurnEntry(e: Record<string, unknown>): boolean {
  return e.isSidechain === true || e.isMeta === true || e.isCompactSummary === true;
}

/**
 * Claude Code's lead-in on a message another Claude session sent (#9768): an agent wrote it, not the owner.
 * Only a standalone envelope with a matching closing tag and nothing after the first closing tag (and no
 * explicit human origin or sibling blocks) is treated as synthetic; any user-typed text keeps the whole turn.
 */
const RELAYED_LEADIN_RE = /^\s*Another Claude session sent a message(?: while you were working)?:\s*/;
const ENVELOPE_OPEN_RE = /^<(cross-session|teammate|agent)-message(?:\s[^>]*)?>/;
const TASK_NOTIFICATION_OPEN_RE = /^<task-notification(?:\s[^>]*)?>/;

/**
 * Anchored exact Claude Code tool-rejection-with-reason prefixes.
 * Extraction requires r.is_error === true, an exact offset-0 match, AND trusted
 * host-side user-rejection provenance (see hasTrustedToolRejectionProvenance) so
 * an MCP tool or external tool returning is_error:true with spoofed prefix text
 * can never promote attacker-controlled output to a genuine [user] turn.
 */
const TOOL_REJECTION_REASON_RE =
  /^The user doesn't want to proceed with this tool use\. The tool use was rejected \(eg\. if it was a file edit, the new_string was NOT written to the file\)\. (?:To tell you how to proceed, the user said:|The user provided the following reason for the rejection:)[ \t]*\r?\n?/;
const TOOL_REJECTION_MEMORY_NOTE_RE =
  /\r?\n\r?\nNote: The user's next message may contain a correction or preference\.(?: Pay close attention — if they explain what went wrong or how they'd prefer you to work, consider saving that to memory for future sessions\.)?[ \t]*$/;
const CLAUDE_CLARIFY_QUESTIONS_SENTENCE = 'The user wants to clarify these questions.';

const ASK_USER_QUESTION_PREFIX_RE =
  /^(?:User has answered your questions:|Your questions have been answered:|The user answered:)/;
const ASK_USER_QUESTION_SUFFIX_RE =
  /(?:\.\s*|\s+)You can now continue with the user's answers in mind\.?$/;
const EMPTY_ASK_ANSWERS_RE = /^"[^"]*"=""(?:,\s*"[^"]*"="")*$/;
const ASK_ANSWER_NOTE_SUFFIX_RE = /"\s+((?:user notes|selected preview):[\s\S]*)$/;
const UNCONSUMED_ASK_PAIR_RE = /",\s*"[\s\S]*?"="/;
const UNCONSUMED_ASK_PAIR_IN_NOTE_RE = /,?\s*"[\s\S]*?"="/;
const QUOTED_ASK_PAIR_START_RE = /^"[\s\S]*?"="/;

export function hasExplicitHumanOrigin(origin: unknown): boolean {
  return typeof origin === 'object' && origin !== null && (origin as Record<string, unknown>).kind === 'human';
}

function isStandaloneEnvelopeText(raw: string, allowBare: boolean): boolean {
  let rest = raw;
  const leadin = RELAYED_LEADIN_RE.exec(rest);
  if (leadin) {
    rest = rest.slice(leadin[0].length);
  } else if (!allowBare) {
    return false;
  } else {
    rest = rest.trimStart();
  }
  let closeTag: string;
  const envMatch = ENVELOPE_OPEN_RE.exec(rest);
  if (envMatch) {
    closeTag = `</${envMatch[1]}-message>`;
    rest = rest.slice(envMatch[0].length);
  } else if (allowBare && !leadin) {
    const taskMatch = TASK_NOTIFICATION_OPEN_RE.exec(rest);
    if (!taskMatch) return false;
    closeTag = '</task-notification>';
    rest = rest.slice(taskMatch[0].length);
  } else {
    return false;
  }
  const closeIdx = rest.indexOf(closeTag);
  if (closeIdx < 0) return false;
  return rest.slice(closeIdx + closeTag.length).trim().length === 0;
}

function singleStandaloneEnvelopeContent(content: unknown, allowBare: boolean): boolean {
  if (typeof content === 'string') {
    return isStandaloneEnvelopeText(content, allowBare);
  }
  if (!Array.isArray(content)) return false;
  let envelopeText: string | undefined;
  for (const block of content) {
    if (typeof block !== 'object' || block === null) return false;
    const b = block as Record<string, unknown>;
    if (b.type !== 'text' || typeof b.text !== 'string') return false;
    if (b.text.trim().length === 0) continue;
    if (envelopeText !== undefined) return false;
    envelopeText = b.text;
  }
  return envelopeText !== undefined && isStandaloneEnvelopeText(envelopeText, allowBare);
}

export function isRelayedSessionMessage(e: Record<string, unknown>): boolean {
  if (hasExplicitHumanOrigin(e.origin)) return false;
  const content = typeof e.message === 'object' && e.message !== null ? (e.message as Record<string, unknown>).content : undefined;
  return singleStandaloneEnvelopeContent(content, false);
}

export function hasNonHumanOriginValue(origin: unknown): boolean {
  if (typeof origin !== 'object' || origin === null) return false;
  const kind = (origin as Record<string, unknown>).kind;
  return typeof kind === 'string' && kind.length > 0 && kind !== 'human';
}

export function hasNonHumanOrigin(e: Record<string, unknown>): boolean {
  if (isRelayedSessionMessage(e)) return true;
  return hasNonHumanOriginValue(e.origin);
}

function isNonHumanQueuedPrompt(prompt: unknown): boolean {
  return singleStandaloneEnvelopeContent(prompt, true);
}

export function classifyQueuedCommandEntry(e: Record<string, unknown>): 'none' | 'accepted' | 'excluded' {
  if (e.type !== 'attachment') return 'none';
  const att = e.attachment;
  if (typeof att !== 'object' || att === null || Array.isArray(att)) return 'none';
  const a = att as Record<string, unknown>;
  if (a.type !== 'queued_command') return 'none';
  if (isSkippedTurnEntry(e) || a.isMeta === true || a.humanTurn === false) return 'excluded';
  if (a.commandMode !== 'prompt') return 'excluded';
  if (hasNonHumanOriginValue(e.origin) || hasNonHumanOriginValue(a.origin)) return 'excluded';
  if (!hasExplicitHumanOrigin(e.origin) && !hasExplicitHumanOrigin(a.origin) && isNonHumanQueuedPrompt(a.prompt)) {
    return 'excluded';
  }
  return 'accepted';
}

export function renderQueuedPromptContent(prompt: unknown): { text: string; genuineUser: boolean } | null {
  if (typeof prompt === 'string') {
    const text = prompt.trim();
    if (!text) return null;
    return { text, genuineUser: isGenuineUserText(prompt) };
  }
  if (!Array.isArray(prompt)) return null;
  const parts: string[] = [];
  let hasGenuineText = false;
  for (const block of prompt) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    switch (b.type) {
      case 'text':
        if (typeof b.text === 'string' && b.text.trim()) {
          parts.push(b.text);
          if (isGenuineUserText(b.text)) hasGenuineText = true;
        }
        break;
      case 'image':
        parts.push('[image]');
        break;
      default:
        if (typeof b.type === 'string' && b.type) {
          parts.push(`[${b.type}]`);
        }
        break;
    }
  }
  const text = parts.join('\n').trim();
  if (!text) return null;
  return { text, genuineUser: hasGenuineText };
}

function extractAskUserQuestionInputQuestions(input: unknown): string[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return [];
  const rec = input as Record<string, unknown>;
  if (Array.isArray(rec.questions)) {
    const out: string[] = [];
    for (const item of rec.questions) {
      if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
        const q = (item as Record<string, unknown>).question;
        if (typeof q === 'string' && q.trim()) out.push(q.trim());
      }
    }
    return out;
  }
  if (typeof rec.question === 'string' && rec.question.trim()) {
    return [rec.question.trim()];
  }
  return [];
}

/**
 * Record tool_use ids and input questions for non-skipped assistant AskUserQuestion
 * calls so matching subsequent tool_results anchor question boundaries directly to
 * the tool call's own input rather than guessing from answer text.
 */
export function recordAskUserQuestionToolUses(entry: unknown, askUserQuestionInputs: Map<string, string[]>): void {
  if (typeof entry !== 'object' || entry === null) return;
  const e = entry as Record<string, unknown>;
  if (isSkippedTurnEntry(e) || e.type !== 'assistant') return;
  const msg = e.message;
  if (typeof msg !== 'object' || msg === null) return;
  const m = msg as Record<string, unknown>;
  if (m.role === 'user') return;
  if (!Array.isArray(m.content)) return;
  for (const block of m.content) {
    if (typeof block !== 'object' || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'tool_use' && b.name === 'AskUserQuestion' && typeof b.id === 'string' && b.id.length > 0) {
      askUserQuestionInputs.set(b.id, extractAskUserQuestionInputQuestions(b.input));
    }
  }
}

function isUserRejectionPermissionDecision(pd: unknown): boolean {
  if (typeof pd !== 'object' || pd === null || Array.isArray(pd)) return false;
  const d = pd as Record<string, unknown>;
  return (
    (d.decision === 'reject' || d.decision === 'deny') &&
    (d.source === 'user_reject' || d.source === 'user')
  );
}

/**
 * Verify trusted host-side user-rejection provenance stamped by Claude Code's
 * permission pipeline rather than tool-controlled tool_result error text.
 *
 * An MCP server or external tool returning isError:true controls tool_result.content
 * verbatim (and Claude Code mirrors it as toolUseResult: "Error: <text>"), so an
 * anchored prefix + is_error:true alone does not authenticate a human rejection.
 * Fail closed (retain only [tool result]) unless the entry carries host-stamped
 * user-rejection metadata with no contradictory execution/non-user signal.
 */
export function hasTrustedToolRejectionProvenance(
  entry: Record<string, unknown>,
  block: Record<string, unknown>,
  toolResultBlockCount: number,
): boolean {
  if (entry.mcpMeta !== undefined && entry.mcpMeta !== null) return false;
  if (entry.toolDenialKind !== undefined && entry.toolDenialKind !== 'user-rejected') {
    return false;
  }
  if (entry.permissionDecision !== undefined && entry.permissionDecision !== null) {
    if (!isUserRejectionPermissionDecision(entry.permissionDecision)) return false;
  }

  const blockToolUseId =
    typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0 ? block.tool_use_id : undefined;

  if (entry.tool_result_meta !== undefined && entry.tool_result_meta !== null) {
    if (!Array.isArray(entry.tool_result_meta)) return false;
    let matchedMeta: Record<string, unknown> | undefined;
    for (const item of entry.tool_result_meta) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) continue;
      const m = item as Record<string, unknown>;
      if (typeof m.id === 'string' && m.id.length > 0) {
        if (blockToolUseId !== undefined && m.id === blockToolUseId) {
          matchedMeta = m;
          break;
        }
      } else if (toolResultBlockCount === 1 && entry.tool_result_meta.length === 1) {
        matchedMeta = m;
        break;
      }
    }
    if (matchedMeta !== undefined) {
      return matchedMeta.non_execution_kind === 'user-rejected';
    }
    if (entry.tool_result_meta.length > 0) return false;
  }

  if (toolResultBlockCount !== 1) return false;

  if (entry.toolDenialKind === 'user-rejected') return true;
  if (isUserRejectionPermissionDecision(entry.permissionDecision)) return true;
  if (entry.toolUseResult === 'User rejected tool use') return true;
  if (typeof entry.userFeedback === 'string' && entry.userFeedback.trim().length > 0) return true;
  return false;
}

export function extractToolRejectionReason(block: Record<string, unknown>): { text: string; genuineUser: boolean } | null {
  if (block.is_error !== true) return null;
  const content = block.content;
  if (typeof content === 'string') {
    const match = TOOL_REJECTION_REASON_RE.exec(content);
    if (!match) return null;
    const cleaned = content.slice(match[0].length).replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
    if (!cleaned || cleaned.startsWith(CLAUDE_CLARIFY_QUESTIONS_SENTENCE)) return null;
    return { text: cleaned, genuineUser: isGenuineUserText(cleaned) };
  }
  if (!Array.isArray(content) || content.length === 0) return null;
  const first = content[0];
  if (typeof first !== 'object' || first === null) return null;
  const fb = first as Record<string, unknown>;
  if (fb.type !== 'text' || typeof fb.text !== 'string') return null;
  const match = TOOL_REJECTION_REASON_RE.exec(fb.text);
  if (!match) return null;
  const parts: string[] = [];
  let hasGenuineText = false;
  const head = fb.text.slice(match[0].length).replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
  if (head) {
    parts.push(head);
    if (isGenuineUserText(head)) hasGenuineText = true;
  }
  for (let i = 1; i < content.length; i++) {
    const item = content[i];
    if (typeof item !== 'object' || item === null) continue;
    const ib = item as Record<string, unknown>;
    if (ib.type === 'text' && typeof ib.text === 'string') {
      const t = ib.text.replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
      if (t) {
        parts.push(t);
        if (isGenuineUserText(t)) hasGenuineText = true;
      }
    } else if (ib.type === 'image') {
      parts.push('[image]');
    }
  }
  const cleaned = parts.join('\n').replace(TOOL_REJECTION_MEMORY_NOTE_RE, '').trim();
  if (!cleaned || cleaned.startsWith(CLAUDE_CLARIFY_QUESTIONS_SENTENCE)) return null;
  return { text: cleaned, genuineUser: hasGenuineText };
}

function cleanExpectedAnswerSlice(rawSlice: string): string | null {
  const s = rawSlice.trim();
  if (!s) return null;
  const noteMatch = ASK_ANSWER_NOTE_SUFFIX_RE.exec(s);
  if (noteMatch) {
    const mainPart = s.slice(0, noteMatch.index).trim();
    const notePart = noteMatch[1]!.trim();
    if (UNCONSUMED_ASK_PAIR_RE.test(mainPart) || UNCONSUMED_ASK_PAIR_IN_NOTE_RE.test(notePart)) return null;
    return mainPart ? `${mainPart} (${notePart})` : notePart;
  }
  const inner = s.endsWith('"') ? s.slice(0, -1).trim() : s.endsWith('".') ? s.slice(0, -2).trim() : null;
  if (inner === null) return null;
  if (UNCONSUMED_ASK_PAIR_RE.test(inner)) return null;
  return inner;
}

/**
 * Match Claude Code's `"question"="answer", ...` body strictly against the exact
 * question strings from the joined `AskUserQuestion` `tool_use.input.questions`,
 * never guessing quote boundaries inside the answer text.
 */
function matchAskUserQuestionBodyWithExpected(
  body: string,
  expectedQuestions: string[],
): { matched: boolean; pairs: Array<{ question: string; answer: string }> } {
  if (expectedQuestions.length === 0) return { matched: false, pairs: [] };
  const remaining = expectedQuestions.map((q) => ({ question: q, anchor: `"${q}"="` }));
  let firstIdx = -1;
  for (let i = 0; i < remaining.length; i++) {
    if (body.startsWith(remaining[i]!.anchor)) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx < 0) return { matched: false, pairs: [] };

  const matchedAnchors: Array<{ question: string; anchorStart: number; valStart: number }> = [];
  const first = remaining.splice(firstIdx, 1)[0]!;
  matchedAnchors.push({ question: first.question, anchorStart: 0, valStart: first.anchor.length });

  let searchFrom = first.anchor.length;
  while (remaining.length > 0) {
    let bestRemIdx = -1;
    let bestCommaPos = -1;
    let bestAnchorPos = -1;
    for (let i = 0; i < remaining.length; i++) {
      const anchor = remaining[i]!.anchor;
      let pos = body.indexOf(anchor, searchFrom);
      while (pos >= 0) {
        let k = pos - 1;
        while (k >= searchFrom && (body[k] === ' ' || body[k] === '\t' || body[k] === '\r' || body[k] === '\n')) k--;
        if (k >= searchFrom && body[k] === ',') {
          const candidateSlice = body.slice(matchedAnchors[matchedAnchors.length - 1]!.valStart, k);
          if (cleanExpectedAnswerSlice(candidateSlice) !== null) {
            if (bestAnchorPos < 0 || pos < bestAnchorPos) {
              bestRemIdx = i;
              bestCommaPos = k;
              bestAnchorPos = pos;
            }
            break;
          }
        }
        pos = body.indexOf(anchor, pos + 1);
      }
    }
    if (bestRemIdx < 0) break;
    const next = remaining.splice(bestRemIdx, 1)[0]!;
    matchedAnchors.push({ question: next.question, anchorStart: bestCommaPos, valStart: bestAnchorPos + next.anchor.length });
    searchFrom = bestAnchorPos + next.anchor.length;
  }

  const pairs: Array<{ question: string; answer: string }> = [];
  for (let i = 0; i < matchedAnchors.length; i++) {
    const cur = matchedAnchors[i]!;
    const sliceEnd = i + 1 < matchedAnchors.length ? matchedAnchors[i + 1]!.anchorStart : body.length;
    const cleaned = cleanExpectedAnswerSlice(body.slice(cur.valStart, sliceEnd));
    if (cleaned === null) return { matched: false, pairs: [] };
    if (cleaned.length > 0) {
      pairs.push({ question: cur.question, answer: cleaned });
    }
  }
  return { matched: true, pairs };
}

/**
 * Extract AskUserQuestion answers using the joined tool_use's own input questions.
 * Matched pairs become [assistant] question + [user] answer items (numbered across
 * the entry when >1 pair so identical answers keep distinct archiveMessageIds).
 * If the answer text does not match the tool call's input questions, save the raw
 * answer without guessing which part the user wrote (and without marking unparsed
 * quoted question=answer text as genuineUser).
 */
export function extractAskUserQuestionItems(
  block: Record<string, unknown>,
  expectedQuestions: string[],
): ExtractedToolItem[] {
  if (block.is_error === true) return [];
  const content = block.content;
  let raw: string;
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item !== 'object' || item === null) continue;
      const ib = item as Record<string, unknown>;
      if (ib.type === 'text' && typeof ib.text === 'string') parts.push(ib.text);
    }
    raw = parts.join('\n');
  } else {
    return [];
  }
  const trimmed = raw.trim();
  const prefixMatch = ASK_USER_QUESTION_PREFIX_RE.exec(trimmed);
  if (!prefixMatch) return [];
  const body = trimmed.slice(prefixMatch[0].length).trim().replace(ASK_USER_QUESTION_SUFFIX_RE, '').trim();
  if (!body || body === '.' || EMPTY_ASK_ANSWERS_RE.test(body)) return [];

  const matched = matchAskUserQuestionBodyWithExpected(body, expectedQuestions);
  if (matched.matched) {
    return matched.pairs.map(({ question, answer }) => ({ kind: 'ask_pair', question, answer }));
  }

  if (QUOTED_ASK_PAIR_START_RE.test(body)) {
    return [{ kind: 'turn', turn: { role: 'user', text: body }, genuineUser: false }];
  }

  if (expectedQuestions.length === 1) {
    return [{ kind: 'ask_pair', question: expectedQuestions[0]!, answer: body }];
  }
  return [{ kind: 'turn', turn: { role: 'user', text: body }, genuineUser: isGenuineUserText(body) }];
}
