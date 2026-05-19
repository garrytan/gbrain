# Plan: civic sources + first ability shipped end-to-end

**Status:** scoping, 2026-05-02. Discussed with Brad; the concrete
shape below is what we agreed to. Jamie is actively prototyping use
cases on the existing `priv/abilities/reporting/government-meeting-watch/`
scaffold — this plan is "what does it take to make that ability real
end-to-end for a Bay Area customer."

## What we're building

One ability (`government-meeting-watch`) ships end-to-end for ~10
manually-onboarded Bay Area customers. The customer sees a daily
brief in their inbox covering the meetings + topics they care about.
The brief is good enough that researchers / watchdogs / politicians
read it and pay for it.

That's the bar. Everything below either gets the brief into someone's
inbox, or it's deferred.

## Audience for v1

The first cohort is Jamie's, onboarded by hand on calls. Sales fills
the configuration via `/ministry`. No self-serve. This is deliberate:
manual onboarding teaches us what blanks the next ability needs and
what makes a brief worth paying for.

## The shape, end-to-end

```
1. Sales onboards a customer on a call.
2. Sales opens /ministry/orgs/<id>/abilities/government-meeting-watch
   and fills the form: which sources, which topics, which recipients.
3. The form creates an AbilityInstance row + an Oban scheduled job.
4. Daily, the worker:
   a. For each source on the instance, asks the source's adapter
      "any new meetings since last run?"
   b. New meetings get fetched + persisted to source_meetings.
   c. The brain's summarization skill reads the new meetings,
      filters by the instance's topics, writes the brief.
   d. The brief gets emailed to the recipients.
5. The work log on the harness's home surface shows "today: 3 meetings
   pulled, 2 matched topics, 1 brief sent."
```

## What's designed upfront

These are the parts where we already know the shape and refactoring
later is expensive. We get them right now.

### Source catalog

Folder-per-source, mirrors `priv/plans/` and `priv/abilities/`:

```
priv/sources/
├── sf-board-of-supervisors/
│   └── source.md
├── sf-planning-commission/
│   └── source.md
├── oakland-city-council/
│   └── source.md
└── ...
```

`source.md` frontmatter:

```yaml
---
jurisdiction: "San Francisco, CA"
body: "Board of Supervisors"
region: bay-area
portal_url: "https://sfgov.legistar.com"

adapter: legistar
adapter_config:
  client: "sfgov"
  body_id: 1
  timezone: "America/Los_Angeles"
---

# Markdown body — what this body does, when it meets, why it matters.
# Used in the picker UI as the "what is this?" copy.
```

Folder name = id = URL slug, kebab-case, per `docs/http.md`. Adding
a new source is one PR with one folder.

`GBrain.Sources` context loads the catalog at compile time via
`@external_resource`, same mechanism as `Plans` and `Abilities`.

### Adapter behaviour

```elixir
defmodule GBrain.Sources.Adapter do
  @callback list_meetings(config :: map, opts :: keyword) ::
    {:ok, [meeting_meta]} | {:error, term}

  @callback fetch_agenda(config :: map, meeting_id :: String.t()) ::
    {:ok, %{text: String.t(), attachments: [attachment]}} | {:error, term}

  @callback fetch_minutes(config :: map, meeting_id :: String.t()) ::
    {:ok, %{text: String.t()}} | {:error, term}
end
```

`meeting_meta` shape:

```elixir
%{
  id: String.t(),         # adapter-stable, used as natural key with source_id
  date: DateTime.t(),
  body: String.t(),       # e.g. "Board of Supervisors" — the source body
  title: String.t(),      # adapter-derived, e.g. "Regular Meeting"
  agenda_url: String.t() | nil,
  minutes_url: String.t() | nil,
  status: :scheduled | :in_progress | :concluded | :cancelled
}
```

Adapters are pure fetch + parse. **No LLM, no summarization in the
adapter layer.** They return structured documents; the brain skill
takes that + the user's topics and writes the brief.

Two implementations in v1:

- `GBrain.Sources.Adapters.Legistar` — uses Legistar's documented
  Web API. Covers SF (sfgov.legistar.com), San Jose, Alameda County,
  many CA cities/counties.
- `GBrain.Sources.Adapters.Granicus` — Granicus is less API-friendly;
  expect HTML parsing against predictable URL structures. Covers
  Oakland, Berkeley, Santa Clara County, Contra Costa, Marin.

We'll spike on the SF Legistar API before locking the behaviour to
make sure the contract holds up — fetching one real meeting end-to-end
informs whether `meeting_meta` needs more fields.

Boundary: `GBrain.Sources` exports the public API; adapters are
internal. Web layer never reaches into adapters directly — same
rule as `MachineAdapter`.

### Persisted meeting cache

Three tables. JSONB where the shape is adapter-specific or likely
to evolve.

```elixir
# source_meetings — one row per meeting we've ever seen
%{
  id: bigint,
  source_id: String.t(),         # FK to the catalog folder name
  external_id: String.t(),       # adapter-stable id
  date: DateTime.t(),
  body: String.t(),
  title: String.t(),
  agenda_url: String.t() | nil,
  minutes_url: String.t() | nil,
  status: status_atom,
  agenda_text: String.t() | nil, # populated lazily on first fetch
  minutes_text: String.t() | nil,
  raw: jsonb,                    # full adapter response for debug
  inserted_at, updated_at
}
# unique index on (source_id, external_id)
```

```elixir
# ability_instances — one per org per ability
%{
  id: bigint,
  org_id: bigint,
  brain_id: bigint,
  ability_id: String.t(),        # "government-meeting-watch" — folder name
  params: jsonb,                 # ability-specific blob — see below
  status: :active | :paused | :degraded,
  last_run_at: DateTime.t() | nil,
  next_run_at: DateTime.t() | nil,
  created_by: bigint,            # FK users
  inserted_at, updated_at
}
```

For `government-meeting-watch`, `params` is:

```json
{
  "source_ids": ["sf-board-of-supervisors", "sf-planning-commission"],
  "topics": ["zoning", "encampments", "large contracts"],
  "recipients": ["alice@watchdog.org", "bob@news.com"],
  "cadence": "daily_morning"
}
```

JSONB, not a typed schema. If we ship a second ability in 6 months
and find we're duplicating fields across params blobs, lift to a
typed schema then. Until then, the validation lives in the bespoke
form's changeset.

```elixir
# ability_briefs — one row per brief sent
%{
  id: bigint,
  ability_instance_id: bigint,
  sent_at: DateTime.t(),
  recipients: jsonb,             # snapshot — recipient list can change
  meeting_ids: [bigint],         # which source_meetings this brief covered
  body: String.t(),              # the rendered email body
  status: :sent | :failed | :bounced,
  inserted_at
}
```

This last table is what powers the work log: "you sent 3 briefs
this week" + "view the briefs."

### Worker + scheduler

Pattern mirrors `Workers.ProvisionHarness`:

```
GBrain.Workers.RunAbility (Oban)
  ├── per AbilityInstance, on its cadence
  └── delegates to ability-specific module

GBrain.Abilities.GovernmentMeetingWatch (the bespoke logic for ability v1)
  ├── for each source_id in instance.params.source_ids
  │     ├── ask Sources.list_new_meetings(source_id, since: instance.last_run_at)
  │     └── fetch + persist any new meeting agendas/minutes
  ├── ask the brain to summarize new meetings against instance.params.topics
  ├── if any matched: render the brief, insert ability_briefs row
  └── deliver via the email pipeline
```

Each step is its own Oban job so retries are surgical (a flaky
adapter doesn't replay the LLM call). Adapter errors mark the
instance `:degraded`; the brain still tries the next source.

### Delivery pipeline

Email-only in v1, but the seam is "deliver this rendered brief to
this list of channels." A `GBrain.Delivery.Email` module today;
`GBrain.Delivery.Slack` / `Webhook` slot in the same way later.

Templates live in `priv/email_templates/` as `.eex` so non-engineers
can iterate copy without a deploy. (A small thing, but the brief is
the product — make iterating it cheap.)

## What we write concretely first, lift later

These are the parts where the right shape isn't obvious yet.
**Resist abstraction until two real cases inform it.**

- **Bespoke Phoenix form for `government-meeting-watch`** — four
  fields (sources, topics, recipients, cadence). Lives at
  `/ministry/orgs/<id>/abilities/government-meeting-watch`. When ability
  #2 lands and 80% of its form duplicates this one, lift the
  abstraction informed by reality.
- **Summarization prompt + brief format** — iterate hard against
  Jamie's customers. The brief is the product; this is where we
  spend AI dollars and where the moat lives, not in form-rendering
  abstractions.
- **Topic input UX** — start as a free-text tag list. If the first
  cohort can't articulate topics in their own words, switch to a
  curated taxonomy. We don't know yet.
- **Chat-based ability config** — deferred to v2. Two reasons:
  (a) we don't yet know the right questions to ask, and the manual
  cohort tells us; (b) it's a meaningful design unknown that would
  compound with everything else we're building.
- **Multi-surface filling** (form + chat + ministry all sharing a spec) —
  deferred. Just `/ministry` form for now. The user-facing form comes
  when self-serve makes sense.
- **Parameter spec + type registry on ability frontmatter** —
  deferred. JSONB params per ability is the right MVP cost.
- **Self-serve "submit your city" flow** — deferred. New sources are
  PRs by the team for v1. If a customer asks for Sacramento, we add
  Sacramento as a folder.

## Bay Area starter set

Twelve sources get committed as folders alongside the M1+M2 adapters.
Concrete enough to demo end-to-end:

```
sf-board-of-supervisors             → Legistar
sf-planning-commission              → Legistar
sf-mta-board                        → Legistar
oakland-city-council                → Granicus
oakland-planning-commission         → Granicus
berkeley-city-council               → Granicus
san-jose-city-council               → Legistar
san-jose-planning-commission        → Legistar
alameda-county-supervisors          → Legistar
santa-clara-county-supervisors      → Granicus
contra-costa-county-supervisors     → Granicus
marin-county-supervisors            → Granicus
```

The `region: bay-area` tag lets the picker offer "Add all Bay Area"
as one click — matches the demo motion of "click click click, you've
got the whole region."

Smaller Bay Area cities — Orinda, Lafayette's neighbors, etc. — land
in M2.5 once the third adapter (CivicClerk) is in. Verified portals
so far:

```
orinda                              → CivicClerk  (orindaca.portal.civicclerk.com)
lafayette                           → Granicus    (lafayette.granicus.com — picked up in M2)
moraga                              → TBD
```

## Open questions

The few things still genuinely unknown that we'll resolve as we go,
not before writing code:

- **Review-before-send vs send-and-trust.** v1 default: send-and-trust
  to the recipients on the instance. Cohort feedback may force a
  draft-inbox step. Schema accommodates either: a brief with
  `status: :draft` doesn't get delivered until promoted.
- **Instance ownership (admin-only vs any member).** v1: admin-only
  to match today's free-for-all-brain-access rule. Lift if a customer
  asks.
- **Pricing.** v1: bundled with the brain plan, no metering. If usage
  blows up storage or LLM costs, revisit by adding a `metered: true`
  flag to the ability frontmatter and plumbing.
- **Adapter politeness.** Granicus and Legistar are public, but
  hammering them on cron is rude and risky. v1 uses single-shot
  daily fetches with respectful delays; tune as we observe.

## Milestones

Each milestone is independently shippable and ends at a state
someone (Brad / Jamie) can poke at.

### M1 — adapter spike

End state: `mix gbrain.sources.fetch sf-board-of-supervisors` prints
the next 5 scheduled meetings + agenda text for the next one.

- `GBrain.Sources.Adapter` behaviour with the three callbacks above.
- `GBrain.Sources.Adapters.Legistar` minimum implementation.
- One source folder: `priv/sources/sf-board-of-supervisors/`.
- A `mix gbrain.sources.fetch` task for manual verification.
- Fixture-based unit tests for the adapter (capture a real Legistar
  response, parse it, assert structure).

This validates the adapter contract before we build the rest. If
`meeting_meta` is missing fields, this is where we find out.

### M2 — Granicus + the rest of the Bay Area catalog

End state: all 12 sources fetch successfully via their respective
adapters.

- `GBrain.Sources.Adapters.Granicus`.
- The remaining 11 source folders.
- Fixture tests for Granicus.

### M2.5 — CivicClerk adapter + Lamorinda

End state: Orinda + any other small Bay Area cities on CivicClerk
fetch successfully. Lamorinda (Lafayette/Moraga/Orinda) is a clean
demo unit since they meet jointly sometimes.

- `GBrain.Sources.Adapters.CivicClerk`.
- Source folders for Orinda + (TBD list once we audit the rest).
- Fixture tests for CivicClerk.

This milestone is small because the adapter behaviour, catalog
shape, and tests are settled by M1+M2 — only the per-portal HTTP
work is new. Folded ahead of M3 because shipping Orinda as a "your
own city is in there" early demo carries weight.

### M3 — persistence + scheduler

End state: an Oban job runs nightly, pulls new meetings into
`source_meetings`, idempotent on rerun.

- `source_meetings` table + migration.
- `GBrain.Sources.Sync` worker — given a source, fetches new
  meetings since last sync, upserts.
- Oban scheduler entry that fans out one sync job per active source
  used by any AbilityInstance.

### M4 — ability instance + admin form

End state: Brad opens `/ministry/orgs/1/abilities/government-meeting-watch`,
fills the form, hits save, an `ability_instances` row exists with
the right params and a scheduled next-run.

- `ability_instances` table + migration.
- Bespoke form LiveView at the admin route above.
- Source picker, topic tag-list, email tag-list, cadence radio.
- `GBrain.Abilities.create_instance/2` context function.

### M5 — summarization + brief delivery

End state: a brief lands in Brad's inbox the morning after he
configures an instance for SF Board of Supervisors, with the
relevant items called out.

- `GBrain.Abilities.GovernmentMeetingWatch.run/1` — the bespoke
  per-ability logic.
- Brain skill / OpenClaw call for summarization.
- Email template + delivery.
- `ability_briefs` table + migration.

### M6 — work log surface

End state: the harness's home page shows "this week: 14 meetings
pulled, 4 matched topics, 3 briefs sent — view briefs."

- Read `ability_briefs` for the org's brain.
- Render in the existing brain home / work-log surface.
- Per-instance "last run", "next run", recent briefs.

After M6 the ability is real and Jamie can onboard customer #1.
Every milestone after that is informed by what their customers
actually do, not by anything in this doc.
