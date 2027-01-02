---
name: daily-task-manager
version: 2.0.0
audience: owner
description: 'Keep the user''s task list: add, finish, defer, remove and review tasks, each with a fixed ID. Use for to-dos, deadlines and what''s still open.'
triggers:
  - "add task"
  - "complete task"
  - "what are my tasks"
  - "task list"
  - "defer task"
  - "remind me to"
  - "add it to my to-do list"
  - "make it a checklist item"
  - "mark the task done"
  - "cross it off"
  - "what is still mine to do"
  - "what am I waiting on"
  - "mark it blocked"
  - "put the task back in progress"
  - "move the deadline"
  - "cross it off the list"
  - "what's due Friday"
  - "what do I still need to do before"
  - "errands this weekend"
  - "what's on my list"
tools:
  - search
  - get_page
  - put_page
  - add_timeline_entry
mutating: true
hardening_docs:
  - hardening.md
when_to_use: "Use when the user asks: \"add task\", \"complete task\", \"what are my tasks\", \"task list\", \"defer task\"."
---

If a gbrain tool this skill names is not in your tool list, load it first: `request_tools {"tools":["<name>"]}` (one call takes several names).

# Daily Task Manager

## Contract

This skill guarantees:
- Tasks stored as a brain page (slug `ops/tasks`, file `ops/tasks.md`) with structured format and a stable `id` per task
- Task lifecycle: add → in-progress → complete | defer | remove
- Priority levels: P0 (urgent), P1 (today), P2 (this week), P3 (backlog)
- Completed tasks archived with completion date; deferred tasks carry a target date + reason
- Mutations never drop unrelated tasks or unknown sections
- Every action returns the structured result below (Returns)

### Returns

After every action, report a structured result so callers (including sub-agents) can chain reliably:

```
{action, task_id, status: ok|not_found|ambiguous|needs_confirmation, priority, date, page: "ops/tasks", saved: true|false}
```

For `review`, return the grouped active-task list instead of a single task_id. When invoked with the trigger "task list json", return a JSON array of task objects `{id, description, priority, due, status}` instead of markdown.

## Tool Interface

Use ONLY the declared tools. `get_page("ops/tasks")` to read, `put_page("ops/tasks", …)` to write, `add_timeline_entry` for the audit trail, `search` for cross-referencing. Do not shell out to `gbrain` CLI verbs from this skill; the tools are the interface. (When the user runs this manually outside an agent, the CLI equivalents are `gbrain get ops/tasks` / `gbrain put ops/tasks` — equivalents only, not the skill's interface. Put it back to the source the `get` read it from: add `--source-id <that source>`, or the put is refused when `ops/tasks` lives in another source.)

## Action Routing

Map user intent deterministically before touching state:
- "add / remind me to / put X on my list" → **add**
- "done with X / finished X / completed X / ✅ X" → **complete**
- "push X / defer X / move X to next week" → **defer**
- "delete X / remove X / kill task X" → **remove** (explicit delete words only — never infer remove)
- "what are my tasks / task list / what's on my plate (today)" → **review** ("today" filters to P0+P1)

## Phases

1. **Load.** `get_page("ops/tasks")`. **First run:** if the page does not exist, look for `ops/tasks.md` (where earlier versions of this skill saved tasks): if it exists, create `ops/tasks` with its tasks and leave the old page in place; otherwise create it from the Output Format template. Then proceed.
2. **Validate.** Determine the action via Action Routing. If required fields are missing (see per-action rules), ask ONE concise clarification before mutating state. Never fabricate priorities, due dates, or defer reasons.
3. **Identify the target task** (complete/defer/remove): match by `id` when given; otherwise fuzzy-match description against ACTIVE tasks only. Zero matches → return `not_found`, do not mutate. Multiple matches → list candidates with IDs, return `ambiguous`, do not mutate.
4. **Execute:**
   - **Add:** Require a description. Priority: use the user's stated/clearly-implied level; otherwise default to **P3 and say so in the reply + timeline entry**. Due date only if supplied or explicit in the user's words. Mint a new task ID (`t-YYYYMMDD-NN`, NN = next free ordinal that day). Add a timeline entry.
   - **Complete:** Mark `[x]`, move to Completed with `(completed: YYYY-MM-DD)`.
   - **Defer:** Require a target date/timeframe AND a reason; ask if missing. Move to Deferred preserving original text, ID, and priority unless the user changes them.
   - **Remove:** Destructive — require explicit confirmation unless the user's message already contains it. Prefer suggesting complete or defer.
   - **Review:** Read-only. Never mutates. Active tasks grouped by priority, IDs shown.
5. **Save.** `put_page("ops/tasks")` after any mutation. Diff-mindset: touch only the affected lines; preserve all other content, including sections this skill doesn't recognize.

## Edge Cases

- **First run:** page missing → carry the tasks over from `ops/tasks.md` if that page exists and leave the old page in place, else create from template, before acting; `status: ok`, note "initialized".
- **Malformed page:** if `ops/tasks` exists but doesn't match the schema, do NOT rewrite it wholesale. Append/edit within it minimally, preserve unknown content verbatim, and flag the malformation in the reply.
- **Retry/duplicate add:** if an identical description already exists in active tasks, do not add a duplicate — report the existing task ID instead.
- **Dates:** ISO 8601 (`YYYY-MM-DD`) everywhere. Compute "today"/"next week" with code/clock, never guess.
- **Page identifier:** always the slug `ops/tasks` (no `.md`) in tool calls; this is the single canonical location (`ops/tasks.md` is a different slug and misses it).
- **Single-writer assumption (concurrency limitation).** The task cycle is read-modify-write: `get_page("ops/tasks")` → edit → `put_page("ops/tasks")`. `put_page` replaces the WHOLE page and has no compare-and-swap, so two mutations that interleave are last-writer-wins: the second `put_page` overwrites the first's change (a completed task reappears, an added task vanishes), and the `t-YYYYMMDD-NN` minting can hand the same ordinal to two concurrent adds (duplicate IDs). Serialize task edits — never run parallel task mutations (multiple subagents, concurrent chat turns) against `ops/tasks`. If a mutation might race, re-`get_page` immediately before `put_page` and re-derive the next free ordinal from the freshly-read page.

## Hardening notes

Read [hardening.md](hardening.md) for the full `#11257` eval-loop hardened operational workflow, safety gates, and verified CLI/MCP commands for this skill (kept past the 4,096-byte BM25F routing prefix so calibrated `v0.60.781.0` routing stays intact; auto-inlined via `hardening_docs` by inlining GBrain skill loaders such as `gbrain bundled-skill`, MCP v1 `get_skill`, brain-resident `locate`, and `getLegacySharedSkill`).

- **Authoritative override of locked prefix (read-only `Load` vs authorized initialization):** Because the routing prefix above is byte-locked inside `[0, 4096)` for calibrated `#11257` BM25F routing, this note and the auto-inlined [hardening.md](hardening.md) **supersede** the legacy `## Phases` Step 1 (`Load`) and `## Edge Cases` (`First run`) initialization rules wherever they conflict (preserving `## Phases` Step 4's `Review: Read-only. Never mutates.` guarantee):
  - **Read-only `Load` and `review` / `list`:** `Load` only calls `get_page("ops/tasks")` — never create `ops/tasks`, never copy `ops/tasks.md`, and never call `put_page` or `add_timeline_entry` during `Load`. On read-only `review` / `list`, whether `ops/tasks` exists, is absent without legacy data, or is absent while legacy `ops/tasks.md` exists, perform **zero writes** (`saved: false`) and **never request page creation or legacy copy**.
  - **Validate before initialization:** Validate action and required inputs first. An invalid `add` (missing/blank description, invalid priority, or invalid due date) or a lookup on an absent page (`complete` / `defer` / `reprioritize` / `remove` → `not_found`) MUST fail with **zero writes** (`saved: false`) before any legacy lookup or page initialization.
  - **Read-only legacy check, then authorized single-write initialization (valid `add` only):** Only after a valid `add` passes Step 2 input validation when canonical `ops/tasks` is absent, inspect legacy `ops/tasks.md` read-only (`include_content: true, body: "full", source_id: "__all__"`) if present for near-duplicate checking, monotonic ID minting, and carryover disclosure (`status: needs_confirmation, saved: false`, naming any carryover + exact `source_id` + extraction cost). Only after owner authorization in `hardening.md` Step 4, start from legacy `ops/tasks.md`'s full `content` when present — preserving its frontmatter (`visibility`, `readers`, `tags`, custom keys), non-task sections, and timeline while leaving `ops/tasks.md` in place — or start from the Output Format template when absent, apply the validated new task, and persist in **exactly one** `put_page("ops/tasks", ...)` write — unconditionally passing the legacy page's exact `source_id` (even when `"default"`) so non-writable legacy sources fail closed, and running `add_timeline_entry` only when the saved `source_id` is confirmed to equal the connection's bound write source (`ctx.sourceId ?? 'default'`; treating source-mismatch `permission_denied`, `page_not_found`, or `revision_conflict` as a non-fatal audit skip without creating a second page).
- **Scope boundary (`#9526`):** `ops/tasks` in the brain is the user's **personal task list** (searchable across agent swaps; see `docs/guides/repo-architecture.md` — never duplicate it in `agent-repo/tasks/current.md`). Project or engineering backlogs belong in the project's own repository or issue tracker, not in `ops/tasks`.

## Output Format

### Persisted page format

```markdown
---
type: tasks
---
# Tasks

## P0 — Urgent
- [ ] <!-- id: t-20260412-01 --> Send signed lease back (due: 2026-04-14)

## P1 — Today
- [ ] <!-- id: t-20260412-02 --> Review sprint priorities

## P2 — This Week
- [ ] <!-- id: t-20260412-03 --> Book venue for spring meetup (due: 2026-04-18)

## P3 — Backlog
- [ ] <!-- id: t-20260412-04 --> Evaluate bookkeeping tool

## Deferred
- [ ] <!-- id: t-20260410-01 --> Repaint shed (deferred until: 2026-05-01; reason: weather)

## Completed
- [x] <!-- id: t-20260411-01 --> Pay water bill (completed: 2026-04-11)
- [x] <!-- id: t-20260409-02 --> Plan offsite (completed: 2026-04-12; dropped: offsite cancelled)
```

### User-facing response

Concise confirmation line (or requested `task list json` object) matching the
Returns contract above.

## When it fails

Follow the [agent operator protocol](../conventions/agent-operator-protocol.md)
for any gbrain error `code`, exit code, `[AGENT]` block, or notice block.
Specific to this skill:

- **`revision_conflict` or `revision_required`:** re-read complete `ops/tasks`,
  re-apply the one task change, and save with a **fresh** `request_id` UUID;
  never overwrite the whole list from a stale or windowed read.
- **`write_pending` (exit 10):** report `saved: false` with the pending request
  ID; never claim the edit landed.
- **`param_not_on_surface` on `content_origin`:** retry without `content_origin`
  (never pass `fullSurfaceOnly` params on starter MCP).
- **Windowed/truncated `get_page` response:** abort whole-page write until full
  content is retrieved.

## Anti-Patterns

- Never rename `## P1 — Today` (breaks GBrain `resolveTodayTasks`) or change
  `<!-- id: t-YYYYMMDD-NN -->` / `(completed: YYYY-MM-DD)` grammar (breaks
  `task-hygiene/scripts/audit.mjs`).
- Never write a whole-page `put_page` from an outlined or windowed `get_page`.
- Never hard-code `content_origin: "user_said"` on a whole-page rewrite.
- Never reuse the same `request_id` UUID on a `revision_conflict` retry.
- Never delete a task line — move removed tasks to `## Completed` with a
  `dropped:` note so IDs stay monotonically reserved.
