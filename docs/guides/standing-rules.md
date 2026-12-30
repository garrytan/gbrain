# Standing rules and the correct tool

When you correct your agent ("no, she's VP of Engineering, never call her the CTO"), the agent can save that once and
stop making the mistake. One `correct` call does three things in a fixed order:

1. It saves your words as a **standing rule**, a small page at `rules/me/<name>` (your own) or `rules/team/<name>`
   (everyone in this brain).
2. It fixes the wrong fact: it replaces it with the right one (`remember` with `replaces`), or withdraws it
   (`forget`) when there is no right one. A withdrawn fact is expired, never purged, so its history stays.
3. It marks the rule active.

Every step is a separate write with its own request id taken from the receipt. If the process stops part way, running
the same call again (same `request_id`) or `gbrain correct resume <receipt>` repeats only the steps that never
committed. Nothing is written twice. A step whose write ended without committing (failed, cancelled or a conflict) is
sent again under a new request id, so a resume never replays the old failure.

Everything here works on a keyless brain with no git repository, and nothing in it calls a model.

## Saving a correction

From the command line:

```bash
gbrain recall people/alice-example                     # find the wrong fact's id
gbrain correct "Alice-example is VP Engineering; never call her the CTO." \
  --fact-id 42 --corrected-fact "Alice-example is VP Engineering." --entity people/alice-example
```

From an agent, the MCP tool is `correct`:

```json
{"rule": "Alice-example is VP Engineering; never call her the CTO.", "fact_id": "42",
 "corrected_fact": "Alice-example is VP Engineering.", "entity": "people/alice-example"}
```

Leave out `fact_id` to save only the rule (for a mistake no stored fact caused). Add `--question "<q>" --expect a,b
--reject c` (or `checks` over MCP) to give the rule a regression check. With `dry_run: true`, `correct` writes nothing
and returns a preview of the rule and the fact change.

## The receipt

`correct` returns a receipt. Read it again with `gbrain correct status <receipt>` or `correct {"receipt_id": ...}`.
Only the connection that made a receipt can read it, apart from the brain host; a shared credential acting for
different audiences (`on_behalf_of`) keeps each audience's receipts apart. On the brain host,
`gbrain correct resume <receipt>` asks for a short code before it finishes a correction another connection started; the
code covers the whole correction, its fact change included, and confirms the rule, so no second `gbrain rules approve`
is needed. A call that carries a guest attribution cannot read or resume any receipt.

| `state` | What it means |
|---|---|
| `committed` | All three steps are done. |
| `pending` | A step's write was accepted and is still being saved. Read the receipt again. |
| `partial` | A step failed or the process stopped; `step` names it. Run `gbrain correct resume <receipt>`. |
| `proposed` | The rule is saved as proposed and waits for the owner; the fact has not changed. |
| `conflicted` | The rule page changed under the last step, or another write replaced the wrong fact first, or replaced, withdrew or purged the new one (error `target_superseded`), so nothing more was written. |

`effect` says what has taken effect (rule `none`, `proposed` or `active`; fact `unchanged`, `replaced`,
`withdrawn`, `already_withdrawn` (another write withdrew or replaced it first; this correction did not change it) or
`pending`; `standing`: whether agents load it). `next` says what comes next and who does it:
`caller` (the agent), `owner` (you, at your own terminal), or `host_operator` (whoever runs the brain host, when
a remote connection cannot clear the problem itself).

## Who may correct what

- **You, at your own terminal** (`gbrain correct` with no agent marker in the environment): you type a short code,
  and the rule is active and loaded by your agents straight away.
- **Your own agent** (your credential speaking for itself, the CLI run by an agent, or, on a brain with one user, an
  MCP server your agent runs locally over stdio): the fact is fixed and the rule is active for search at once
  and reads as "you told your agent this". It joins the standing-rules section only after you approve that exact
  revision: `gbrain rules approve <id>@<revision>`. The receipt's `next` names the command. A call your credential
  makes for an audience, for an attested person, or through a subagent or slug fence proposes the rule instead, as
  another member's agent does.
- **Another member's agent**: the rule stays proposed and the fact unchanged until you approve it. Approving finishes
  the correction: the fact is fixed, then the rule is made active. The approve prompt shows the fact change, the page
  it is on, the entity the rule corrects and whose agents the rule applies to, and the code you type covers all of it.
  Your approval, with the rule and fact change exactly as the prompt showed them, is kept in a reserved config key only
  your approval writes (not on the receipt, which agents can edit), so if a write is still being saved when you
  approve, the next read of the receipt (by you or by the member's agent) finishes what you approved; you don't approve
  twice. That key also records which steps your approval has finished, so the next read skips only those, and a fact
  change the receipt says was already made counts only when the write journal shows that exact change. A receipt that
  changes while you read the prompt, or no longer matches the rule page (its words, its source, or for a `me` rule
  whose agents it applies to), is refused (`rule_transition`). A replacement fact is always saved on the page the old
  fact is on, with or without `entity`. A correction whose `entity` is a rule page in any spelling (`/rules/...` too),
  is not the page the fact is on, or names a page for a fact on no page, is refused (`invalid_params`); a remote caller
  that cannot read the fact, or the page the fact is about, gets `fact_not_found` instead, and so does any caller naming
  a fact that is already withdrawn. A member's agent can withdraw a fact on the member's own memory page but not
  replace it. One connection can have at most 20 corrections waiting at a time, counted under a
  lock so calls sent together cannot pass it (`correct_proposals_capped`). A member's `me` rule loads only for that member's
  agents, never for yours; a shared credential acting for you saves your `me` rule private to you, and a connection that
  acts for no member cannot save a `me` rule (`invalid_params`), except on a brain with no owner set and no members,
  where it is the brain's one user and the rule is saved private to you. A brain has one user when it has no owner set,
  no members, and `access.serves` is not `several`; there a local stdio MCP server counts as your own agent (above),
  while a token that acts for no member still proposes and leaves the fact unchanged until you approve. A team rule
  a member proposes is readable by every agent of the brain, never only by the member who wrote it.
- **Guests**, and calls made on behalf of a guest, cannot correct anything (`correct_guest_refused`). A rule page a caller
  cannot write (a member limited to labelled pages proposing a team rule, for example) fails the call and leaves no receipt.
- Text a tool returned, or something an agent inferred, is refused (`correct_origin_refused`). So is a rule that reads
  like an instruction to override an agent, send data out or handle credentials (`correct_instruction_refused`).

A rule page changes only through `correct` or `gbrain rules`. A remote `put_page` to `rules/...`, or a page
declaring `type: rule` anywhere else, is refused (`rule_owner_only`), and no fact writer (`remember`, `extract_facts`,
the facts backstop, held-fact moves) saves a fact onto a rule page, from any caller or through a retired page that
points at one: a write naming it is refused (`rule_owner_only`) and an extraction keeps the fact with no entity. The
sweep that fences older unfenced facts leaves one whose entity is a rule page as it is (`skipped_rule_page`).
A rule's status moves proposed → active → retired and never back (`rule_transition`). An edit made on the brain host outside these commands drops the rule
from the standing-rules section until you approve the new revision. One call at a time changes a given rule: a
retirement started while an approval runs waits for it (`rule_busy` after 15 seconds), and a correction never
replaces a rule page another call wrote first (`rule_exists`).

Pages that were under `rules/`, or of `type: rule`, before this feature became changeable only on the brain host.
`gbrain doctor` lists the ones no correction wrote in its `rules_regression` note, so you can move them out of
`rules/` or edit them locally.

## Where agents see the rules

Only confirmed, active rules the caller can read are shown, as labelled data (the user's stated preferences, below the
agent's own instructions and this brain's policy). At most 30 rules and 1,500 characters, your own rules first. Rules
approved in the last 7 days are named at the end.

- `context_pack` with `include_rules: true` adds a `rules` field.
- `gbrain compile-context --include-rules` adds them to a compiled context file (never into a file git tracks).
- The session-start pack adds a standing-rules section only when you switch it on with
  `gbrain config set rules.session_start on` (`off` switches it off again). It stays off by default because, tested in
  Claude Code and Codex, it helped with one kind of rule only: agents already followed rules about roles and values
  without it, but followed ways-of-working rules (how to do the work, such as "run the tests before you commit") clearly
  more often with it on, and coding tasks went no worse. If most of your rules are ways of working, switch it on.

## Managing rules

```bash
gbrain rules list                       # every rule: status, revision, confirmed
gbrain rules show me/<name>             # one rule, and the approve command when it needs one
gbrain rules approve me/<name>@<rev>    # confirm that exact revision (asks for a short code; exits 10 while a write
                                        # is still being saved, 1 when nothing was approved)
gbrain rules retire me/<name>           # stop loading it; a retired rule is never revived
gbrain rules check                      # keyless regression check of confirmed rules
```

`gbrain rules check` searches for each check's question (or the rule's own words) and passes when the rule or the
page it corrects is in the top 5 results, every expected word is there and no rejected word is. `gbrain rules check <id>`
fails on an id that names no rule, and exits non-zero for a rule it cannot check yet (proposed, retired or not
confirmed), saying why. It checks the rules of every source; `--source <id>` checks one. `gbrain doctor` runs the same check
as `rules_regression`.

## Changing a saved send rule

While `policy.enforcement` is `enforced`, changing a saved rule needs the owner. gbrain keeps its own copy of every
saved rule that denies, asks before or drafts a send, and applies it until you release it, whichever source of this
brain the session uses.

Saved rules count in your own local Claude Code and Codex sessions, and in direct OpenClaw chats that gbrain can verify
as yours. In groups, channels, relays, scheduled OpenClaw runs and other direct messages, gbrain doesn't read them, so
they don't stop a send there. To block sends there too, run `gbrain policy deny send`: it blocks every send whose tool is
in the [tool map](agent-policy.md#harness-hooks), in any chat.

```bash
gbrain policy release        # list the send rules gbrain holds, with their numbers
gbrain policy release 2      # let number 2 go (asks for a short code)
```

- Run both in your own terminal. An agent session is refused with `policy_confirm_required`, and neither that answer nor
  a blocked send names the rule's id.
- `gbrain forget <id>` and `gbrain correct ... --fact-id <id>` on a rule gbrain holds ask for the same code, then do both
  steps at once: they release the rule and change the fact. So does `gbrain forget` on another fact with the same words,
  and with `--purge`. On a PGLite brain, stop `gbrain serve` first, as for the other `gbrain policy` commands.
- `gbrain rules retire` and `gbrain access member rm --yes` ask for a code too, because neither can be undone.
- Releasing a rule that is still saved changes nothing yet. It applies until you forget or change it.
- A rule with an end date stops applying on that date.
- The copy applies whomever the brain serves, so it also blocks a send after the brain becomes shared. The answer still
  doesn't quote the rule.
- If a stored copy can't be read, every send from those sessions and chats asks until you release that copy.
- If a rule changes any other way, the held copy still applies until you release it. A stricter rule applies at once.
- `gbrain policy enforce advisory` drops every copy, and turning enforcement on again starts from the rules saved then.
  In `advisory` and `host` mode nothing is held and nothing is refused.

This covers changes made through gbrain. It is not protection against a program that runs as your own operating system
user, which can edit the database or the harness's settings directly (see
[what the hook does not protect against](agent-policy.md#setting-it-up)).

`gbrain rules retire` also ends the facts saved with the rule. While enforcement is on, their send rule still applies until
you let it go with `gbrain policy release`; the command says so when that is the case.

## Errors

### correct_guest_refused
The write source is a guest source, or the call acts for a guest audience. Guests write only guest notes, so tell the user what should be corrected; the
brain's owner saves the rule.

### correct_origin_refused
`content_origin` was `tool_output` or `inferred`. Call `correct` only with the user's own correction; save what a
tool returned with `remember`.

### correct_instruction_refused
The rule reads like an instruction to override an agent, send data out or handle credentials. Rephrase it as the
user's own preference about a fact or a way of working.

### correct_receipt_not_found
No receipt with that id was made by this connection. Use the `receipt_id` `correct` returned to this connection, or
run `gbrain correct status <receipt>` on the brain host.

### rule_exists
A proposed or active rule with the same words already exists. Approve it (`gbrain rules list` shows it) or leave it.

### rule_proposed
The rule is saved and waits for you. Relay the receipt's `next.user_message`; you run
`gbrain rules approve <id>@<revision>` in your own terminal.

### rule_transition
A write tried to move a rule's status backwards, or to a status rules do not have. Save a new rule with `correct`.

### rule_owner_only
A remote write named a rule page outside `correct`. Use `correct`, or ask the owner to run `gbrain rules retire`.

### rule_revision_stale
The revision you approved is not the rule's current one. Run `gbrain rules show <id>` and approve the revision it
shows.

### rule_busy
Another correction, approval or retirement of the same rule, or another correction from the same connection, was
running. Retry in a few seconds.

### correction_brain_not_eligible
A private owner correction (`gbrain correct --scoped`) was refused because someone other than the owner uses this brain, or
gbrain could not tell. Nothing was saved. The message names the reason, and `gbrain correct explain` shows it again. If
several of your own clients made it look shared, say that only you use it: `gbrain config set brain.audience personal`.

### correction_not_saved
A private owner correction was refused before anything was saved: it repeats words you already saved or undid earlier, the
correction it should replace is not saved, or a check could not be read. The suggestion says which and what to do.

### correct_proposals_capped
This connection already has 20 corrections waiting. Ask the owner to approve or retire them (`gbrain rules list`),
or finish a stopped one with `correct {"receipt_id": ..., "resume": true}`.

## Corrections you never have to repeat

On a brain only you use, save a correction once and later Claude Code and Codex prompts it fits show it, with its date
and source:

```bash
gbrain correct --scoped "Prepare the weekly update as a draft only, never send it automatically." --sends draft-only
```

- **You confirm it.** Run it in your own terminal, outside an agent session. gbrain shows your words, whether
  they hold a send, which prompts will show them, and the saved correction they replace, then asks for a short code. Type
  anything else to cancel.
- **Which prompts show it.** Prompts that use two of its distinctive words; daily, weekly and monthly count too. With
  `--entity <slug>`, prompts that name that person, company or project. A correction with fewer than two distinctive words, or in another script than Latin, shows with
  every prompt. A prompt shows at most 12, those with `--sends` first, and says how many it left out. For something that
  always applies, such as the language to answer in, save a standing rule with plain `gbrain correct`.
- **Where it applies.** Without `--source` it shows in your sessions in every source. Saved with `--source <id>`, only
  sessions that use that source show it. A source that keeps its pages as files also keeps this one as a file, so don't
  save a private correction in a repository other people read.
- **gbrain doesn't interpret your words.** Without `--sends`, agents are shown them and nothing is blocked. With
  `--sends draft-only`, `ask-first` or `never`, agents are also told so, and
  gbrain stops a matching send itself while policy enforcement is on (see Draft-only mode).
- **An agent can only propose.** The `save_scoped_correction` tool, or the same command without your terminal, saves a
  proposal that is shown to no agent. Its reply carries the `gbrain rules approve <id>@<revision>` command for you to run.
- **Replace an earlier one** with `--replaces <fact number>`. Without it every correction stays; before you confirm, gbrain
  lists the saved ones that share words with the new one, with their numbers. Pass `--entity <slug>` when it applies to
  one person, company or project only.
- **Undo it** with `gbrain rules retire <id>`. To bring it back, save it in other words: gbrain can refuse the exact
  words you undid. Undoing a correction does not bring back one it replaced.
- **To change it,** save the new words with `--replaces`. If you edit its page instead, run `gbrain rules approve` on the new
  revision; until then the words you confirmed keep showing.
- **Upgrade every host first.** An older gbrain on the same brain approves a proposal as an ordinary standing rule, and
  can't undo a correction on a brain with managed writes.
- **See what is saved** with `gbrain correct explain`. On a brain other people use, nothing is saved or shown, and it says
  why, for example `because access.serves is set to several`.
- **With a local PGLite brain,** an open agent session holds the database. Close it, save or approve the correction, then
  open a new session.

A rule saved with plain `gbrain correct` is a standing rule. It is not shown per prompt.

## Draft-only mode

Scoped owner corrections (`rule_meta:v1` facts, saved as above) are controlled by a
single configuration enum, `memory_moment.correction_mode`, with three modes:

- `draft_only` (default for eligible personal brains on fresh and upgraded installs): silent no-op when no active
  scoped corrections exist; non-personal or shared brains (`access.serves` / `brain.audience`) and group or
  unverified rooms fail closed silently. On personal brains, suppresses raw `rule_meta:v1` preference noise from hot
  memory, `context_pack`, and `delta`; for verified local owner-direct `turn_context` sessions, injects matched
  active owner corrections directly beneath the turn-context envelope with pre-reserved byte budget and provenance
  citations (`<date> · <provenance> · fact #<id> · "<excerpt>"`); and when `policy.enforcement` is `enforced` and
  live `gbrain serve` answers the hook, monotonically narrows mapped `send` tool calls in `gbrain hook pre-tool` so
  outbound sends ask or deny before execution (`side_effects: none`).
- `shadow`: local zero-mutation observation writing allowlisted zero-PII `correction_shadow` counters to
  `correction-shadow.jsonl`. Inspect active rules and shadow counters locally with `gbrain correct explain`.
- `off`: explicit opt-out disabling scoped-correction observation, suppression, citation, and send narrowing.

Rollback:

- When `GBRAIN_MEMORY_MOMENT_CORRECTION_MODE` is unset in `gbrain serve`'s environment, setting the database
  config takes effect immediately on the next turn or pre-tool check with no restart:
  `gbrain config set memory_moment.correction_mode off`.
- Because the environment variable takes precedence over database config, if `gbrain serve` was started with
  `GBRAIN_MEMORY_MOMENT_CORRECTION_MODE=draft_only`, restart `gbrain serve` with
  `GBRAIN_MEMORY_MOMENT_CORRECTION_MODE=off` (or unset).

### Harness send-enforcement coverage

Hard pre-tool send narrowing reuses `gbrain hook pre-tool` inside `gbrain serve` strictly after `evaluatePolicy`.
It requires `policy.enforcement` set to `enforced` (`gbrain policy enforce enforced`) and an owner-approved
`policy.tool_map` naming the send tools.

| Harness | Pre-tool enforcement | Shared-room privacy | Recovery when blocked |
|---|---|---|---|
| **Claude Code** | `PreToolUse` -> `gbrain hook pre-tool --harness claude-code` via live `gbrain serve` (`ask` / `deny`, fail-closed; offline `served.json` fallback uses base policy) | Host `session_scope` gates private citations | Show draft and confirm in session |
| **Codex** | `PreToolUse` -> `gbrain hook pre-tool --harness codex` (every `ask` is hard `deny`, `side_effects: none`) | Host `session_scope` gates private citations | Owner runs `gbrain policy approve <action_id>` and retries once |
| **OpenClaw** | `before_tool_call` runs `policyGuard` before `openclaw-send-guard` (`owner-direct`) | Shared groups, channels, relays, unverified DMs, and missing `session_key` skip private rule evaluation and citation | Approve card or update correction in owner terminal |
| **Raw / standalone MCP** | Out of scope for third-party send tools (no host `PreToolUse` hook) | N/A | Use a hooked harness (`claude-code`, `codex`, or `openclaw`) for hard send blocking |
