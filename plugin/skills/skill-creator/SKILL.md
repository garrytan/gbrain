---
name: skill-creator
version: 1.0.0
description: |
  Create new skills following the GBrain conformance standard. Generates SKILL.md
  with frontmatter, Contract, Phases, Output Format, and Anti-Patterns. Checks
  MECE against existing skills. Updates manifest and resolver.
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
- New skill follows conformance standard (frontmatter + required sections)
- MECE check: no overlap with existing skills' triggers
- Saved in the folder `gbrain skills save-dir` names, and recorded with `gbrain skills saved`
- In a `project` or `gbrain_repo` folder: manifest.json and RESOLVER.md updated with a routing entry
- In the gbrain repo: passes conformance tests (`bun test test/skills-conformance.test.ts`) and `bun run check:skill-health` (no drift from the CLI, SKILL.md within 16 KB, description within 1 KB)
- Improving a skill follows the update ladder (CONTRIBUTING.md, "Changing a skill"): fix it below the skill first, then edit the existing line instead of appending

## Phases

1. **Identify the gap.** What capability is missing? What user intent has no skill?
2. **MECE check.** Review `skills/manifest.json` and `skills/RESOLVER.md`. Does any existing skill already cover this? If so, extend it instead of creating a new one.
3. **Pick the folder.** `gbrain skills save-dir --harness <claude-code|codex|openclaw> --skill {skill-name} --saver skill-creator --json` gives `dir` and `scope` (OpenClaw: add `--agent <id>`). Create `{dir}/{skill-name}/SKILL.md` with this template:

```yaml
---
name: {skill-name}
version: 1.0.0
description: |
  {One paragraph describing what the skill does and when to use it.}
triggers:
  - "{trigger phrase 1}"
  - "{trigger phrase 2}"
tools:
  - {tool1}
  - {tool2}
mutating: {true|false}
---

# {Skill Title}

## Contract
{What this skill guarantees — 3-5 bullet points}

## Phases
{Numbered workflow steps}

## Output Format
{What good output looks like}

## When it fails
Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block or notice block. Specific to this skill:
{2-5 concrete failures this skill hits — error codes, refusals, notices — and what to do and tell the user}

## Anti-Patterns
{What NOT to do — 3-5 items}

## Tools Used
{GBrain operations used, with descriptions}
```

4. **Index it, only when `scope` is `project` or `gbrain_repo`.** Add name, path and description to that folder's manifest.json (if it has one) and a routing row to its RESOLVER.md or AGENTS.md. A harness folder loads skills by itself: add nothing there.
5. **Verify, in the gbrain repo only.** Run `bun test test/skills-conformance.test.ts` to confirm the new skill passes.
6. **Record the save.** `gbrain skills saved {dir}/{skill-name} --saver skill-creator` (also after improving a skill in place).

## Output Format

New `{dir}/{name}/SKILL.md` (plus manifest and resolver updates in a project folder) and one save-log line.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md) for any gbrain error `code`, exit code, `[AGENT]` block or notice block. Specific to this skill:

- `bun test test/skills-conformance.test.ts` fails: the new SKILL.md lacks a required section (Contract, Anti-Patterns, Output Format, When it fails) or frontmatter; add it and re-run.
- `gbrain check-resolvable` reports the skill unreachable: add the RESOLVER row in a fitting category, then re-run.
- `skill_save_dir_unresolved`: no folder applies; ask the user where skills should live, then pass `--skills-dir <folder>`.
- `skill_save_invalid` from `skills saved`: SKILL.md lacks frontmatter with a `name`; fix it and record again.

## Anti-Patterns

- Creating a skill that overlaps with an existing one (violates MECE)
- Skipping the MECE check against existing skills
- Creating a skill without triggers in frontmatter
- Not updating manifest.json and RESOLVER.md in a project folder, or writing them into a harness folder
- Creating a skill without an Anti-Patterns section
