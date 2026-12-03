**Scope the HTTP behavior-change notice provider-redaction test to the chat-fallback-chain item so release notices that mention OpenAI pass.**

### Fixed
- Scoped the `openai` provider-leak check in `test/behavior-change-notice.test.ts` to the `v0.60.68.0` chat-fallback-chain item while preserving full-disclosure checks against leaking configured fallback entries or local chain text.
