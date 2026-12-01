New eval, preregistered and not yet run: past-chat-actions.

- [docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md](docs/benchmarks/2026-11-30-past-chat-actions-preregistration.md)
  preregisters a test of whether an agent finishes more personal tasks (orders, bookings, messages) correctly when it
  reads its past conversations through gbrain's memory tools than when it can only list, grep and read the same files.
  Tasks run in invented worlds whose needed facts appear only inside past conversations, readers are Claude Opus 5.5 in
  Claude Code, GPT-6.2 Sol in Codex and particle-1 in the repository's agent loop, and a deterministic grader scores the
  end state of the task services, never the trace. Its registry entry is
  `docs/benchmarks/preregistrations.d/past-chat-actions.json`.
- [eval/runner/past-chat-actions/leak-check.ts](eval/runner/past-chat-actions/leak-check.ts) fails a world when a gold
  fact appears in a conversation title, a file or folder name, a task's text or a tool's description or input schema, or
  in no conversation at all; its keyless test checks every committed world, starting with
  `eval/data/past-chat-actions-v1/fixture-world.json`.
