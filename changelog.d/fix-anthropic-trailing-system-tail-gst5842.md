---
important: regression
---

**Fix Anthropic direct-API HTTP 400 failures when OpenClaw appends a trailing turn-scoped system message.**

### Fixed
- Updated `injectAnthropicMessages` in `src/core/context/model-request-tail.ts` to walk backward past trailing system-role entries (such as OpenClaw's turn-scoped `clear_at` runtime context) and append the ephemeral `<gbrain_turn_context>` block into the preceding user-role message, or insert a new user-role message immediately before the trailing system entries when no user message precedes them, while keeping retrieved brain context strictly at user privilege and preserving prior `cache_control` markers and caller immutability.
- Skipped tail injection safely when a paused assistant continuation has an active prior `clear_at` system boundary that a synthetic user message would clear, or when a trailing system message carries its own `cache_control` breakpoint, keeping `src/openclaw-context-engine.ts` Layout A intact on unaffected turns and sessions.
- Updated `isAnthropicMessagesPayload` to recognize Anthropic mid-conversation system-role entries carrying `clear_at`, `output_config`, `cache_control`, `tool_addition`, or `tool_removal` blocks when no explicit provider hint is passed, so those requests route to the Anthropic Messages injector instead of OpenAI Chat Completions.
- Added regression coverage for single and multiple trailing `clear_at` system messages, string and block-array user turns with `cache_control`, assistant-only and system-only histories, directive-only `output_config` and tool-change system entries, paused-turn `clear_at` boundaries, trailing cached system messages, providerless format autodetection, and end-to-end `before_model_request` plugin hook delivery.
