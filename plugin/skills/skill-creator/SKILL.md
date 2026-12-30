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
  - "build a skill for"
  - "make a skill that"
  - "scaffold a skill"
  - "teach the agent a procedure"
  - "whenever I do this, always"
  - "every time this happens, do"
  - "learn this routine"
  - "set up a workflow so whenever"
  - "create a routine"
tools:
  - search
  - list_pages
mutating: true
when_to_use: "Use when the user asks: \"create a skill\", \"new skill\", \"improve this skill\", \"build a skill for\", \"make a skill that\"."
---

If a gbrain tool this skill names is not in your tool list, load it first: `request_tools {"tools":["<name>"]}` (one call takes several names).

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

## Composable Skills (`composes:` factoring)

When a new or evolved skill depends on >= 300 tokens of reusable normative
domain rules (standards, rubrics, lookup tables, tolerances) that apply across
>= 2 workflows or standalone domain queries, factor them into a **Domain-Law
Leaf** + **Workflow/Generator Parent** pair instead of copy-pasting rules:

- **When NOT to split:** Keep rules inline when they are < 300 tokens, used by
  only one workflow, and never queried standalone.
- **Domain-Law Leaf (`mutating: false`):** Owns the normative rules, uses
  numbered ATX headings (`## §1 ...`, `## §2 ...`) for stable section anchors,
  includes a `## Composability Contract` section, and defines standalone
  triggers so direct domain queries route to the leaf without loading any parent.
- **Workflow/Generator Parent:** Declares canonical `composes:` frontmatter
  (never deprecated `uses:`; max 8 direct entries, acyclic DAG, transitive
  depth <= 2 [OpenClaw <= 1], unique children <= 6 [OpenClaw <= 2], required
  closure <= 6,000 tokens):
  ```yaml
  composes:
    - skill: open-drafting-standard
      mode: required
      sections: ["§1", "§4"]
      role: "normative drafting and tolerance rules"
  ```
- **No duplication & hookless fallback:** Keep parent prose free of copied
  normative rules (< 15% 5-gram overlap and < 3 verbatim normative lines), and
  include a concise `## Composed Skills` section naming every required target
  so hookless harnesses stay explicit.
- **Closure & routing discipline:** Respect set, `brain_mode`, `audience: owner`,
  and `mutating:` boundaries on `mode: required` edges. When editing an
  existing skill, keep calibrated `description`, `triggers`, and the first
  4,096 UTF-8 bytes of the body intact unless intentionally recalibrating
  routing.
- **Verify before activating:** Run `gbrain skills check {skill-name}` plus
  `gskills mine lint <dir>`, `gskills skills tree <slug>`, and
  `gskills skills resolve <slug>` (when `gskills` is installed) to confirm 0
  cycles, valid section anchors, and clean token budgets.
