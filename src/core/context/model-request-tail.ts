/**
 * Ephemeral per-turn dynamic tail injection for OpenClaw before_model_request
 * wire payloads across Google Gemini (generateContent + Interactions),
 * Anthropic Messages, OpenAI Responses + Chat Completions, and OpenClaw CLI.
 *
 * Keeps systemInstruction / system_instruction / system / instructions and all
 * prior conversation turns 100% byte-identical for provider prompt caching,
 * never mutates caller-owned objects in place, never touches protected tool/
 * model fields, and fails safe (applied: false, zero throw) on unknown shapes.
 */

export const TURN_TAIL_OPEN_TAG = '<gbrain_turn_context>';
export const TURN_TAIL_CLOSE_TAG = '</gbrain_turn_context>';

/** Protected request keys OpenClaw before_model_request forbids mutating. */
export const MODEL_REQUEST_PROTECTED_FIELDS = [
  'tools',
  'tool_choice',
  'toolChoice',
  'toolConfig',
  'functions',
  'function_call',
  'model',
  'access_programs',
] as const;

export type ModelRequestWireFormat =
  | 'google-generate-content'
  | 'google-interactions'
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'openclaw-cli'
  | 'unknown';

export interface InjectDynamicTailInput {
  runtime?: 'embedded' | 'cli' | string;
  provider?: string;
  model?: string;
  payload: unknown;
  dynamicTail: string;
}

export interface InjectDynamicTailResult {
  applied: boolean;
  format: ModelRequestWireFormat;
  payload: unknown;
  alreadyPresent?: boolean;
  reason?: string;
}

type PlainRecord = Record<string, unknown>;

function isPlainRecord(value: unknown): value is PlainRecord {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

/**
 * Render-local tag-collision escaper: neutralizes literal wrapper tags inside
 * untrusted dynamic content before framing without mutating global sanitizer
 * patterns.
 */
export function escapeTurnTailTagCollisions(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw.replace(/<(\/?gbrain_turn_context)(?=[\s>/]|$)/gi, '&lt;$1');
}

/** Wrap non-empty dynamic turn context in escaped <gbrain_turn_context> tags. */
export function formatEphemeralTurnTail(rawBody: string): string {
  if (typeof rawBody !== 'string') return '';
  const trimmed = rawBody.trim();
  if (!trimmed) return '';
  return `${TURN_TAIL_OPEN_TAG}\n${escapeTurnTailTagCollisions(trimmed)}\n${TURN_TAIL_CLOSE_TAG}`;
}

/** Snapshot of protected fields (matching OpenClaw model-request-hook check). */
export function snapshotProtectedModelRequestFields(payload: unknown): string {
  if (!isPlainRecord(payload)) return '[]';
  const cfg = isPlainRecord(payload.config) ? payload.config : {};
  const out: unknown[] = [];
  for (const container of [payload, cfg]) {
    for (const key of MODEL_REQUEST_PROTECTED_FIELDS) {
      out.push(Reflect.get(container, key));
    }
  }
  const genCfg = isPlainRecord(payload.generation_config) ? payload.generation_config : undefined;
  out.push(genCfg ? Reflect.get(genCfg, 'tool_choice') : undefined);
  return JSON.stringify(out);
}

function isGoogleProvider(provider?: string): boolean {
  return typeof provider === 'string' && /(google|gemini|vertex)/i.test(provider);
}

function isAnthropicProvider(provider?: string): boolean {
  return typeof provider === 'string' && /(anthropic|claude)/i.test(provider);
}

function isNativeOpenAiProvider(provider?: string): boolean {
  return typeof provider === 'string' && /^(openai|azure-openai|openai-codex)/i.test(provider.trim());
}

function isOpenAiCompatProvider(provider?: string): boolean {
  return typeof provider === 'string' && /(openai|azure|openrouter|xai|groq|mistral|deepseek|together|fireworks|cerebras|ollama|vllm|lmstudio|fixture)/i.test(provider);
}

function alreadyHasTailInText(text: unknown, wrappedTail: string): boolean {
  return typeof text === 'string' && text.includes(wrappedTail);
}

function isGoogleInteractionsPayload(payload: PlainRecord, provider?: string): boolean {
  if (typeof payload.model !== 'string' || !Array.isArray(payload.input)) {
    return false;
  }
  if ('system_instruction' in payload || 'previous_interaction_id' in payload) return true;
  if (isGoogleProvider(provider) && (typeof payload.store === 'boolean' || typeof payload.stream === 'boolean')) return true;
  return payload.input.some(
    (item) =>
      isPlainRecord(item) &&
      (item.type === 'user_input' || item.type === 'model_output' || item.type === 'function_result'),
  );
}

function injectGoogleGenerateContent(
  payload: PlainRecord,
  wrappedTail: string,
  nestedUnderRequest: boolean,
): InjectDynamicTailResult {
  const holder = nestedUnderRequest ? (payload.request as PlainRecord) : payload;
  const contents = holder.contents as unknown[];
  const last = contents.length > 0 ? contents[contents.length - 1] : undefined;
  if (isPlainRecord(last) && Array.isArray(last.parts)) {
    const lastPart = last.parts[last.parts.length - 1];
    if (isPlainRecord(lastPart) && alreadyHasTailInText(lastPart.text, wrappedTail)) {
      return { applied: true, format: 'google-generate-content', payload, alreadyPresent: true };
    }
  }
  const nextContents = contents.slice();
  const lastHasFunctionResponse =
    isPlainRecord(last) &&
    Array.isArray(last.parts) &&
    last.parts.some((part) => isPlainRecord(part) && 'functionResponse' in part);
  if (isPlainRecord(last) && last.role === 'user' && Array.isArray(last.parts) && !lastHasFunctionResponse) {
    nextContents[nextContents.length - 1] = {
      ...last,
      parts: [...last.parts, { text: wrappedTail }],
    };
  } else {
    nextContents.push({
      role: 'user',
      parts: [{ text: wrappedTail }],
    });
  }
  const nextPayload = nestedUnderRequest
    ? { ...payload, request: { ...holder, contents: nextContents } }
    : { ...payload, contents: nextContents };
  return { applied: true, format: 'google-generate-content', payload: nextPayload };
}

function hasNonEmptyStringField(obj: PlainRecord, key: string): boolean {
  const v = obj[key];
  return typeof v === 'string' && v.trim().length > 0;
}

function injectGoogleInteractions(payload: PlainRecord, wrappedTail: string): InjectDynamicTailResult {
  if (payload.store !== false || hasNonEmptyStringField(payload, 'previous_interaction_id')) {
    return { applied: false, format: 'google-interactions', payload, reason: 'stateful_server_thread' };
  }
  const input = payload.input as unknown[];
  const last = input.length > 0 ? input[input.length - 1] : undefined;
  if (isPlainRecord(last) && last.type === 'user_input' && Array.isArray(last.content)) {
    const lastBlock = last.content[last.content.length - 1];
    if (isPlainRecord(lastBlock) && lastBlock.type === 'text' && alreadyHasTailInText(lastBlock.text, wrappedTail)) {
      return { applied: true, format: 'google-interactions', payload, alreadyPresent: true };
    }
    const nextInput = input.slice();
    nextInput[nextInput.length - 1] = {
      ...last,
      content: [...last.content, { type: 'text', text: wrappedTail }],
    };
    return { applied: true, format: 'google-interactions', payload: { ...payload, input: nextInput } };
  }
  const nextInput = [...input, { type: 'user_input', content: [{ type: 'text', text: wrappedTail }] }];
  return { applied: true, format: 'google-interactions', payload: { ...payload, input: nextInput } };
}

function hasTrailingSystemCacheControl(messages: unknown[], tailStart: number): boolean {
  for (let i = tailStart; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isPlainRecord(msg)) continue;
    if (msg.cache_control != null) return true;
    if (Array.isArray(msg.content) && msg.content.some((block) => isPlainRecord(block) && block.cache_control != null)) {
      return true;
    }
  }
  return false;
}

function hasActiveTurnScopedSystemBeforeTail(messages: unknown[], tailStart: number): boolean {
  for (let i = tailStart - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!isPlainRecord(msg)) continue;
    if (msg.role === 'user') return false;
    if (msg.role === 'system' && msg.clear_at === 'next_user_message') return true;
  }
  return false;
}

function isPausedAssistantServerToolTurn(message: unknown): boolean {
  if (!isPlainRecord(message) || message.role !== 'assistant' || !Array.isArray(message.content)) {
    return false;
  }
  return message.content.some(
    (block) =>
      isPlainRecord(block) &&
      (block.type === 'server_tool_use' ||
        block.type === 'mcp_tool_use' ||
        (typeof block.type === 'string' && block.type.endsWith('_tool_result'))),
  );
}

function injectAnthropicMessages(payload: PlainRecord, wrappedTail: string): InjectDynamicTailResult {
  const messages = payload.messages as unknown[];
  const nextMessages = messages.slice();
  let tailStart = nextMessages.length;
  while (tailStart > 0) {
    const candidate = nextMessages[tailStart - 1];
    if (isPlainRecord(candidate) && candidate.role === 'system') {
      tailStart -= 1;
    } else {
      break;
    }
  }
  if (hasTrailingSystemCacheControl(nextMessages, tailStart)) {
    return { applied: false, format: 'anthropic-messages', payload, reason: 'anthropic_trailing_system_cache_control' };
  }
  const targetIdx = tailStart - 1;
  const target = targetIdx >= 0 ? nextMessages[targetIdx] : undefined;
  if (isPlainRecord(target) && target.role === 'user') {
    if (typeof target.content === 'string') {
      if (alreadyHasTailInText(target.content, wrappedTail)) {
        return { applied: true, format: 'anthropic-messages', payload, alreadyPresent: true };
      }
      const blocks = target.content.length > 0
        ? [{ type: 'text', text: target.content }, { type: 'text', text: wrappedTail }]
        : [{ type: 'text', text: wrappedTail }];
      nextMessages[targetIdx] = { ...target, content: blocks };
      return { applied: true, format: 'anthropic-messages', payload: { ...payload, messages: nextMessages } };
    }
    if (Array.isArray(target.content)) {
      const lastBlock = target.content[target.content.length - 1];
      if (isPlainRecord(lastBlock) && lastBlock.type === 'text' && alreadyHasTailInText(lastBlock.text, wrappedTail)) {
        return { applied: true, format: 'anthropic-messages', payload, alreadyPresent: true };
      }
      nextMessages[targetIdx] = {
        ...target,
        content: [...target.content, { type: 'text', text: wrappedTail }],
      };
      return { applied: true, format: 'anthropic-messages', payload: { ...payload, messages: nextMessages } };
    }
    return { applied: false, format: 'unknown', payload, reason: 'unrecognized_anthropic_content' };
  }
  if (hasActiveTurnScopedSystemBeforeTail(nextMessages, tailStart)) {
    return { applied: false, format: 'anthropic-messages', payload, reason: 'anthropic_active_clear_at_boundary' };
  }
  if (isPausedAssistantServerToolTurn(target)) {
    return { applied: false, format: 'anthropic-messages', payload, reason: 'anthropic_paused_assistant_turn' };
  }
  nextMessages.splice(tailStart, 0, { role: 'user', content: [{ type: 'text', text: wrappedTail }] });
  return { applied: true, format: 'anthropic-messages', payload: { ...payload, messages: nextMessages } };
}

function injectOpenAiResponses(
  payload: PlainRecord,
  wrappedTail: string,
  provider?: string,
): InjectDynamicTailResult {
  // OpenAI Responses API defaults store to true when omitted; require explicit
  // store === false alongside no previous_response_id/conversation so the
  // ephemeral tail is never persisted into a remote stored response.
  if (
    payload.store !== false ||
    hasNonEmptyStringField(payload, 'previous_response_id') ||
    hasNonEmptyStringField(payload, 'conversation') ||
    isPlainRecord(payload.conversation)
  ) {
    return { applied: false, format: 'openai-responses', payload, reason: 'stateful_server_thread' };
  }
  if (typeof payload.input === 'string') {
    if (alreadyHasTailInText(payload.input, wrappedTail)) {
      return { applied: true, format: 'openai-responses', payload, alreadyPresent: true };
    }
    const content = payload.input.length > 0
      ? [{ type: 'input_text', text: payload.input }, { type: 'input_text', text: wrappedTail }]
      : [{ type: 'input_text', text: wrappedTail }];
    return {
      applied: true,
      format: 'openai-responses',
      payload: { ...payload, input: [{ type: 'message', role: 'user', content }] },
    };
  }
  const input = payload.input as unknown[];
  const last = input.length > 0 ? input[input.length - 1] : undefined;
  const nextInput = input.slice();
  if (isPlainRecord(last) && last.role === 'user' && (last.type === 'message' || last.type === undefined)) {
    if (Array.isArray(last.content)) {
      const lastPart = last.content[last.content.length - 1];
      if (isPlainRecord(lastPart) && (lastPart.type === 'input_text' || lastPart.type === 'text') && alreadyHasTailInText(lastPart.text, wrappedTail)) {
        return { applied: true, format: 'openai-responses', payload, alreadyPresent: true };
      }
      nextInput[nextInput.length - 1] = {
        ...last,
        content: [...last.content, { type: 'input_text', text: wrappedTail }],
      };
      return { applied: true, format: 'openai-responses', payload: { ...payload, input: nextInput } };
    }
    if (typeof last.content === 'string') {
      if (alreadyHasTailInText(last.content, wrappedTail)) {
        return { applied: true, format: 'openai-responses', payload, alreadyPresent: true };
      }
      const content = last.content.length > 0
        ? [{ type: 'input_text', text: last.content }, { type: 'input_text', text: wrappedTail }]
        : [{ type: 'input_text', text: wrappedTail }];
      nextInput[nextInput.length - 1] = { ...last, content };
      return { applied: true, format: 'openai-responses', payload: { ...payload, input: nextInput } };
    }
  }
  if (isPlainRecord(last) && Array.isArray(last.content)) {
    const lastPart = last.content[last.content.length - 1];
    if (isPlainRecord(lastPart) && (lastPart.type === 'input_text' || lastPart.type === 'text') && alreadyHasTailInText(lastPart.text, wrappedTail)) {
      return { applied: true, format: 'openai-responses', payload, alreadyPresent: true };
    }
  }
  const usesDeveloper =
    isNativeOpenAiProvider(provider) ||
    input.some((item) => isPlainRecord(item) && item.role === 'developer');
  nextInput.push({
    type: 'message',
    role: usesDeveloper ? 'developer' : 'user',
    content: [{ type: 'input_text', text: wrappedTail }],
  });
  return { applied: true, format: 'openai-responses', payload: { ...payload, input: nextInput } };
}

function injectOpenAiCompletions(payload: PlainRecord, wrappedTail: string): InjectDynamicTailResult {
  if (payload.store === true) {
    return { applied: false, format: 'openai-completions', payload, reason: 'stateful_server_thread' };
  }
  const messages = payload.messages as unknown[];
  const last = messages.length > 0 ? messages[messages.length - 1] : undefined;
  const nextMessages = messages.slice();
  if (isPlainRecord(last) && last.role === 'user') {
    if (typeof last.content === 'string') {
      if (alreadyHasTailInText(last.content, wrappedTail)) {
        return { applied: true, format: 'openai-completions', payload, alreadyPresent: true };
      }
      nextMessages[nextMessages.length - 1] = {
        ...last,
        content: last.content.length > 0 ? `${last.content}\n\n${wrappedTail}` : wrappedTail,
      };
      return { applied: true, format: 'openai-completions', payload: { ...payload, messages: nextMessages } };
    }
    if (Array.isArray(last.content)) {
      const lastPart = last.content[last.content.length - 1];
      if (isPlainRecord(lastPart) && lastPart.type === 'text' && alreadyHasTailInText(lastPart.text, wrappedTail)) {
        return { applied: true, format: 'openai-completions', payload, alreadyPresent: true };
      }
      nextMessages[nextMessages.length - 1] = {
        ...last,
        content: [...last.content, { type: 'text', text: wrappedTail }],
      };
      return { applied: true, format: 'openai-completions', payload: { ...payload, messages: nextMessages } };
    }
    return { applied: false, format: 'unknown', payload, reason: 'unrecognized_openai_content' };
  }
  nextMessages.push({ role: 'user', content: wrappedTail });
  return { applied: true, format: 'openai-completions', payload: { ...payload, messages: nextMessages } };
}

function isAnthropicSystemMessage(message: unknown): boolean {
  if (!isPlainRecord(message) || message.role !== 'system') return false;
  if (message.clear_at != null || message.output_config != null || message.cache_control != null) return true;
  if (Array.isArray(message.content)) {
    return message.content.some(
      (block) =>
        isPlainRecord(block) &&
        (block.type === 'tool_addition' || block.type === 'tool_removal' || block.cache_control != null),
    );
  }
  return false;
}

function messagesUseSystemOrDeveloperRole(messages: unknown[]): boolean {
  return messages.some(
    (m) => isPlainRecord(m) && (m.role === 'developer' || (m.role === 'system' && !isAnthropicSystemMessage(m))),
  );
}

function messagesContainAnthropicBlocks(messages: unknown[]): boolean {
  for (const m of messages) {
    if (isAnthropicSystemMessage(m)) return true;
    if (!isPlainRecord(m) || !Array.isArray(m.content)) continue;
    for (const block of m.content) {
      if (!isPlainRecord(block)) continue;
      if (
        block.type === 'tool_result' ||
        block.type === 'tool_use' ||
        block.type === 'server_tool_use' ||
        block.type === 'mcp_tool_use' ||
        block.type === 'tool_addition' ||
        block.type === 'tool_removal' ||
        (typeof block.type === 'string' && block.type.endsWith('_tool_result')) ||
        'cache_control' in block
      ) {
        return true;
      }
    }
  }
  return false;
}

function isAnthropicMessagesPayload(payload: PlainRecord, provider?: string): boolean {
  const messages = payload.messages as unknown[];
  if (isAnthropicProvider(provider)) return true;
  const hasTopLevelSystem = 'system' in payload && !messagesUseSystemOrDeveloperRole(messages);
  if (isOpenAiCompatProvider(provider) && !hasTopLevelSystem) return false;
  if (hasTopLevelSystem) return true;
  return messagesContainAnthropicBlocks(messages);
}

/**
 * Inject a dynamic per-turn tail into an outgoing provider request payload.
 * Pure and fail-safe: returns applied: false on unrecognized payload shapes
 * without mutating the input or throwing.
 */
export function injectDynamicTailIntoModelRequest(input: InjectDynamicTailInput): InjectDynamicTailResult {
  const wrappedTail = formatEphemeralTurnTail(input.dynamicTail);
  if (!wrappedTail) {
    return { applied: false, format: 'unknown', payload: input.payload, reason: 'empty_tail' };
  }
  if (!isPlainRecord(input.payload)) {
    return { applied: false, format: 'unknown', payload: input.payload, reason: 'non_object_payload' };
  }
  const payload = input.payload;

  if (input.runtime === 'cli') {
    if (typeof payload.prompt !== 'string') {
      return { applied: false, format: 'unknown', payload, reason: 'unrecognized_cli_payload' };
    }
    const existing = typeof payload.appendContext === 'string' ? payload.appendContext : '';
    if (alreadyHasTailInText(existing, wrappedTail)) {
      return { applied: true, format: 'openclaw-cli', payload, alreadyPresent: true };
    }
    return {
      applied: true,
      format: 'openclaw-cli',
      payload: { ...payload, appendContext: existing ? `${existing}\n\n${wrappedTail}` : wrappedTail },
    };
  }

  if (Array.isArray(payload.contents)) {
    return injectGoogleGenerateContent(payload, wrappedTail, false);
  }
  if (isPlainRecord(payload.request) && Array.isArray(payload.request.contents)) {
    return injectGoogleGenerateContent(payload, wrappedTail, true);
  }

  if (isGoogleInteractionsPayload(payload, input.provider)) {
    return injectGoogleInteractions(payload, wrappedTail);
  }

  if (
    Array.isArray(payload.input) ||
    (typeof payload.input === 'string' && (isOpenAiCompatProvider(input.provider) || 'instructions' in payload || 'prompt_cache_key' in payload))
  ) {
    return injectOpenAiResponses(payload, wrappedTail, input.provider);
  }

  if (Array.isArray(payload.messages)) {
    if (isAnthropicMessagesPayload(payload, input.provider)) {
      return injectAnthropicMessages(payload, wrappedTail);
    }
    return injectOpenAiCompletions(payload, wrappedTail);
  }

  return { applied: false, format: 'unknown', payload, reason: 'unrecognized_payload_shape' };
}
