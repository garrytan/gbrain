---
important: regression
---
**Prevent OpenClaw 2026.12.4 double-assemble turns from falsely degrading prompt caching or duplicating turn context, and declare conversationAccess in openclaw.plugin.json.**

### Fixed
- Track pre-turn history boundary digests and prompt signatures in `TurnTailCoordinator` so OpenClaw 2026.12.4 same-turn double `assemble()` calls without `turnId` or `runId` stay in Layout A (`model_request`) instead of degrading to `prompt_build` on Turn 1 and writing `<gbrain_turn_context>` into stored transcripts.
- Gate `TurnTailCoordinator.resolveForModelRequest()` strictly on `effectiveMode === "model_request"` and preserve `deliveredByPromptBuild` and `deliveredByModelRequest` across same-turn re-assembles so `before_prompt_build` and `before_model_request` never double-inject on the same turn while genuine missed-delivery fallback still works across turns.
- Declare `contracts.conversationAccess: ["read"]` in `openclaw.plugin.json` (and the real e2e plugin fixture) and document enabling `hooks.allowConversationAccess: true` alongside `hooks.allowModelRequest: true` for OpenClaw `>= 2026.12.4`.
