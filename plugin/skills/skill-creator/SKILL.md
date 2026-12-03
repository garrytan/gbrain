---
name: skill-creator
version: 1.0.0
description: |
  Create or improve a skill: draft, gbrain skills check (lint, secrets, routing,
  overlap), activate; improve with evolve, diff and undo. Updates manifest and
  resolver in a project folder.
triggers:
  - "create a skill"
  - "new skill"
  - "improve this skill"
tools:
  - search
  - list_pages
mutating: true
when_to_use: "Use when the user asks: \"create a skill\", \"new skill\", \"improve this skill\"."
---

# Skill Creator

## Contract

This skill guarantees:
- A new or changed skill goes live only through `gbrain skills activate` after `gbrain skills check` (an advisory read first); activate saves into the `gbrain skills save-dir` folder and logs the save
- MECE: an overlap advisory means evolving the existing skill, not adding a second one
- In a `project` or `gbrain_repo` folder: manifest.json and RESOLVER.md updated with a routing entry
- In the gbrain repo: passes conformance tests (`bun test test/skills-conformance.test.ts`) and `bun run check:skill-health` (no drift from the CLI, SKILL.md within 16 KB, description within 1 KB)
- Improving a skill follows the update ladder (CONTRIBUTING.md, "Changing a skill"): fix it below the skill first, then edit the existing line instead of appending

## Phases

1. **Identify the gap.** What user intent has no skill? If an existing skill nearly fits, go to step 6.
2. **Draft.** `gbrain skills draft {skill-name} --description "<what and when>" --json` prints the draft folder (loaded by no harness). Fill in SKILL.md: triggers in the user's words, the steps, when it is done; add only what the model would not do unaided. Write 3 to 5 example requests in `.gbrain-examples.json`, worded unlike the triggers. In the gbrain repo, add the sections the conformance test checks (Contract, Phases, Output Format, When it fails, Anti-Patterns), shaped like this skill.
3. **Check.** `gbrain skills check {skill-name} --harness <claude-code|codex> --json`. `fail`: fix what `lint` and `privacy` list. `overlap`: the named skill covers this, so evolve it (step 6) unless the user wants both. Misses (`trigger 2`, `example 1`) do not route to the draft: reword triggers or description.
4. **Activate.** `gbrain skills activate {skill-name} --harness <claude-code|codex|openclaw> --json` (OpenClaw: add `--agent <id>`; `--skills-dir <folder>` when the user named one; evolve, diff, undo and versions take the same folder options; `--no-publish` skips personal-source sync) checks again, puts it live (`live_dir`) and records the save. Personal cross-machine sync uses `gbrain skills personal-source` and `gbrain skills follow-dir`; team sharing uses `gbrain skills share <name> --to <source> --dry-run` then `--yes` and publisher `--approve`.
5. **Index it, only in a `project` or `gbrain_repo` folder** (`gbrain skills save-dir --json` shows the `scope`). Add name, path and description to that folder's manifest.json (if it has one) and a routing row to its RESOLVER.md or AGENTS.md. A harness folder loads skills by itself: add nothing there. In the gbrain repo, run `bun test test/skills-conformance.test.ts`.
6. **Improve a skill.** `gbrain skills evolve {skill-name} --json` copies the live skill into a draft; edit it, check it (old triggers must still route; fix what it lists first), then show the user `gbrain skills diff {skill-name}` and activate. If it got worse, `gbrain skills undo {skill-name}`; `gbrain skills versions {skill-name}` lists what is kept. `gbrain skills candidates --harness <h>` lists skills unused for 30 days; `gbrain skills retire {skill-name}` removes one only when the user agrees (undo brings it back).

## Output Format

The live `{dir}/{name}/SKILL.md` (plus manifest and resolver rows in a project folder), the check verdict, and for an improvement the diff.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block or notice block. Specific to this skill:

- `skill_check_failed`: a lint error, placeholder or secret; fix what check lists. Never paste a secret's value into chat.
- `skill_activate_conflict`: the name is live (evolve it), or it changed after evolve (evolve again). From undo: a hand edit; show the user, `--force` only if they agree.
- `skill_save_dir_unresolved`: no folder applies; ask the user where skills should live, then pass `--skills-dir <folder>`.
- `bun test test/skills-conformance.test.ts` fails or `gbrain check-resolvable` reports the skill unreachable: add the missing section or RESOLVER row, then re-run.

## Anti-Patterns

- Writing SKILL.md straight into a harness folder instead of draft, check, activate
- A second skill when check reports overlap (violates MECE)
- Activating over an advisory without reading it
- Skipping manifest.json and RESOLVER.md in a project folder, or writing them into a harness folder
