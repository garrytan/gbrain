# Household records

GBrain can keep track of the things a home runs on: bills, supplies that run out, birthdays, school forms,
appointments, returns, store credits and renewals. Ask `household_due` (or run `gbrain household due`) and it tells
you what is overdue, at risk or coming up at home, ranked, each with a plain reason and a proposed next step. Teams
get the same records for shared deadlines, renewals and invoices ([Teams](#teams)), and `at_risk` (`gbrain at-risk`)
answers for home and teams together. Your agent also hears about it at the start of every session
([What needs you this week](#what-needs-you-this-week)).

GBrain never acts on its own. It never buys, pays, books, calls or sends. Every proposed step carries
`requires_approval: true`, so your agent asks you first. If a spending policy is set up, its advice appears next to
the proposal in `policy_advice`; it never switches the approval off.

Everything here works on a keyless brain with no git repository. No household call makes a model call.

## Records versus tasks

A household record is something that comes back or has a date the house cares about: the water bill every month,
coffee beans every two weeks, a birthday every year, a form due Friday. Put one-off to-dos that belong to a project
(a renovation plan, a trip) on that project's page or in your task tool instead. A rule of thumb: if missing it
costs money, a late fee or a hurt feeling, and it has a date or a rhythm, it is a household record.

## Adding records

```bash
gbrain household add bill --title "Water" --due 2026-12-03 --recurs monthly --amount 60 USD
gbrain household add supply --title "Coffee beans" --cadence 14d --last-done 2026-11-20
gbrain household add birthday --title "Alice birthday" --on 03-14 --about people/alice-example --about-role adult
gbrain household add deadline --title "Field trip form" --due 2026-12-02 --school --about people/robin-example --child
```

Kinds: `bill`, `supply`, `birthday`, `deadline`, `appointment`, `return`, `credit`, `renewal`. Dates are strict
`YYYY-MM-DD` (birthdays take `MM-DD`), with or without quotes when you write the page yourself; a cadence is a number and a unit (`14d`, `2w`, `6m`, `1y`).
Agents call the `household_add` tool with the same fields.

A record gbrain cannot read, such as a bill with `due: December 2` or an amount without a currency, is never passed over
in silence: `gbrain household due` and `gbrain at-risk` answer "Not an all-clear", name the page and say what to
change. They also say how many items the limit left out, and which filters the call was narrowed by.

## Renewals

A renewal is a subscription or contract you keep or cancel by a date: a streaming plan, software seats, an insurance
policy. Its date is the last day to cancel (`--cancel-by`, the same field as `due`); `--renews-on` notes the day it
renews. It turns at risk 7 days before the cancel-by date, and its proposed step is "Keep or cancel <title> by <date>"
(verb `renew`), which needs your yes like every other step.

```bash
gbrain household add renewal --title "Streaming plan" --cancel-by 2026-12-04 --renews-on 2026-12-05 --recurs monthly --amount 15 USD
gbrain household mark household/money/renewal/streaming-plan renewed     # next cancel-by date follows --recurs
gbrain household mark household/money/renewal/streaming-plan cancelled   # the record is done
```

Renewals live under `household/money/renewal/` and are read by adults only, like bills.

## Marking what happened

```bash
gbrain household mark household/money/bill/water paid --on 2026-12-02
gbrain household mark household/supplies/coffee-beans bought
```

Events by kind: bills take `paid`, supplies `bought`, appointments `booked`, deadlines `submitted`, returns
`returned`, credits `used`, renewals `renewed` and `cancelled`, and birthdays `gift_ideas`, `gift_bought` and `given`. `done` and `skip` work on the dated
kinds, and `pause`, `resume` and `archive` on every record. A paid monthly bill moves to its next month; a bought supply
starts its cadence again, also when you buy it before its date, and one without a cadence is done.

One mark settles one date. When two people, or two agents, mark the same bill as paid, the second mark stays in the
timeline and the next bill stays open: the answer has `settled: null` and the date that is still open in `next_due`. A
mark counts as a repeat while the next date is still ahead and the last mark is less than half a period old. To settle
the next date ahead of time, name it:

```bash
gbrain household mark household/money/bill/water paid --due 2027-01-03
```

An appointment marked done up to a week before its booked date (half its cadence at most) settles that date. A date
further ahead is kept as the next visit.

## Who can read what

Each record's readers come from one placement table, recomputed on every write:

| Records | Folder | Read by |
|---|---|---|
| Bills, credits and renewals | `household/money/` | adults only |
| Returns | `household/returns/` | adults only |
| Supplies, appointments, birthdays, deadlines | `household/supplies/`, `household/appointments/`, `household/birthdays/`, `household/deadlines/` or `household/school/` | adults, helpers and family chats |
| Anything about a child | `household/kids/` | adults only |

A child is a subject page with `household_role: child` (`--child` on `household add` writes it). A subject GBrain
cannot classify (no page, or no `household_role`) is treated as private: the record stays adults only until the
subject is classified. You can narrow a shared record with `--audience adults`, or by writing your own `readable_by`
on it: GBrain keeps the readers you name that the table allows (on a brain that serves one person, exactly as you
wrote them). Nothing widens a record past the table. A record is a page with `type: household`; a page that only
sits in a `household/` folder is not one.

On a brain that serves one person, records carry no reader list and you read everything. On a brain that serves several
people, each record names the owner and the `household-adults`, `household-helpers` and `household-chats` groups
its row allows. To reclassify a subject, run `gbrain household replace --about <slug> --role <role>` on the brain host
(or `household add --child` with a new record): it narrows the records about the subject to adults first, then sets
the role. On a brain that serves several people, only the owner's MCP connection can give, change or remove a subject's role (with
`household_add`, `put_page`, `edit_page` or sync) or delete a subject page; any other connection is refused with `household_reclassify`, the same way whatever records exist, so the refusal says nothing about records it cannot read. An edit or sync that narrows a subject while records about it are still shared is refused
([household_reclassify](#household_reclassify)), and so is making a child of a subject page that sync deleted and
wrote again; only the owner can turn a child into another role.
Every write path runs these checks against the stored page and the new one: `put_page`, `edit_page`, the household
tools, sync and imports (a household page too large for the streamed import is held), and `delete_page`. A remote
agent cannot widen a record: it cannot change its type, drop a child from its `about`, remove `audience: adults`,
change it to a shared kind, or widen its `readable_by`. It also cannot delete a subject that records are about.
`gbrain household replace` with no `--about` recomputes every record's readers, archived records included and however
many there are, for example when the brain starts
serving several people. Run it right after you add the second person: until it runs, records written while the brain
served one person carry no reader list. `household_due` leaves them out for remote callers and says so
(`household_placement_stale`), but a direct page read still returns them, and making a subject a child counts them as
shared with helpers, so it is refused until the replace runs. Explicitly passing a blank, empty, `null`, or malformed
`--about`, `--role`, or `--source` selector (or an empty or `null` `source_id`, `about`, or `role` on `household_replace`) fails closed with
`invalid_params` before changing any record instead of falling back to the ambient source or a whole-source replace; `gbrain household due`,
`add`, `mark`, and `list` likewise reject blank scoping flags (and `due` rejects multi-slug `--about`).

To set up the people, groups, folder rules and keys in one step, run `gbrain setup <harness> --shape household`
([tutorial](../tutorials/household-brain.md)).

## Teams

A team record is a household record for one team: a shared deadline, a SaaS renewal, a vendor invoice. Add `--team
<group>` (the `team` field on `household_add`), where the group is an access group on the brain:

```bash
gbrain access group add team-a --members alice-example,bob-example   # the brain owner, once
gbrain household add deadline --title "Quarterly report" --due 2026-12-03 --team team-a
gbrain household add renewal --title "Design tool seats" --cancel-by 2026-12-05 --recurs yearly --amount 240 USD --team team-a
```

The record is written with `audience: team` and `team: team-a`, lives under `team/team-a/due/<kind>/<slug>` (so two
teams can each have a "Quarterly report" without colliding), and is read by the brain's owner and the `team-a` group
only. A record about a child is still kept to adults, whatever its team. A narrower `readable_by` you write is kept;
a remote agent cannot move a team record to the home audience or otherwise widen it.

Teams need a brain that serves several people. On a brain that serves one person a team record is refused with
[household_team_needs_members](#household_team_needs_members); a group that does not exist is refused with
[household_team_unknown](#household_team_unknown); and a connection outside the team (other than the owner's) is
refused with [household_team_not_member](#household_team_not_member). `household_due` stays about home; team
records appear in `at_risk`. Everything works the same on a brain with no git repository.

## What needs you this week

`at_risk` (`gbrain at-risk`) answers "what needs me this week?" across home and teams with the same scan, ranking
and reasons as `household_due`. Each item names its `audience` (`home` or `team`) and `team`. `--audience home|team|all`
and `--team <group>` narrow it; `--include at_risk|due|all`, `--kinds`, `--window-days` and `--as-of` work as in
`household_due`. A read that could not see every record answers `state: partial` with a code and the call that
narrows it, never an empty all-clear.

At the start of each session, your agent also gets a short block (on by default; turn it off with
`gbrain config set context.at_risk off`):

```text
Needs you this week (at_risk, 2026-12-01): 1 overdue, 2 at risk. Every action needs the user's yes. Lines marked [DM only] are adults-only or one team's: use them for the work, never volunteer them in a group chat, and offer them in a private chat.
- [overdue] "Acme invoice was due 2026-11-28 (3 days ago)." (team/team-a/due/bill/acme-invoice, team team-a) [DM only]
- [at_risk] "School photo form is due 2026-12-03, in 2 days." (household/school/school-photo-form)
```

It shows at most 5 lines and only when something is overdue or at risk. A line a family chat cannot read (a bill,
renewal, return or credit, a record about a child, a team's record, or one whose readers leave out the family chats
group) ends in `[DM only]`, so an agent in a group chat uses it for the work but never volunteers it there; the
owner still gets every line. If the shared session-start budget cannot fit
it, it shrinks to one line (`at_risk: 3 items need you; call at_risk.`). OpenClaw gets the same block once per
session through gbrain's core-memory lane when `gbrain serve` answers it, and pull callers get it from `context_pack`
with `at_risk: true` (private records only with `include_private: true` on a trusted local call). Only the owner's
own local session is pushed the block: a member-bound or read-only serve, `gbrain serve --http` and OpenClaw's
direct-Postgres path push nothing, and their callers ask `at_risk` instead. Quarantined pages and pages under the
caller's trust floor never count.

### At-risk digest

The block never scans your brain at session start. GBrain keeps a small candidate list in a database setting
(`at_risk.candidates`; never written to git or exported) holding each live record's slug, dates and stored readers,
no titles. Household writes rebuild it, `gbrain serve` rebuilds it at startup, and a read that sees a newer household
write than the list rebuilds it first. Every read is computed for the caller who asks:

- Only records the caller may read count: its sources, its readers, and (on the session-start push) never a private
  or quarantined page. The local session-start hook speaks for the brain's owner; a remote session reads as its own
  member, so a team-A member never sees a team-B title, slug or count. Deleted records, other teams' records and
  private ones are left out before the 2,000-record limit counts anything, so they never use it up.
- Trust follows each page's effective tier, the same verdict proactive search results use: the caller's trust floor,
  and with `trust.agent_activation suppress` no unconfirmed agent-written record flagged as instructions. The block
  shows reasons with no trust label, so a record from a guest source or other external content never appears in it,
  whatever its stored tier; `at_risk` still returns it, labelled.
- States are worked out against today's date in `brain.timezone` at every read, so a bill due tomorrow turns overdue
  the day after with no write and no autopilot.
- Every item that would be counted is read again from its page, under the caller's own access, before it is shown.
  A member who leaves a team, or a record narrowed after the list was built, drops out of the next read.

When the digest cannot be checked it says so instead of showing a count: `at_risk incomplete (<code>): run gbrain
at-risk, or call at_risk.` The codes are `at_risk_digest_stale` (the list could not be rebuilt),
`at_risk_digest_unverifiable` (more than 50 overdue or at-risk records left to check after the privacy and trust
filters), `household_scale` (more than 2,000 records the caller can read, or more than 20,000 live records in the brain) and
`at_risk_read_failed`.

## Check it across harnesses

The household tools are meant to give every agent the same answer. `test/e2e/household-cross-harness-real.serial.test.ts`
checks that with real agents on a keyless brain with no git repository, seeded with an invented household
(`bun scripts/synthetic-household.ts <dir>` seeds one for you to try):

1. Claude Code, with gbrain connected, adds a gas bill and marks the milk bought.
2. A new Codex session, with gbrain connected, answers "what's at risk at home this week?" through `household_due`.
   Its list has to match a ranking worked out by hand, in order, with each item's page slug.
3. The same two steps run again with gbrain disconnected, using only each tool's own notes file (`AGENTS.md`). That
   answer is reported, not checked: the log lists the items it missed and added, next to the brain's list.

It costs a few dollars of model use, so it runs only when you ask:
`GBRAIN_TEST_LIVE_HOUSEHOLD=1 GBRAIN_TEST_KEEP_PROVIDER_KEYS=1 bun test test/e2e/household-cross-harness-real.serial.test.ts`,
with the `claude` (2.1.280 or newer, for Opus 5.5) and `codex` commands, and `ANTHROPIC_API_KEY` plus `CODEX_API_KEY`
or `OPENAI_API_KEY`. If you ask for it and something is missing, it fails and names what. It uses no judge and publishes
no number. The seed script refuses a directory that already has a `.gbrain` folder, and removes the folder it made if seeding fails.

## household_team_needs_members

A team record was refused because the brain serves one person. Run `gbrain access serves` (read-only) to see why.
If the brain is set to one person (`access.serves one`), adding a member does not change that: the brain's owner runs
`gbrain access serves several --members <id,...>` on the brain host. Otherwise the brain has fewer than two enabled
members: the owner adds the team's people (`gbrain access member add <id> --groups <team>`). The refusal's `fix` names
the step for your brain.

## household_team_unknown

The record names no team, or a team that is not an access group on this brain. List groups with
`gbrain access group list`, or ask the brain's owner to create it (`gbrain access group add <team> --members <id,...>`).

## household_team_not_member

Only the team's members and the brain's owner write its records. `gbrain whoami` shows the groups your connection
acts as; ask the owner to add you (`gbrain access group add <team> --members <your id>`), or write a home record.
A raw `put_page` of another team's record is refused too (`readable_by_invalid`), since its readers would leave you out.

## at_risk_read_failed

`at_risk` could not read every record in scope, so it answered `state: partial` with no items and no counts rather
than an all-clear. Call it again, or narrow it with `kinds`, `team` or `source_id`.

## household_exists

`household_add` refused because a record with that slug already exists. Mark the existing record instead
(`gbrain household mark <slug> <event>`), or pass `--slug` with a different name if it really is a second record.

## household_scale

`household_due` found more household records than it reads in one call (2,000), so it returned nothing rather than a
partial ranking. Archived records and records your filters leave out do not count toward the 2,000. Narrow the read with `kinds`, `about`, `handled_by` or `source_id`, and archive records you no
longer need (`gbrain household mark <slug> archive`).

## household_reclassify

A write or delete would have let more people read household records than the placement table allows, so nothing was
written. For a record: a remote agent tried to change its type, drop a child from its `about`, remove
`audience: adults`, change it to a shared kind or widen its `readable_by`. Keep those fields as stored, or ask the
brain's owner, who can make the change with a local write. For a subject page: a remote agent tried to take a child out of `household_role: child`
(changing or removing it), or to give a subject a role that would widen records already kept to adults because of it
(only the owner can), or the subject was narrowed (made a child, or its role removed) while records about it were still shared
with helpers. On a brain that serves several people, a connection other than the owner's is refused for giving,
changing or removing a subject's role, or deleting it, whatever records exist. Run `gbrain household replace --about <slug> --role <role>` on the brain host: it narrows those records
to adults (`audience: adults` on each) and then sets the role. To remove a role, run it without `--role`, then edit
the page again. A subject that records are about can be deleted only on the brain host, and only once no record
about it is still shared with helpers (run `gbrain household replace --about <slug>` first).

## household_transition

A write tried to move a record's status in a way households do not allow, so nothing was saved. An archived record
is final, a paused record is resumed before it can be done, and a done record can only be archived. Record what
happened with `gbrain household mark <slug> <event>` (it keeps the event in the record's timeline), or add a new record
when the old one is archived. This applies to every write, `put_page` and `edit_page` included.

## account_number_key

A field, the body or the timeline of a household record looked like a full account, card or routing number (on any
write: the household tools, `put_page`, `edit_page` or sync), so nothing was saved and the value is not repeated back.
Leave the number out (the last four digits in a title are fine) and keep it in your bank or password manager.
A frontmatter key shaped like a number counts too, and its name is not repeated back either. Calendar dates and date
ranges (`2026-12-03 - 2027-01-03`) are never read as numbers. Keys named `account`, `acct`, `iban` or `routing`
count on their own; a plain `bank` or `card` key only counts when it names the number (`card_number`, `bank_no`).
