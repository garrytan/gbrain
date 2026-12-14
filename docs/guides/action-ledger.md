# Action ledger

The action ledger records what your agents did for you outside the brain: a message sent, a subscription cancelled, a bill paid, a sign-up. Each entry says what was done, what it cost or saved in money and minutes, and whether there is evidence. gbrain adds up the totals itself, so a weekly summary never depends on a model doing arithmetic.

## Quick start

```bash
gbrain ledger                         # totals for the last 30 days, time saved first
gbrain ledger --since 7d --verb spend # one verb, one week
gbrain ledger add cancel --summary "Cancelled the acme-example trial" --saved 12 --currency USD --period monthly --estimated
gbrain ledger entries --since 7d      # the actions themselves, newest first
gbrain ledger confirm <action_id> --minutes 20   # you confirm the amounts and the 20 minutes it saved
gbrain ledger digest --week --save    # the week as text, kept as a private page
```

Agents log actions with the `log_action` tool after they act, read one back with `get_action`, list them with `ledger_entries` and read totals with the `ledger` tool.

## What an entry holds

Each action is a private page at `actions/YYYY/MM/<id>` (type `agent_action`). Its fields are fixed, and gbrain refuses an entry with a field it does not know (`action_invalid`):

| Field | Meaning |
|---|---|
| `action` | The verb (the same verbs as the [agent policy](agent-policy.md)), status, time, a summary of at most 200 characters, the counterparty, the harness and the actor. gbrain records the actor from the connection; a caller cannot set it. |
| `money` | Currency, `spent`, `saved` with `saved_period` (`one_time`, `monthly` or `yearly`; never converted to a yearly figure) and `estimated`. |
| `minutes_saved` | Minutes the action saved, as the agent estimated them. Totals count them as estimated until you confirm that number. |
| `minutes_confirmed` | Set by gbrain when you run `gbrain ledger confirm <action_id> --minutes <n>` with the number the action records. A caller cannot set it. |
| `evidence` | Refs to what shows the action happened: a page slug, or a URL. |
| `approval` | Who approved it (`owner`, `policy` or `none`), the policy rule and its revision. |
| `claim_basis` | Set by gbrain: `evidenced` when an evidence ref is a page the writer can read, `user_confirmed` after `gbrain ledger confirm`, otherwise `estimated`. |

"Evidenced" means a readable page backs the entry. gbrain checks that the page exists and that the writer can read it the ordinary way, not that the page shows the amount. A URL alone is not evidence gbrain can read.

An amount logged as done needs evidence gbrain can read, or `estimated: true`; otherwise it is refused (`money_unevidenced`).

## Time saved

The `ledger` totals and the weekly digest add up `minutes_saved` in two buckets:

- **Confirmed**: actions whose minutes you confirmed with `gbrain ledger confirm <action_id> --minutes <n>`, where `<n>` is the number the action records. Confirming the amounts alone (`gbrain ledger confirm <action_id>`) leaves the minutes estimated, and so does every action confirmed before `minutes_confirmed` existed.
- **Estimated**: every other done action with minutes.

One action adds at most 480 minutes (8 hours) to either bucket; `minutes.capped` says how many actions were cut to that. The totals report `minutes: {confirmed, estimated, confirmed_actions, estimated_actions, capped}`, and the text leads with one line such as:

```
Time saved: 45 min confirmed by you; agents estimate 2 h 10 min more over 6 actions. Money saved: with evidence none; confirmed by you 12.00 USD monthly; estimated 30.00 USD one time.
```

Minutes are added up as minutes: never converted to money and never projected over a year. Money is added up per currency, with no exchange rates.

Statuses move forward only: proposed, then approved, then done, failed or cancelled. A done action can become reversed, and is never edited. To correct one, log a new action with `supersedes` set to the old `action_id`; once the correction is done, totals count only the correction. A correction that is still proposed, or that failed or was cancelled, leaves the old action counted. A correction that was done and then reversed still replaces the old action, and counts nothing itself.

## Who reads what

The owner, local commands and the owner's own agents read every action. A member's actions are labelled readable by that member and the owner, so a member reads its own actions and their totals. A member with a private-page grant on the `default` source also reads the owner's actions that carry no readers label, as far as the folder rules on `actions/` (`gbrain access rule add`) allow, the same way it reads any other private page. On the Rust engine, which cannot run that read yet, a member reads only the actions labelled readable by it. A guest, a group or an audience of several people reads none. No caller sees a count of actions it cannot read. Remote callers record actions only through `log_action` and `policy_reserve`, and cannot set `minutes_confirmed` or `claim_basis: user_confirmed` (only `gbrain ledger confirm` in your own terminal does); a direct page write to an action page is refused (`ledger_log_action_only`). The ledger lives in the `default` source, so a connection whose write grant is another source records nothing and gets `permission_denied`, and a connection that cannot read `default` reads no actions.

### Keeping the owner's actions to the owner

By default an action the owner or a local command logs has no readers label, so a member key with private-page grants on `default` can read it. To keep such an action to the owner only, pass `owner_only: true` to `log_action` or `policy_reserve`, or turn it on for every owner action:

```bash
gbrain config set ledger.owner_only true
```

Either way the action is labelled readable by the owner's member, which needs one configured (`gbrain access owner set <member>`); without one the call is refused with `ledger_owner_member_missing` and nothing is recorded. The setting is off by default and changes no action logged before it.

A labelled action is read through its label. A token or OAuth client that is not bound to a member (`gbrain auth rescope --token <name> --member <id>`) then no longer reads it at the page layer, even if it read the owner's unlabelled actions before; bind the owner's own tokens to the owner's member before turning this on.

## Reading actions back

`get_action` returns one action by its `action_id`, or by the `request_id` you sent with `log_action` or `policy_reserve`. `ledger_entries` lists the actions you can read in a window (`since`, default 30 days), newest first, filtered by `verb`, `status`, `counterparty` or `harness`, up to `limit` (default 50, at most 200) per page; pass the `next_cursor` it returns as `cursor`, with the same filters, for the next page (a cursor sent with other filters is refused; later pages keep the first page's window). Both return the action's fields (verb, status, time, summary, counterparty, harness, actor, amounts, minutes, claim basis, approval, evidence refs, supersedes, hold) and never gbrain's call fingerprints, and both write nothing. Each entry also says who can read it: `readers` is the page's `readable_by` list (a member's action names the member and the owner), or `null` when it names none, and `visible_to` is `owner_and_listed` when readers are set, else `owner_and_private_grant_members`: an action with no readers is readable by the owner and by any member key with private-page grants on the `default` source. They read only actions you may read, by the rules above: a missing action and one you cannot read both answer `ledger_action_not_found`. `get_action` is in the `action-policy` pack (`request_tools {"pack":"action-policy"}`) and on `full`.

When a `log_action` or `policy_reserve` response is lost, do not act again. Read the action back with the same `request_id`:

1. Call `get_action {request_id}`.
2. If it answers `write_pending`, wait a few seconds and call it again, at most five times.
3. If it returns the action, the call landed: carry on with its `action_id`.
4. If it answers `ledger_action_not_found`, the action was not found or is not readable to you (a connection that may record but not read actions always gets this). Send the original call again, the same tool (`log_action` or `policy_reserve`) with the same arguments and `request_id`: a replay never records twice, and it returns the first answer with `replayed: true` when the first call landed. Never switch tools, and never repeat the outside effect itself.
5. Any other error (a storage error, for example) says nothing about whether the call landed: retry the read.

If you sent no `request_id` (or a blank one), do not resend: without a `request_id`, a retry can record a duplicate spend or budget hold. Check `ledger_entries` or ask the host owner to reconcile it. Over the [thin-client stdio bridge](../architecture/thin-client.md#stdio-bridge), a lost `log_action` or `policy_reserve` reply returns `write_outcome_unknown` (`retryable: false`) with `fix` pointing to `get_action` when you sent a `request_id`, or `ledger_entries` when you did not.

## Budget holds

`policy_reserve` checks the [agent policy](agent-policy.md#budgets), including its day, week and month budgets, and holds the amount for 24 hours in one step, so two agents cannot both be allowed the last of a budget. It returns the `policy_check` answer and a reservation. After acting, the agent calls `log_action` with the reservation's `action_id`, `status: "done"` and the amount it spent, which settles the hold; a settle with no amount records the held amount as an estimate. A live hold counts toward every budget window until it is settled, even one that started after the hold was made, and a settled hold's spend counts in the window it was settled in. A hold that expires without a result counts toward nothing, cannot be settled (log the spend as a new action), and is listed in the weekly digest as unconfirmed. The harness policy hook holds a spend it lets through as `hook:<tool_use_id>` and settles it from the post-tool hook; a spend it asks about is held for 15 minutes. Request ids that start with `hook` are the hook's own, and `log_action` refuses them from anyone else. A hold placed with `dispatch: true` means the action ran right after the answer (a harness hook passes it), so its outcome may be unknown: it never expires, counts until `log_action` settles it as done, failed or cancelled, and a done settle keeps the time it was dispatched, so the spend stays in that window. A deny holds nothing. A retry with the same `request_id` returns the same reservation and the answer it first got; a retry that changed the call is refused (`idempotency_conflict`).

A budget counts the actions its caller can read: a member's own, or every action for the owner. A caller that reads no actions, such as a guest, gets `ask` on every budget.

In the policy's `advisory` and `host` [enforcement modes](agent-policy.md#enforcement-modes), budgets are advice and your harness enforces any money cap. In `enforced` mode, `policy_reserve` refuses a spend the budget has no room for (`policy_budget_exhausted`) and holds nothing. `policy_reserve` is the only tool that places holds.

## Commands

| Command | What it does |
|---|---|
| `gbrain ledger [--since 30d] [--verb <verb>] [--counterparty <name>] [--json]` | Totals: spent and saved per currency (`--since` reaches back at most 3660 days), split into with evidence, confirmed by you and estimated; counts by verb and counterparty; live and expired holds. |
| `gbrain ledger add <verb> --summary <text> [options]` | Records an action yourself. Options: `--spent <n>` or `--saved <n> --period one_time\|monthly\|yearly`, `--currency USD`, `--estimated`, `--evidence <slug>` (repeatable), `--counterparty <name>`, `--status`, `--at <iso>`. |
| `gbrain ledger get <action_id> [--json]` | One action: verb, status, amounts, minutes saved, claim basis, approval and evidence. |
| `gbrain ledger entries [--since 30d] [--verb <verb>] [--status <status>] [--counterparty <name>] [--harness <name>] [--limit 50] [--cursor <c>] [--json]` | The actions in a window, newest first, a page at a time. |
| `gbrain ledger confirm <action_id> [--minutes <n>]` | Marks a done action's amounts as confirmed by you, and prints its minutes saved. `--minutes <n>`, the number the action records, confirms the minutes too; a different number is refused. Runs only in your own terminal, never from an agent session. |
| `gbrain ledger digest --week [--save]` | The last 7 days as text, with no model call; `--save` keeps it as a private page under `actions/weekly/`. |

## Repo-less brains

The ledger works the same on a brain with no git repository: entries are pages in the database, and each change keeps a saved version.

## Errors

### action_invalid

The entry did not have the `agent_action` shape: an unknown field, a bad status, verb, amount or currency, or a page outside `actions/YYYY/MM/<id>`. Fix the field the error names and call again with the same `request_id`.

### action_not_found

The `action_id` names no action this caller logged or can read. Use the `action_id` that `log_action` or `policy_reserve` returned.

### ledger_action_not_found

`get_action` found no action with that `action_id` or `request_id` that you can read. A missing action and another member's action answer the same. A `request_id` finds only calls made under the same identity (the owner, or one member) through the same gbrain host. Use the `action_id` that `log_action` or `policy_reserve` returned, or list what you can read with `ledger_entries`. After a lost response, send the original call again (the same tool, arguments and `request_id`): it returns the first answer with `replayed: true` if that call landed, and records it once if it did not.

### action_transition_invalid

The action cannot move to that status. A done action is never edited, and a failed, cancelled or reversed one is final. Log a new action with `supersedes`.

### money_unevidenced

An amount was logged as done with no readable evidence and without `estimated: true`. Add the slug of a saved page that shows it, or mark it estimated.

### ledger_log_action_only

A remote caller tried to write an action page directly. Use `log_action` or `policy_reserve`.

### ledger_scan_too_large

The window holds more actions you can read than one read totals (5,000), or more than 50,000 actions in all. Other people's actions never count toward the 5,000. The answer has `state: partial`, no totals (or, from `ledger_entries`, no entries), and the narrower call to make instead.

### ledger_busy

Another reservation was being checked, or an earlier action was still being written. Retry `policy_reserve` in a few seconds with the same `request_id`. A running write whose writer stopped (its claim expired) is left to recovery and never holds up a reservation; a queued write still does, since it may commit. A `log_action` or `policy_reserve` call that answers `write_pending` names the `request_id` to retry with, including one gbrain generated.

### ledger_owner_member_missing

`owner_only: true` was passed, or `ledger.owner_only` is on, but no owner member is configured, so gbrain cannot label the action and recorded nothing. Set one with `gbrain access owner set <member>`, or call again without `owner_only`.

### ledger_confirm_required

`gbrain ledger confirm` ran from an agent session or with no terminal. Run it yourself in your own terminal.
