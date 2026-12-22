/**
 * chat-input-estimate — the pre-flight input-token estimate `gateway.chat()`
 * reserves against the budget tracker before the SDK has counted anything.
 *
 * Heuristic (~4 chars/token). Everything the provider tokenizes as prompt is
 * counted: the system prompt, every text block, tool-call inputs and
 * tool-result outputs in the history, and the tool definitions (name,
 * description and JSON schema) — a tool-heavy subagent turn used to be
 * estimated from its text blocks alone, so a prompt that had already crossed
 * a model's long-prompt pricing threshold (#6448 item 1) was reserved at the
 * base tier. Cap math stays best-effort; `record()` settles the exact count.
 */

import { repairToolPairing } from './gateway-tool-pairing.ts';
import type { ChatOpts } from './gateway.ts';

export interface ChatInputEstimateOpts {
  system?: string;
  messages?: Array<{ content?: unknown }>;
  tools?: Array<{ name?: string; description?: string; inputSchema?: unknown }>;
}

export const CHAT_INPUT_CHARS_PER_TOKEN = 4;

function jsonChars(value: unknown): number {
  if (value === undefined || value === null) return 0;
  if (typeof value === 'string') return value.length;
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return String(value).length;
  }
}

export function estimateChatInputTokens(opts: ChatInputEstimateOpts): number {
  let chars = (opts.system ?? '').length;
  for (const m of opts.messages ?? []) {
    if (typeof m.content === 'string') {
      chars += m.content.length;
      continue;
    }
    if (!Array.isArray(m.content)) continue;
    for (const block of m.content as Array<Record<string, unknown>>) {
      if (typeof block?.text === 'string') chars += block.text.length;
      if (block?.type === 'tool-call') chars += jsonChars(block.input) + jsonChars(block.toolName);
      if (block?.type === 'tool-result') chars += jsonChars(block.output);
    }
  }
  for (const tool of opts.tools ?? []) {
    chars += jsonChars(tool.name) + jsonChars(tool.description) + jsonChars(tool.inputSchema);
  }
  return Math.ceil(chars / CHAT_INPUT_CHARS_PER_TOKEN);
}

/** Tokens a provider adds around a prompt, and the prompt of its own it adds when there are tools (measured: 10 and 550). */
const FRAMING_TOKENS = 64;
const TOOL_PROMPT_TOKENS = 1024;
const MEASURED_BLOCKS = new Set(['text', 'reasoning', 'tool-call', 'tool-result']);
/** Provider options that add no input of their own. Any other may: OpenAI `instructions` or `previousResponseId`, Google `cachedContent`, Anthropic `mcpServers`. */
const OPTIONS_WITHOUT_INPUT = new Set(['cacheControl', 'promptCacheKey', 'promptCacheRetention', 'thinking', 'thinkingConfig', 'effort', 'reasoning',
  'reasoningEffort', 'reasoning_effort', 'reasoningSummary', 'textVerbosity', 'sendReasoning', 'parallelToolCalls', 'disableParallelToolUse',
  'safetySettings', 'store', 'metadata', 'user', 'stream']);
/** Provider state a block may carry back in full. Any other may name stored content, as OpenAI's `itemId` does. */
const STATE_SENT_IN_FULL = new Set([...OPTIONS_WITHOUT_INPUT, 'signature', 'redactedData', 'thoughtSignature']);

const onlyHas = (options: Record<string, unknown> | undefined, known: Set<string>) =>
  Object.values(options ?? {}).every(fields => Object.keys(fields ?? {}).every(key => known.has(key)));

/**
 * The most input tokens this prompt can bill: every token covers at least one UTF-8 byte (as in
 * `embedRequestMaxInputTokens`), and the JSON around each message, block and tool covers what the provider adds there.
 * Infinity when the prompt has a part that cannot be measured here, so a caller that needs a bound refuses.
 */
export function chatInputTokenCeiling(opts: Pick<ChatOpts, 'system' | 'messages' | 'tools' | 'responseSchema' | 'providerOptions'>, modelStr: string): number {
  // The CLI adds its own prompt, and may load the user's memory files.
  if (/^\s*claude-cli\s*[:/]/i.test(modelStr) || !onlyHas(opts.providerOptions, OPTIONS_WITHOUT_INPUT)) return Infinity;
  if (opts.messages.some(m => typeof m.content !== 'string'
    && !m.content.every(block => MEASURED_BLOCKS.has(block.type) && onlyHas(block.providerMetadata, STATE_SENT_IN_FULL)))) return Infinity;
  let prompt: string;
  try {
    prompt = JSON.stringify([opts.system, repairToolPairing(opts.messages), opts.tools, opts.responseSchema]);
  } catch {
    return Infinity; // a BigInt or a cycle, which the gateway sends in a form of its own
  }
  // Some tokenizers count the compatibility form, where one ligature can become a phrase.
  return Math.max(Buffer.byteLength(prompt), Buffer.byteLength(prompt.normalize('NFKC'))) + FRAMING_TOKENS + (opts.tools?.length ? TOOL_PROMPT_TOKENS : 0);
}
