# Agent policy

An agent policy tells your agents when they may act for you outside the brain: send a message, spend money, delete something, sign up for a service, place a call or publish. Agents ask before they act, with the `policy_check` tool or `gbrain policy check`, and get one of four answers:

| Decision | What the agent does |
|---|---|
| `allow` | Goes ahead. |
| `ask` | Asks you first. |
| `deny` | Does not do it. |
| `none` | No policy is set, so gbrain adds nothing: the agent follows its harness's own approvals. If you turned enforcement on without a policy, it asks you first before a send, publish, delete, spend, cancel, sign-up or dispute. |

Every answer also carries `requires_approval`, which says whether the agent asks you before acting. One table decides it:

| Decision | `requires_approval` |
|---|---|
| `ask` | Always. |
| `allow` | For spend, cancel, sign_up and dispute, unless your allow rule was added with `--no-approval`. Otherwise no. |
| `deny` | For spend, cancel, sign_up and dispute (the action does not run either way). |
| `none` | No. In `enforced` mode: for send, publish, delete, spend, cancel, sign_up and dispute. |

What the policy adds is one place where your rules live, that every agent reads the same way. Whether gbrain also refuses actions depends on the enforcement mode below.

## Enforcement modes

| Mode | What happens |
|---|---|
| `advisory` (default) | `policy_check` answers advice. Your harness (Claude Code, Codex, OpenClaw) keeps its own approvals, and gbrain refuses nothing. |
| `enforced` | gbrain refuses its own outside actions that the policy denies, asks about or has no budget left for, until you approve that one action. Today these are a page purge run from an agent session (`gbrain delete --purge`, or `gbrain pages purge-deleted` or `gbrain jobs submit purge` with a cutoff inside the 72-hour restore window; all count as delete), and `policy_reserve` past a budget. |
| `host` | Your host decides. gbrain answers advice only and never overrides it, and with no policy set it has no opinion. |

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
| `gbrain policy allow\|ask\|deny <verb> [options]` | Sets one rule. It replaces the rule that says the same thing (see [Changing a rule](#changing-a-rule)) and the reply names what it replaced. `--no-approval` (allow only) lets an allowed spend, cancel, sign_up or dispute go ahead without asking you first. Verbs: send, publish, spend, delete, sign_up, call, book, cancel, dispute, submit, return, use, renew, remind, other. Options: `--amount 60 --currency USD` (or `--amount 60USD`), `--merchant <name>`, `--to self\|household\|known\|new`, `--window per_action\|day\|week\|month`, `--id <rule-id>`, `--note <text>`. |
| `gbrain policy edit` | Opens the rules table in your editor. Needs your own terminal. |
| `gbrain policy show [--check] [--json]` | Prints the rules, and a `Check:` line for a rule that still answers although a later one replaced what it says; `--check` also checks the page parses and is approved. |
| `gbrain policy check <verb> [options] [--json]` | The answer an agent gets, with the rule that decided it. |
| `gbrain policy accept <revision>` | Approves a pending revision (see below). |
| `gbrain policy enforce advisory\|enforced\|host` | Sets the [enforcement mode](#enforcement-modes). |
| `gbrain policy approve <approval_id>` | Approves one action that enforcement held (see [Approving one action](#approving-one-action)). |
| `gbrain policy release [<number>] [--json]` | Lists the saved send rules gbrain holds while enforcement is on; with a number, lets that one go (see [Changing a saved send rule](standing-rules.md#changing-a-saved-send-rule)). Needs your own terminal. |
| `gbrain policy status [--json]` | The enforcement mode, each scope's state, which MCP clients fetched the policy last, and which harness hooks on this machine enforce it (`enforced_by`). |
| `gbrain policy setup --harness claude-code\|codex\|openclaw [--preset <name>] [--dry-run]` | Turns enforcement on for one harness; see [Setting it up](#setting-it-up). |
| `gbrain policy test <tool> [--input <json>] [--harness <h>]` | What the harness hook answers for that call, with `gbrain serve` and from `served.json`. Reads only. |

How rules combine: a rule that names a merchant wins, then a rule with a condition (amount or recipient), then the verb's plain rule. When two rules match at the same level, deny beats ask and ask beats allow. A verb with no rule answers ask, and so does a check that leaves out the merchant, recipient or amount a deny or ask rule depends on. An amount in a currency the rule does not name answers ask. On a shared brain the owner policy and the company policy both apply, and the stricter answer wins; a member, group or guest credential, or an audience of several people, reads only the company policy.

### Changing a rule

Run `allow`, `ask` or `deny` again to change a rule. A new rule replaces the one with the same verb, merchant, recipient, currency and window, so `allow spend --amount 50` ends `allow spend --amount 200`. A limit also ends an allow without one. The reply names each rule it replaced, and the terminal shows the same line before you type the code. A rule about another merchant, recipient, currency or window is never touched.

Two amounts for the same thing stay side by side when each still says something:

- A smaller amount with a looser answer: up to 10 USD without asking, and up to 60 USD with asking.
- An `ask` or `deny` that reaches further than the new rule.

A more specific rule still answers first where it applies, so `deny send` doesn't end `allow send --to known`. The reply lists what is left beside the new rule: rules that answer more loosely or more strictly, rules that allow more than the new limit, and limits or budgets the new rule goes past. It says so when the new rule changes no answer yet. To end one of those rules, set it again or remove it with `gbrain policy edit`.

`--id <rule-id>` replaces the rule with that id, whatever it says.

Before this rule was in place, a lower limit was added beside the higher one and the higher one kept answering. gbrain doesn't guess which of the two you meant: it keeps both, `gbrain policy show` prints a `Check:` line and `gbrain doctor` warns (`policy_valid`). Set the rule you want again and it replaces the other.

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

From an agent session, or with no terminal, the change is saved as a pending revision that changes nothing agents get, and the command prints the `gbrain policy accept <revision>` line for you to run in your own terminal. Remote callers (MCP, HTTP) can read the policy but never write its page. `gbrain config set` refuses `policy.approved.*`, `policy.enforcement`, `policy.approval.*` and `policy.saved_rule.*`.

A change made any other way, for example by editing the page file, shows as `changed_outside_gbrain`: agents keep getting the last approved revision, and `gbrain doctor` (check `policy_valid`) names the revision to review and accept.

The limit: this is tamper-evident against agents writing through gbrain. It is not protection against someone with direct access to the database or the brain host.

## Which tools can my agent call?

The `capabilities` tool answers, for each op name: whether this gbrain build serves it, whether this connection lists it and can call it, and the fix when it cannot. A tool that is callable but not in the tool list says so, with how to call it; it never asks for a new grant.

## Harness hooks

In `enforced` mode, gbrain also gates outside actions your agent runs through its harness's own tools (see [Setting it up](#setting-it-up)): a send, spend or publish MCP tool from another server, or a shell command such as `gbrain delete --purge`. A pre-tool hook asks gbrain before the call and a post-tool hook records it after, so a spend counts once in the budget whether it succeeds, fails or the agent also logs it (`log_action` with `tool_use_id`, which counts at least the amount the hook held). A post-tool hook that cannot reach `gbrain serve` is kept in `<gbrain home>/policy/post-spool.jsonl` and settled once serve is back, so the spend still counts once (a thin client, which has no local serve, keeps nothing). A spend whose post-tool hook never arrives (the harness declined the call) stops counting when its hold expires after 24 hours, and a spend the hook asks about is held for 15 minutes while the prompt waits.

| Harness | Where the hook lives | Deny | Ask |
|---|---|---|---|
| Claude Code | `PreToolUse` and `PostToolUse` in `~/.claude/settings.json` | blocks the call with the reason | Claude Code's permission prompt |
| Codex | `PreToolUse` and `PostToolUse` in `~/.codex/hooks.json`, trusted in `config.toml` | blocks the call with the reason | blocks too (Codex cannot ask) with a one-time approval request: after you run `gbrain policy approve <id>`, the same call retried once runs. Without `gbrain serve` there is no approval to claim, so it stays blocked |
| OpenClaw | `before_tool_call` and `after_tool_call` in gbrain's OpenClaw plugin | blocks the call | OpenClaw's approval request |

Which calls count comes from the tool map (`policy.tool_map`, owner-approved like the policy). The shipped map covers gbrain's own irreversible shell commands (`gbrain delete --purge`, `gbrain pages purge-deleted`, `gbrain jobs submit purge`) and well-known send, spend and publish MCP tools; gbrain's own MCP tools are gated where they run, not by the hook. A small shell prefilter reads each call first and starts gbrain only for a mapped tool, so `ls` or `git status` costs one shell and gets no answer. A shell command the map does not name (`curl`, `gh`) is not classified.

The hook never says allow: it refuses, asks, or stays silent and leaves the call to the harness's own approvals. In `advisory` and `host` mode it stays silent.

### Setting it up

`gbrain policy setup --harness claude-code` (or `codex`, `openclaw`) does four steps and says which are done: it keeps your owner policy (or applies a preset, `ask-all` when you have none), turns enforcement on (you type one code), writes the harness's hooks (for OpenClaw, checks that `gbrain setup openclaw` installed the current plugin) and publishes `served.json`. Running it again keeps what is done and finishes the rest; it exits 1 while the harness is not protected. A harness reads its hooks when a session starts, so start a new session afterwards, and on Codex trust the hook in `/hooks`. `gbrain policy test Bash --input '{"command":"gbrain delete x --purge"}'` shows what the hook would answer. While enforcement is on, `gbrain doctor` warns when a Claude Code or Codex install on this machine has no policy hook (`policy_hook_missing`), or has not run it for 7 days (`policy_hook_silent`). It also warns when a hook says something else about enforcement than the brain (`policy_hook_outdated`).

**If gbrain's folder is deleted.** The hooks live in the harness's settings, so they outlast gbrain's folder. Their command says whether enforcement is on, and `gbrain policy setup`, `gbrain policy enforce` and the owner session keep that current on the machine they run on. With enforcement on, a missing folder or hook script blocks every tool call in Claude Code and Codex, and the message says how to get out: reinstall gbrain and run `gbrain policy setup` again, or delete the two entries that contain `GBRAIN_HOOK_LANE=policy` from the settings file it names, then start a new session. If gbrain itself can't be started, only the calls the tool map names are blocked. If `served.json` is missing, isn't enforced or belongs to another brain, and `gbrain serve` for your brain isn't running, nobody can tell which calls your policy covers, so every call asks (Codex blocks). The message says what to run. With enforcement off or in `host` mode the call goes through, with one line on stderr. To remove gbrain, turn enforcement off first (`gbrain policy enforce advisory`) and delete those two entries before you delete the folder. The hook also names the brain it belongs to. A brain that isn't enforced can't switch off or take over a hook you enforced for another one, for example after a reinstall with an empty brain. To use the new brain, turn enforcement on there, or delete the two entries by hand; then run `gbrain policy setup` again. A hook written by an older gbrain says nothing about enforcement and behaves as before (whether a missing folder blocks depends on the machine's `/bin/sh`) until you run `gbrain policy setup` again; if you want enforcement to stay off, leave the code it asks for empty.

On a thin client (`gbrain init --mcp-only`), `gbrain policy setup` is refused; the hooks there read a copy of the policy fetched from the brain host with `policy_snapshot`, projected to the scopes your credential may read, at most every 15 minutes when a hook or session start runs.

**Where the answer comes from.** When `gbrain serve` is running, the hook asks it over the local socket, and serve reads the policy, the budgets and the approvals from the database right then. Without serve, the hook reads `<gbrain home>/policy/served.json`, a snapshot gbrain publishes after every policy change, at serve startup and every five minutes. It checks only that the file parses, belongs to you, is readable by you alone and is less than a day old; anything it cannot trust asks (`policy_served_missing`, `policy_served_stale`), and it lets no mapped call through on its own, since it cannot check budgets or approvals. Outside `enforced` mode the prefilter's map starts with a `#silent-until` line, so the hooks stay quiet until the copy is a day old; a copy nobody refreshed since then gates like an enforced one, since enforcement may have been turned on elsewhere. A tool input over 64 KB is sent cut (strings to 1 KB) and marked truncated, and serve then counts every input matcher as a hit; a spend whose amount the cut dropped asks, and so does a cut input that more than one map entry covers.

**What it does not protect against.** The hook guards against an agent acting past its policy, not against a program running as you. Anything that runs as your user can edit `served.json`, the prefilter's map or the harness's settings file, `GBRAIN_HOOKS=0` turns off gbrain's memory hooks but not the policy hook (turn enforcement off with `gbrain policy enforce advisory` instead), and a hook process that starts and then crashes fails open on Claude Code and Codex (OpenClaw's plugin blocks when gbrain cannot answer on an enforced brain). `gbrain serve` and `gbrain doctor` compare `served.json` with the approvals and report `policy_served_mismatch`; serve then publishes it again.

## Errors

### policy_confirm_required

The change was not applied because this process could not confirm as you: it carries an agent marker (`reason: agent_marker`, the marker is named), has no terminal (`no_terminal`), or the code was not typed (`declined`). Run the command in `fix` in your own terminal, outside the agent session.

### policy_approval_reserved

A reserved setting (`policy.approved.<scope>`) was not changed. Use `gbrain policy` commands in your own terminal.

### policy_owner_only

A remote caller tried to write, move or retype the policy page. Change it with `gbrain policy` on the brain host.

### policy_malformed

The policy fence does not parse; the message names the line and column. While it is malformed, agents get the last approved revision, or ask for every verb when nothing was ever approved. `gbrain policy show --check` shows the problem and `gbrain policy edit` fixes it.

A rule cannot hold an unprintable character (tabs and line breaks are fine). If a policy you approved in an earlier version holds one, its deny and ask rules and its budgets stay in force, and everything it allowed asks you first, until you remove the character with `gbrain policy edit` and approve the rules again.

### policy_denied

In `enforced` mode, the policy denies this action, so it did not run. The answer names the rule. Change the rule with `gbrain policy allow` or `ask` if you want it to run, or have the agent do something else.

### policy_budget_exhausted

In `enforced` mode, the budget named in the answer (rule, window, limit, what is left and when the window resets) has no room for this amount, so the action did not run and nothing was held. Wait for the window to reset, spend less, or raise the limit with `gbrain policy allow`.

### policy_approval_required

In `enforced` mode, this action needs your approval and did not run. Run `gbrain policy approve <approval_id>` (the id is in the answer) in your own terminal, then have the agent send the same call again with `approval_id`. See [Approving one action](#approving-one-action).

### policy_approval_invalid

The `approval_id` sent with the call does not cover it: it was never approved, it was already used, it expired, it is unknown, or the call differs from the one you approved (another tool, connection, amount or parameter). Send the call without `approval_id` to get a new request, and approve that one.

### policy_upgrade_reapproval

The stored approval of a scope does not verify in this gbrain version, so agents ask before every outside action in that scope until you approve the page again. Run the `gbrain policy accept <revision>` line in the answer, or from `gbrain policy status`, in your own terminal. Approvals made by earlier versions that verify stay valid with no step. Until then `gbrain policy allow`, `ask` and `deny` refuse with this code, because a change to a policy gbrain can't verify would drop the rules already in it.

The same code marks a stored enforcement mode that no longer verifies (`enforcement_unverified` in `policy_check`). In `enforced` mode every outside action asks until you run the `gbrain policy enforce <mode>` line it names; in `advisory` and `host` mode nothing else changes.

### policy_revision_stale

The revision you tried to approve is not the page's current one. `gbrain policy status` shows the pending revision to approve instead.

### policy_ask

In `enforced` mode, a rule asks before this action, so the harness policy hook asked you: Claude Code shows its permission prompt and OpenClaw its approval request. Codex cannot ask, so it blocks the call with a reason that starts with `policy_ask` and names an approval request. Run `gbrain policy approve <id>` in your own terminal, and the agent then retries the same call once, within 10 minutes. Or change the rule.

### policy_served_missing

`gbrain serve` did not answer the hook and this machine has no `served.json` it can trust (missing, unreadable, readable by other users, or another user's), so the hook asked. Run `gbrain policy show` in your own terminal, which publishes it, or start `gbrain serve`.

### policy_served_stale

`gbrain serve` did not answer the hook and `served.json` is more than a day old, so the hook asked. Run `gbrain policy show` or start `gbrain serve`.

### policy_hook_timeout

The hook did not answer within 3 seconds, so it asked (Codex and OpenClaw blocked the call). Run `gbrain doctor` to see what slowed it, then retry once.

### policy_served_mismatch

`served.json` differs from the approved policy: another program changed it, or the policy changed while `gbrain serve` was not running. `gbrain serve` publishes it again on its next refresh; `gbrain policy show` does it now.

### policy_hook_missing

Enforcement is on, but Claude Code or Codex on this machine does not run gbrain's policy hook (missing, incomplete or not trusted in Codex), so its own tool calls are not gated. Run the `gbrain policy setup --harness <harness>` line the message names.

### policy_hook_outdated

The hook's own command says whether enforcement is on, and that decides what a tool call does if gbrain's folder is ever deleted. On this machine it says something else than the brain, for example because an older gbrain wrote the hook, enforcement was changed from another machine, or the hook was enforced for another brain. Do what the message says, then start a new session in that harness.

### policy_hook_silent

The hook is installed, but the harness has not run it for 7 days: it may be turned off in the harness, or the harness reads another settings file. Run `gbrain policy test`, make one gated call in the harness, and run `gbrain doctor` again.

### policy_publication_failed

The policy change was saved, but `served.json` could not be written, so a hook without `gbrain serve` still reads the previous snapshot. Fix what the message names (disk space, permissions on `<gbrain home>/policy`), then run `gbrain policy show`.
