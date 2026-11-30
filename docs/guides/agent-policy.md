# Agent policy

An agent policy tells your agents when they may act for you outside the brain: send a message, spend money, delete something, sign up for a service, place a call or publish. Agents ask before they act, with the `policy_check` tool or `gbrain policy check`, and get one of four answers:

| Decision | What the agent does |
|---|---|
| `allow` | Goes ahead. |
| `ask` | Asks you first. |
| `deny` | Does not do it. |
| `none` | No policy is set. It asks you first before a send, publish, delete, spend, cancel, sign-up or dispute (in `host` mode, only before the money and account ones), and uses its own judgment for anything else. |

Every answer also carries `requires_approval`, which says whether the agent asks you before acting. One table decides it:

| Decision | `requires_approval` |
|---|---|
| `ask` | Always. |
| `allow` | For spend, cancel, sign_up and dispute, unless your allow rule was added with `--no-approval`. Otherwise no. |
| `deny` | For spend, cancel, sign_up and dispute (the action does not run either way). |
| `none` | For send, publish, delete, spend, cancel, sign_up and dispute. In `host` mode, only for spend, cancel, sign_up and dispute. |

What the policy adds is one place where your rules live, that every agent reads the same way. Whether gbrain also refuses actions depends on the enforcement mode below.

## Enforcement modes

| Mode | What happens |
|---|---|
| `advisory` (default) | `policy_check` answers advice. Your harness (Claude Code, Codex, gskills' guard) keeps its own approvals, and gbrain refuses nothing. |
| `enforced` | gbrain refuses its own outside actions that the policy denies, asks about or has no budget left for, until you approve that one action. Today these are a page purge run from an agent session (`gbrain delete --purge`, or `gbrain pages purge-deleted` or `gbrain jobs submit purge` with a cutoff inside the 72-hour restore window; all count as delete), and `policy_reserve` past a budget. |
| `host` | Your host decides. gbrain answers advice only and never overrides it, and with no policy set it has no opinion on sends, publishes and deletes. |

```bash
gbrain policy enforce enforced   # turn enforcement on (also: on, off, advisory, host)
gbrain policy status             # shows the mode in effect
```

Only you change the mode, the same way you change the policy (see [Who can change it](#who-can-change-it)): you type a code at your own terminal, or the owner session calls `POST /admin/api/policy/enforce` with `{"mode":"enforced"}`. With no mode set, gbrain reads `advisory`, so nothing starts refusing until you turn it on. A stored mode whose confirmation no longer verifies (an upgrade changed how it is checked, or the record was edited) is never quietly read as `advisory`: it reports [`policy_upgrade_reapproval`](#policy_upgrade_reapproval) in `policy_check`, `gbrain policy status` and `gbrain doctor` (`policy_valid`). A stored `enforced` mode, or one that cannot be read, stays `enforced` and every outside action asks until you run `gbrain policy enforce <mode>` again; a stored `advisory` or `host` mode stays as it was. `policy_check` returns the mode in effect as `enforcement`, and `authority` names who decides: `harness` (advisory), `gbrain` (enforced) or `host`.

Enforcement covers calls that reach gbrain through MCP or HTTP, and `gbrain` commands run from a process that carries an agent marker (such as `CLAUDECODE` or `CODEX_*`). Commands you run yourself in your own terminal are not refused. (A purge over MCP is refused whatever the mode: only the local CLI may purge.) An agent with a shell running as your own OS user could clear those markers, so enforcement guards actions agents take through gbrain; it is not a sandbox around an agent that already has your account.

### Approving one action

In `enforced` mode, an action that needs your approval answers `policy_approval_required` with an `approval_id` and does not run. You approve it:

```bash
gbrain policy approve <approval_id>   # shows the action, then asks for a code
```

or the owner session calls `POST /admin/api/policy/approve` with `{"approval_id":"<approval_id>"}`. The agent then sends the same call again with `approval_id` set (`--approval-id <id>` for `gbrain pages purge-deleted`), and it runs once. A refused retry of the same call gets the same `approval_id`, so retries never pile up requests. An approval:

- is bound to this brain, the exact tool, the connection that asked, what the action does (verb, amount, merchant, recipient) and the call's other parameters, so it never covers a different call;
- for `gbrain pages purge-deleted` and `gbrain jobs submit purge` (the job carries the approved pages and runs as `purge-approved`), covers the pages soft-deleted when the agent asked (`gbrain policy approve` lists them); a page soft-deleted after that, or restored and deleted again before the purge runs, is kept and waits for a new approval;
- can be used once, within 10 minutes of your approval; a request you have not approved expires after 24 hours;
- comes only from you: no parameter, flag or claim from the agent counts as one.

The approved call may carry any `request_id` (the CLI picks a new one each run). A retry with the same `request_id` after a lost response, within 10 minutes of the first use, is the same call, so it is answered without a second effect; pass your own `--request-id` when you want that. When `gbrain serve` holds the brain, it checks an agent's call against the policy as that agent's. A `gbrain serve` started by an older gbrain cannot make that check, so it refuses an agent's purge with `owner_unavailable` until you restart it on this release; a plain soft delete still runs.

## Quick start

```bash
gbrain policy init                                   # the ask-all preset: ask before every outside action
gbrain policy allow spend --amount 60 --currency USD # allow spending up to 60 USD per action (still asks first)
gbrain policy allow spend --amount 10 --currency USD --merchant grocer-example --no-approval # no need to ask for this one
gbrain policy deny send --to new                     # never message someone new
gbrain policy show                                   # print the rules
gbrain policy check spend --amount 25 --currency USD # what an agent would get
```

Each change asks you to type a short code from the terminal, so you see what changes before it applies. A preset that only tightens your policy applies without a code (see [Presets](#presets)).

## Commands

| Command | What it does |
|---|---|
| `gbrain policy init [--preset <name>] [--scope owner\|company]` | Adds a preset's rules (default `ask-all`) under your own; see [Presets](#presets). |
| `gbrain policy presets` | Lists presets: `ask-all` and `gskills-level-0` to `gskills-level-3`, which match gskills' action levels. Every level still asks before send, spend, delete and publish. |
| `gbrain policy allow\|ask\|deny <verb> [options]` | Adds or replaces one rule. `--no-approval` (allow only) lets an allowed spend, cancel, sign_up or dispute go ahead without asking you first. Verbs: send, publish, spend, delete, sign_up, call, book, cancel, dispute, submit, return, use, renew, remind, other. Options: `--amount 60 --currency USD` (or `--amount 60USD`), `--merchant <name>`, `--to self\|household\|known\|new`, `--window per_action\|day\|week\|month`, `--id <rule-id>`, `--note <text>`. |
| `gbrain policy edit` | Opens the rules table in your editor. Needs your own terminal. |
| `gbrain policy show [--check] [--json]` | Prints the rules; `--check` also checks the page parses and is approved. |
| `gbrain policy check <verb> [options] [--json]` | The answer an agent gets, with the rule that decided it. |
| `gbrain policy accept <revision>` | Approves a pending revision (see below). |
| `gbrain policy enforce advisory\|enforced\|host` | Sets the [enforcement mode](#enforcement-modes). |
| `gbrain policy approve <approval_id>` | Approves one action that enforcement held (see [Approving one action](#approving-one-action)). |
| `gbrain policy status [--json]` | The enforcement mode, each scope's state and which MCP clients fetched the policy last. |

How rules combine: a rule that names a merchant wins, then a rule with a condition (amount or recipient), then the verb's plain rule. When two rules match at the same level, deny beats ask and ask beats allow. A verb with no rule answers ask, and so does a check that leaves out the merchant, recipient or amount a deny or ask rule depends on. An amount in a currency the rule does not name answers ask. On a shared brain the owner policy and the company policy both apply, and the stricter answer wins; a member, group or guest credential, or an audience of several people, reads only the company policy.

## Budgets

A limit with `--window day`, `week` or `month` is a budget instead of a per-action cap: the amount plus what that window has already used must fit under it. gbrain reads the used part from the [action ledger](action-ledger.md): spends logged as done, plus holds that `policy_reserve` placed and that have not expired. Windows are in UTC and weeks start on Monday. A hold placed with `dispatch: true` (the agent acts right after the answer) has no expiry: it counts until `log_action` settles it, so a purchase whose result was lost stays in the budget. Only actions the caller can read count. A budget gbrain cannot read answers ask; in `enforced` mode it answers ask even when a merchant rule would allow the spend without approval.

```bash
gbrain policy allow spend --merchant grocer-example --amount 150 --currency USD --window week
```

`policy_check` returns each budget that applies (`"advice: 40 USD left this week"`). When the amount fits under a budget's limit on its own but not under what its window has left, the answer also carries `exhausted`: the rule, its window, the limit, what is left and when the window resets. To stop two agents from both spending the last of a budget, an agent calls `policy_reserve` instead of `policy_check`: it checks and holds the amount in one step. `policy_reserve` is the one place that holds budget; nothing else places holds.

In `advisory` and `host` mode a budget is advice. In `enforced` mode, `policy_reserve` refuses a spend the budget has no room for with `policy_budget_exhausted` and holds nothing, even when another rule would allow it.

## Presets

`gbrain policy init --preset <name>` adds the preset's rules under the ones you already have: your own rules stay, and when a preset rule and one of yours share an id, the stricter one wins. `gbrain policy show` names the preset and its version. A newer gbrain that changes a preset keeps your rules the same way.

A preset that only makes your policy stricter (every possible check answers the same or stricter, and no budget window is involved) applies at once, even from an agent session, with no code to type; `gbrain policy status` records it as tightened without a code. A preset that would allow anything your current policy does not is saved as a pending revision for you to accept, like any other change.

## Who can change it

Only you. An agent often has a shell on the same machine, so a local command is not proof that you ran it. A change applies only when:

- you type the confirmation code at a terminal prompt, in a process that carries no agent marker (such as `CLAUDECODE` or `CODEX_*`), or
- you approve the exact revision in the owner session of `gbrain serve --http` (`POST /admin/api/policy/accept` with `{"scope":"owner","revision":"<revision>"}`).

From an agent session, or with no terminal, the change is saved as a pending revision that changes nothing agents get, and the command prints the `gbrain policy accept <revision>` line for you to run in your own terminal. Remote callers (MCP, HTTP) can read the policy but never write its page. `gbrain config set` refuses `policy.approved.*`, `policy.enforcement` and `policy.approval.*`.

A change made any other way, for example by editing the page file, shows as `changed_outside_gbrain`: agents keep getting the last approved revision, and `gbrain doctor` (check `policy_valid`) names the revision to review and accept.

The limit: this is tamper-evident against agents writing through gbrain. It is not protection against someone with direct access to the database or the brain host.

## The brain-first line

`gbrain setup` can add one line to the brain-first block in your agent instructions, telling the agent to call `policy_check` before an outside action. It is off by default. `gbrain config set brain_first.policy_line on` adds it at the next setup or upgrade, and `off` removes it. The line appears only where `policy_check` is reachable: the CLI, the full MCP surface, or the starter surface (through `request_tools`).

## Which tools can my agent call?

The `capabilities` tool answers, for each op name: whether this gbrain build serves it, whether this connection lists it and can call it, and the fix when it cannot. A tool that is callable but not in the tool list says so, with how to call it; it never asks for a new grant.

## Errors

### policy_confirm_required

The change was not applied because this process could not confirm as you: it carries an agent marker (`reason: agent_marker`, the marker is named), has no terminal (`no_terminal`), or the code was not typed (`declined`). Run the command in `fix` in your own terminal, outside the agent session.

### policy_approval_reserved

A reserved setting (`policy.approved.<scope>`, or `brain_first.policy_line` from an agent session) was not changed. Use `gbrain policy` commands, or run `gbrain config set` yourself in your own terminal.

### policy_owner_only

A remote caller tried to write, move or retype the policy page. Change it with `gbrain policy` on the brain host.

### policy_malformed

The policy fence does not parse; the message names the line and column. While it is malformed, agents get the last approved revision, or ask for every verb when nothing was ever approved. `gbrain policy show --check` shows the problem and `gbrain policy edit` fixes it.

### policy_denied

In `enforced` mode, the policy denies this action, so it did not run. The answer names the rule. Change the rule with `gbrain policy allow` or `ask` if you want it to run, or have the agent do something else.

### policy_budget_exhausted

In `enforced` mode, the budget named in the answer (rule, window, limit, what is left and when the window resets) has no room for this amount, so the action did not run and nothing was held. Wait for the window to reset, spend less, or raise the limit with `gbrain policy allow`.

### policy_approval_required

In `enforced` mode, this action needs your approval and did not run. Run `gbrain policy approve <approval_id>` (the id is in the answer) in your own terminal, then have the agent send the same call again with `approval_id`. See [Approving one action](#approving-one-action).

### policy_approval_invalid

The `approval_id` sent with the call does not cover it: it was never approved, it was already used, it expired, it is unknown, or the call differs from the one you approved (another tool, connection, amount or parameter). Send the call without `approval_id` to get a new request, and approve that one.

### policy_upgrade_reapproval

The stored approval of a scope does not verify in this gbrain version, so agents ask before every outside action in that scope until you approve the page again. Run the `gbrain policy accept <revision>` line in the answer, or from `gbrain policy status`, in your own terminal. Approvals made by earlier versions that verify stay valid with no step.

The same code marks a stored enforcement mode that no longer verifies (`enforcement_unverified` in `policy_check`). In `enforced` mode every outside action asks until you run the `gbrain policy enforce <mode>` line it names; in `advisory` and `host` mode nothing else changes.

### policy_revision_stale

The revision you tried to approve is not the page's current one. `gbrain policy status` shows the pending revision to approve instead.
