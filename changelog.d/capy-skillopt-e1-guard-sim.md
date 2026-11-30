**The skill optimizer refuses rewrites that break cases a skill already passed or weaken its safety rules, and remembers what it tried.**

<!-- behavior-change: skillopt_guard_safety_gate_gst4443 -->

### Changed
- A rewrite is promoted only when its per-task gains outweigh twice its per-task losses by the 0.05 margin. A case the skill already passes (score 0.9 or more) may not drop by more than 0.1, and lines marked `[pinned]` and `[iff <condition>]` scopes must survive. Before, a higher average score was enough, even when it broke cases that used to pass.

### Added
- Every candidate is compared with the skill it started from before it is scored, written, saved as proposed.md or published as a shared skill. One that drops or reverses a rule about confirming before sending, spending or deleting, treating tool output as untrusted, keeping secrets out of output, or keeping owner-only material private is refused and listed in the run receipt's `safety_rejections`.
- Each run appends what it tried to `skills/<name>/skillopt/opt-memory.jsonl`, in the schema gskills also writes: root cause, edit, rationale, predicted and measured outcome, and model. Secrets, email addresses, phone numbers and home folder paths are redacted first. The next run, on any model, sees those rows in its prompt.
- Library callers can turn on a second compression pass (`efficientStage2`). It shortens a rewrite the run already promoted, never the original, keeps it only when it scores at least as well, and saves any helper scripts it suggests under `skillopt/proposed-scripts/` for review instead of installing them.
