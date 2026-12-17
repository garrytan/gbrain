**Add an optional, default-off ephemeral voice delivery hint instruction block for OpenClaw setup with clean uninstall, doctor drift checks, plain-language guide, and withheld instruction evaluation cases.**

### Added
- Add a standalone 10-line managed block (`src/core/setup/voice-hint-block.ts`) behind a dual activation gate requiring both a verified voice-capable harness (`openclaw`) and explicit `--voice-hint` opt-in recorded in a locked setup ledger, keeping plain installs across `init`, `setup`, `bootstrap`, `AGENTS.md`, `brain-first`, default MCP instructions, and `doctor` JSON byte-for-byte unchanged.
- Support clean opt-out and removal via `--no-voice-hint` and `--remove` without resurrecting disabled blocks or touching surrounding user text, with fail-closed refusals on unsupported harnesses and hand-edited damaged markers.
- Surface drift and damaged-marker status in `gbrain doctor --only harness_wiring` only when a voice-hint block is recorded or present.
- Add unit and CLI lifecycle tests (`test/setup-voice-hint-block.test.ts`), twelve withheld instruction evaluation cases including synthetic varying-delivery versus constant-control mixed-cue abstention cells (`evals/harness-instructions/voice-hint-cases.jsonl`), and a plain-language user guide (`docs/guides/voice-hint.md`).
