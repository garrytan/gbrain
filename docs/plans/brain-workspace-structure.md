# Brain workspace — structural UI proposal

> Working sketch for talking through. Not production code yet. HEEx-ish
> markup throughout, real brain-2 data in every example. The goal is to
> agree on *information architecture and the editorial rhythm of each
> screen* before we touch any LiveView.

## The problem in one sentence

A brain looks like a folder because the only thing we render from it is
its filesystem (slug directories). gbrain also gives us a typology, an
entity graph, a fact ledger, and a timeline. Currently invisible.

## The point of view

A brain isn't a wiki. It's a **research desk**.

The page is a document on the desk. The fact is a marginal note someone
wrote in the margin. The entity is the manila folder the document gets
filed in (and several folders can hold the same document). The timeline
is the legal pad on the side of the desk where the date of every
development gets jotted down.

The UI should make the desk visible. That means:

- The serif headline ("Matt Mahan") leads, like a New Yorker contributor
  page. Body in Instrument Sans, generous leading.
- Facts read like pull-quotes. Not data rows.
- Nothing in a table unless it's literally tabular (a roll-call vote).
- Negative space carries the structure. We are not building airtable.

We are designing for one person reading carefully, not ten people
skimming a dashboard.

## Left rail — promote the structural cuts to siblings of Pages

Today the rail has two items under a brain: **Pages** and **Access**
(plus Settings for admins). The proposal promotes the three structural
axes to sibling sections, and renames Pages to something the editorial
voice can live with.

```
Brain name
● Running
─────────
Recent          ← landing — "what's new in this brain"
Pages
People
Entities         ← orgs, places, concepts other than people
Timeline
Facts
─────────
Access
Settings (admin)
```

A few choices worth talking through:

- **Recent** at the top is the landing. Not "Dashboard." Not "Home."
  Recent reads like the recent-changes column of a wiki, which is the
  closest editorial precedent and what Jamison wants on landing.
- **People** is split out from **Entities** because in our use case
  (civic research) people are 80% of what the user clicks. Calling them
  out is the editorial decision; lumping every entity together is the
  database-modeling decision.
- **Facts** is its own section, not just a column inside a page. They're
  the highest-value LLM output and they deserve a venue.
- **Pages** keeps its name. "Notes" felt borrowed-from-Apple. Pages is
  what gbrain calls them. The label lines up with the truth.

The current label "Notes" maps to `:notes` in the live_session atoms.
Keep the atom, change the label — same as the comment in
`memory_sidebar.ex:20` already does for the legacy atoms.

## URL shape

```
/workspace/brains/:id                                  → Recent
/workspace/brains/:id/pages                            → page index (typed)
/workspace/brains/:id/pages?type=meeting               → filtered
/workspace/brains/:id/pages/sjc/2025-05-14-7102        → page detail

/workspace/brains/:id/people                           → person index
/workspace/brains/:id/people/matt-mahan                → person detail

/workspace/brains/:id/entities                         → other entity types
/workspace/brains/:id/entities/city-of-san-jose        → entity detail

/workspace/brains/:id/timeline                         → timeline feed
/workspace/brains/:id/timeline?since=2025-05           → scoped

/workspace/brains/:id/facts                            → fact ledger
/workspace/brains/:id/facts?notability=high            → filtered

/workspace/brains/:id/search?q=…                       → unchanged
/workspace/brains/:id/access                           → unchanged
/workspace/brains/:id/settings                         → unchanged
```

`entity_slug`s come in as `people-matt-mahan`, `city-of-san-jose`,
`organizations-san-jose-city-council`. The URL strips the type prefix
because the path segment already carries the type (`/people/matt-mahan`).
The slug-to-URL transform lives in one helper.

## Screen 1 — Recent (the landing)

The default landing replaces today's directory-grouped page list with a
*chronological feed of recent activity*. This is what Jamison reaches
for first: "what's happened in this brain."

The feed is mixed: page additions, fact extractions, timeline entries.
Each item is a one-line headline with a small attribution under it. No
dense table.

```heex
<.page_header
  eyebrow="San Francisco · Civic Research"
  title="Lately"
>
  <:subtitle>
    The last week of what your brain learned. Click anything to follow it.
  </:subtitle>
</.page_header>

<section class="mt-10 space-y-12">
  <%!-- Each day is its own block. Date as eyebrow, not table column. --%>
  <div :for={day <- @days_grouped} class="space-y-5">
    <p class="text-xs tracking-[0.2em] uppercase opacity-60">
      {fmt_day(day.date)}
    </p>

    <ul class="space-y-5">
      <li :for={event <- day.events} class="flex gap-5">
        <%!-- Kind glyph: word, not icon. Width-stable column on left. --%>
        <span class="w-20 shrink-0 pt-1 text-xs uppercase tracking-wider opacity-50">
          {event.kind_label}   <%!-- "fact" · "page" · "edit" · "linked" --%>
        </span>

        <div class="min-w-0 flex-1">
          <%!-- Headline reads like prose, not a row of fields. --%>
          <p class="text-base leading-snug">
            <.link navigate={event.target_path} class="hover:underline underline-offset-4 decoration-base-content/30">
              {event.headline}
            </.link>
          </p>
          <p :if={event.attribution} class="mt-1 text-xs text-base-content/55">
            {event.attribution}
          </p>
        </div>
      </li>
    </ul>
  </div>
</section>
```

What this looks like rendered with brain 2's actual data:

```
─────────────  SAN FRANCISCO · CIVIC RESEARCH  ─────────────

  Lately
  The last week of what your brain learned. Click anything
  to follow it.


  THIS MORNING

  fact      Mayor Matt Mahan asked Police Chief Anthony Mata
            to model a hybrid patrol schedule.
            from SJC Jun 10 2025 · Public Safety Hearing

  fact      City of San Jose faces a structural deficit of
            $35.6 million going into FY26.
            high notability · from SJC May 14 2025

  page      SJC May 20 2025 · City Council
            8 facts extracted, 4 new entities


  YESTERDAY

  fact      Maria Hernandez of the Tenants Union reported
            evictions in District 5 are up 27 percent
            year over year.
            high notability · from SJC Jun 03 2025

  edit      sjc/2025-05-14-7102 rewritten
            12 new facts replaced 6 superseded
```

**Editorial decisions worth flagging:**

- The kind label (fact / page / edit) is text in a fixed-width column.
  Not a colored chip. This is the New Yorker department mast move — it
  reads as typography, not as UI.
- Day grouping uses a small-caps eyebrow ("THIS MORNING", "YESTERDAY",
  "MAY 12 2026") so the rhythm matches `<.page_header>`'s eyebrow.
- "high notability" goes inline as a phrase, lowercase, italics-eligible.
  No badge.
- The fact text **is** the headline. The page it came from is the
  attribution beneath. Inverts the usual "page card with facts inside"
  layout, which forces the user to drill in to find what's interesting.

## Screen 2 — Pages (the typed substrate)

The page list keeps existing behavior but adds a horizontal **type
strip** above. The strip is filter-as-navigation, not as fly-out form.

```heex
<.page_header
  eyebrow="Brain · Pages"
  title={"#{@total} pages"}
>
  <:subtitle>
    Every document we have on file. Click a type to narrow.
  </:subtitle>
</.page_header>

<%!-- Type strip. Each type is a link, the active one underlined. --%>
<nav class="mt-8 flex flex-wrap gap-x-6 gap-y-2 text-sm border-b border-base-content/10 pb-3">
  <.link
    :for={type <- @type_facets}
    patch={~p"/workspace/brains/#{@memory.id}/pages?type=#{type.key}"}
    class={[
      "pb-1 -mb-px border-b transition-colors",
      if(type.key == @active_type,
        do: "border-base-content text-base-content",
        else: "border-transparent text-base-content/55 hover:text-base-content"
      )
    ]}
  >
    {type.label}
    <span class="opacity-50 ml-1">{type.count}</span>
  </.link>
</nav>

<%!-- The list. Two-column when there's a selected page, one-column
     when there isn't. Same shape memory_notes_live has today, just
     not bound to slug directories. --%>
<div class="mt-6 grid grid-cols-1 md:grid-cols-[24rem_minmax(0,1fr)] gap-x-10">
  <aside class="space-y-1">
    <%!-- Grouped by month, not slug directory. Slugs are paths, not
         a UX. --%>
    <section :for={group <- @month_groups} class="pt-6">
      <h3 class="text-xs tracking-[0.2em] uppercase text-base-content/60 mb-2">
        {group.label}
      </h3>
      <ul class="space-y-0.5">
        <li :for={page <- group.pages}>
          <.link
            patch={~p"/workspace/brains/#{@memory.id}/pages/#{Path.split(page.slug)}"}
            class={[
              "block py-1.5 px-2 -mx-2 rounded transition-colors hover:bg-base-content/5",
              @selected && @selected.slug == page.slug && "bg-base-content/10"
            ]}
          >
            <div class="text-sm leading-snug">{page.title}</div>
            <div class="text-xs text-base-content/50 mt-0.5">
              {page.type} · {page.fact_count} facts
            </div>
          </.link>
        </li>
      </ul>
    </section>
  </aside>

  <article class="min-w-0">
    <%!-- Existing page detail, with one addition: facts extracted
         FROM this page render as a side rail below the body, not
         inline mid-prose. --%>
    <.page_detail :if={@selected} ... />
  </article>
</div>
```

**Type strip render:**

```
─────────  BRAIN · PAGES  ─────────

  60 pages
  Every document we have on file. Click a type to narrow.


  All 60   Meetings 47   People 8   Concepts 5
  ─────                                            ← active underline on All


   MAY 2025                              [body of selected page renders
   SJC May 14 2025 Budget Study Session   on the right, unchanged from
   meeting · 12 facts                     today's memory_notes_live]
   ▸ SJC May 20 2025 City Council
   meeting · 8 facts

   APRIL 2025
   SJC Apr 15 2025 Public Safety
   meeting · 6 facts
```

**Editorial decisions:**

- Group by month, not by slug directory. Slug directories are how the
  data is stored; they're not how anyone thinks about it. (Today's code
  groups by slug directory because that's what `group_by_directory/1`
  does. Keep the helper for diagnostic views, replace the default.)
- Subtitle under each page is `type · N facts`. The fact count is the
  signal — a page with 0 facts is one we haven't enriched yet (or one
  too thin to extract from). Calling that out in the list is editorial.
- The type strip is a `<nav>` with underline-on-active. Not chips. Not
  a `<select>`. The whole strip is keyboard-tabbable.

## Screen 3 — Pages with type filter ("Meetings")

Same screen, narrowed. Worth showing because **the headline copy
changes** — "47 meetings" reads like a magazine cover and is the kind
of editorial touch that matters here.

```
─────────  BRAIN · PAGES  ─────────

  47 meetings
  Every council session, hearing, and committee meeting
  we have transcribed.


  All 60   Meetings 47   People 8   Concepts 5
           ─────────                            ← active underline


   MAY 2025
   ▸ SJC May 14 2025 Budget Study Session
   12 facts · Matt Mahan, Bien Doan, Pam Foley
   SJC May 20 2025 City Council
   8 facts · Carl Salas, Sergio Jimenez

   APRIL 2025
   …
```

**The new editorial bit:** when narrowed to meetings, each row gets a
*third* line listing the top entities mentioned. That's a query that
joins facts to entity_slug, takes the top 3 by mention count. It's the
move that makes the list feel like it knows what's in the documents,
not just that the documents exist.

## Screen 4 — People (the entity index)

A list of every `type: person` page **plus** every `entity_slug
"people-*"` referenced by facts, deduped on slug. The dedup matters
because some people in the brain don't have a page yet — they only
exist as fact subjects. We still surface them so Jamison can search
"every mention of Sarah Chen" before deciding whether to write a
person page for her.

```heex
<.page_header
  eyebrow="Brain · People"
  title="The cast of characters"
>
  <:subtitle>
    Every person mentioned across this brain, with what we know about
    them.
  </:subtitle>
</.page_header>

<%!-- A-Z index strip. Skips letters with no entries. Eyebrow rhythm. --%>
<nav class="mt-8 flex flex-wrap gap-x-3 gap-y-1 text-xs tracking-widest">
  <.link
    :for={letter <- @az_letters}
    patch={"##{letter}"}
    class={[
      "uppercase",
      if(letter in @populated_letters,
        do: "text-base-content/85 hover:text-base-content",
        else: "text-base-content/25 cursor-default pointer-events-none"
      )
    ]}
  >
    {letter}
  </.link>
</nav>

<%!-- Each person is a card-sized block, not a row. Reads like an
     editorial directory — name + role + sample fact. --%>
<section class="mt-12 grid grid-cols-1 md:grid-cols-2 gap-x-12 gap-y-10">
  <article :for={person <- @people} id={person.first_letter} class="break-inside-avoid">
    <h2 class="display text-2xl tracking-tight leading-tight">
      <.link
        navigate={~p"/workspace/brains/#{@memory.id}/people/#{person.slug}"}
        class="hover:underline underline-offset-4 decoration-base-content/40"
      >
        {person.name}
      </.link>
    </h2>

    <p :if={person.role} class="mt-1 text-sm text-base-content/65">
      {person.role}
    </p>

    <%!-- The MOST notable fact about them, full sentence. Pulled
         from facts where notability='high' order by valid_from desc.
         Falls back to medium if no high facts; omits the line
         entirely if nothing. --%>
    <blockquote
      :if={person.lead_fact}
      class="mt-3 text-sm leading-relaxed text-base-content/85 border-l-2 border-base-content/15 pl-3"
    >
      {person.lead_fact.text}
      <cite class="block mt-1 text-xs text-base-content/50 not-italic">
        {fmt_date(person.lead_fact.date)} · {person.lead_fact.source}
      </cite>
    </blockquote>

    <p class="mt-3 text-xs text-base-content/55 tracking-tight">
      {person.fact_count} facts · {person.page_count} pages
    </p>
  </article>
</section>
```

**Rendered with brain 2's actual people:**

```
─────────  BRAIN · PEOPLE  ─────────

  The cast of characters
  Every person mentioned across this brain, with what we
  know about them.

  A   B   C   D   F   J   K   L   M   …
                              ─

  ──────────────  M  ──────────────

  Matt Mahan                              Sergio Jimenez
  Mayor, San Jose                         Council Member,
                                          District 5
  ▎ Mayor Matt Mahan
  ▎ asked Police Chief                    ▎ Council Member
  ▎ Anthony Mata to                       ▎ Sergio Jimenez
  ▎ model a hybrid                        ▎ raised concerns
  ▎ patrol schedule.                      ▎ that redeployment
  ▎ Jun 10 2025                           ▎ left downtown
  ▎ Public Safety Hearing                 ▎ under-resourced
                                          ▎ during late hours.
  6 facts · 4 pages                       2 facts · 1 page


  ──────────────  P  ──────────────

  Pam Foley
  Vice Mayor
  …
```

**Editorial decisions:**

- Two-column directory layout that reads like a book index, not a CRM
  contact list. `display text-2xl` for names. The serif heading on each
  person is what makes the page feel like a *publication*.
- The lead fact is rendered as a `<blockquote>`. Indented rule on the
  left, like a magazine sidebar. The `cite` is the page it came from.
- "6 facts · 4 pages" replaces the count badge convention. Plain text
  in muted weight. A grep for `class="badge"` on this page returns zero.
- The A-Z strip is a real anchor strip. Letters with no entries are
  rendered but dimmed. They still get a name (`<.link patch="#A">`)
  even though they go nowhere, so the strip is visually stable across
  brains.

## Screen 5 — Person detail (the deepest single screen)

This is the one Jamison will live on. It's a profile page for Matt
Mahan that aggregates everything the brain knows about him.

The mental model is a New Yorker contributor page: a serif name, a
one-line bio, then a vertical timeline of activity (statements,
appearances, decisions) with full citations.

```heex
<%!-- Eyebrow doubles as breadcrumb. --%>
<.page_header
  eyebrow={"#{@memory.name} · People"}
  eyebrow_navigate={~p"/workspace/brains/#{@memory.id}/people"}
  title={@person.name}
>
  <:subtitle :if={@person.bio}>{@person.bio}</:subtitle>
</.page_header>

<%!-- A summary row, very quiet. --%>
<dl class="mt-6 flex flex-wrap gap-x-8 gap-y-2 text-sm">
  <div :if={@person.role} class="flex items-baseline gap-2">
    <dt class="text-base-content/55 tracking-tight">Role</dt>
    <dd>{@person.role}</dd>
  </div>
  <div class="flex items-baseline gap-2">
    <dt class="text-base-content/55 tracking-tight">Mentions</dt>
    <dd>{@person.fact_count} facts in {@person.page_count} pages</dd>
  </div>
  <div :if={@person.first_seen} class="flex items-baseline gap-2">
    <dt class="text-base-content/55 tracking-tight">First seen</dt>
    <dd>{fmt_date(@person.first_seen)}</dd>
  </div>
</dl>

<%!-- ASIDE — pages this person appears in. Two-column on desktop;
     real prose layout, not a sidebar widget. --%>
<section class="mt-12">
  <h2 class="display text-2xl tracking-tight">Pages they appear in</h2>
  <ul class="mt-4 grid grid-cols-1 md:grid-cols-2 gap-x-10 gap-y-3">
    <li :for={page <- @person.pages}>
      <.link
        navigate={~p"/workspace/brains/#{@memory.id}/pages/#{Path.split(page.slug)}"}
        class="block hover:underline underline-offset-4 decoration-base-content/30"
      >
        <span class="text-sm">{page.title}</span>
        <span class="block text-xs text-base-content/55 mt-0.5">
          {fmt_date(page.date)} · {page.fact_count_for_person} facts about them
        </span>
      </.link>
    </li>
  </ul>
</section>

<%!-- MAIN — the chronological fact stream. The hero of the page. --%>
<section class="mt-16">
  <h2 class="display text-2xl tracking-tight">Everything they said and did</h2>
  <p class="mt-1 text-sm text-base-content/55">
    Newest first. Click any source to read the original page.
  </p>

  <ol class="mt-8 space-y-10">
    <li :for={fact <- @person.facts} class="grid grid-cols-[6rem_minmax(0,1fr)] gap-6">
      <%!-- Date column. Vertically aligned with the fact text below
           via a baseline grid. --%>
      <time
        datetime={fact.valid_from}
        class="text-xs tracking-[0.2em] uppercase pt-1 text-base-content/60"
      >
        {fmt_date_compact(fact.valid_from)}
      </time>

      <div class="min-w-0">
        <%!-- Notability is a kind word, not a chip. "noted" /
             "central" / "passing". --%>
        <p :if={fact.notability != :medium} class="text-[11px] uppercase tracking-wider text-base-content/55 mb-1">
          {notability_word(fact.notability)}
        </p>

        <%!-- Fact body. Real prose typography. --%>
        <p class="text-base leading-relaxed">
          {fact.text}
        </p>

        <%!-- Provenance line. Page link + kind. Plain text. --%>
        <p class="mt-2 text-xs text-base-content/55">
          <span class="mr-2">{kind_word(fact.kind)}</span>
          <.link
            :if={fact.source_slug}
            navigate={~p"/workspace/brains/#{@memory.id}/pages/#{Path.split(fact.source_slug)}"}
            class="underline underline-offset-4 decoration-base-content/30 hover:decoration-base-content/70"
          >
            from {fact.source_title}
          </.link>
        </p>
      </div>
    </li>
  </ol>
</section>
```

**Rendered with Matt Mahan's actual facts:**

```
─────────────  BRAIN 2 · PEOPLE  ─────────────

  Matt Mahan

  Role        Mayor, San Jose
  Mentions    6 facts in 4 pages
  First seen  May 14 2025


  Pages they appear in

  SJC May 14 2025 Budget Study Session         SJC Jun 10 2025 Public Safety Hearing
  May 14 2025 · 3 facts about them             Jun 10 2025 · 2 facts about them

  SJC May 20 2025 City Council                 SJC Jul 15 2025 Affordable Housing
  May 20 2025 · 1 fact about them              Jul 15 2025 · 0 facts about them


  Everything they said and did
  Newest first. Click any source to read the original page.


  JUN 10 2025      event

                   Mayor Matt Mahan asked Police Chief Anthony
                   Mata to model a hybrid patrol schedule.

                   from SJC Jun 10 2025 Public Safety Hearing


  MAY 14 2025      central
                   event

                   Mayor Matt Mahan opened the session and
                   noted a structural deficit of $35.6 million
                   going into FY26.

                   from SJC May 14 2025 Budget Study Session
```

**Editorial decisions on this page (it's the one we'll spend the most
time getting right):**

- **Two-column grid for fact stream.** Date in a fixed left column,
  fact body to the right. Like a newspaper's date-line. The 6rem
  fixed-width on the date column keeps the body column aligned even
  with mixed date lengths.
- **Notability becomes a word.** `notability_word/1` maps `:high →
  "central"`, `:medium → ""` (omitted), `:low → "passing"`. Reading
  "central event" as the eyebrow on a fact is dramatically better
  than reading `[HIGH]` as a colored chip.
- **No infinite scroll.** Pagination is "Older →" at the bottom, not
  observed scroll. Editorial pace beats SaaS speed.
- **Pages section sits between the summary and the fact stream**, so
  you get the orientation before you commit to reading the timeline.

## Screen 6 — Entity detail (organizations, places)

Same template as Person detail, with the headline copy adjusted:
"Mentioned 14 times" instead of "6 facts in 4 pages", "What this
organization is doing in our records" instead of "Everything they
said and did". One template, two voices — driven by the entity-slug
prefix (`people-*` vs `organizations-*` vs `city-*`).

```
─────────────  BRAIN 2 · ENTITIES  ─────────────

  City of San Jose

  Type        Government, municipal
  Mentions    14 facts across 11 pages
  First seen  May 14 2025


  What this entity is doing in our records


  MAY 14 2025      central

                   City of San Jose faces a structural
                   deficit of $35.6 million going into
                   FY26.

                   from SJC May 14 2025 Budget Study Session


  MAY 14 2025      central event

                   Amendment setting $42 million floor
                   for street outreach contracts passed
                   9 to 2.

                   from SJC May 14 2025 Budget Study Session
```

Plus a small twist: when the entity has *related people* (every
`people-*` slug that co-appears in facts mentioning this entity), we
render a "People connected to this" block. That's the graph showing
itself in editorial form.

## Screen 7 — Timeline

A pure chronological feed. Same kind-glyph-as-text rhythm as Recent,
but **unbounded by recency** — this is "the entire brain on one axis."
A year-jumper sidebar on the right for navigation.

```heex
<.page_header
  eyebrow="Brain · Timeline"
  title="On record"
>
  <:subtitle>
    Everything this brain knows, sorted by when it happened
    (not when we wrote it down).
  </:subtitle>
</.page_header>

<div class="mt-10 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_8rem] gap-x-10">
  <ol class="space-y-12">
    <li :for={year_block <- @year_blocks}>
      <h2 class="display text-3xl tracking-tight">{year_block.year}</h2>
      <ol class="mt-6 space-y-8 border-l border-base-content/15 pl-6">
        <li :for={entry <- year_block.entries} class="relative">
          <%!-- Marker on the rule. --%>
          <span class="absolute -left-[1.625rem] top-2 w-2 h-2 rounded-full bg-base-content/40"></span>
          <p class="text-xs uppercase tracking-wider text-base-content/55">
            {fmt_date_compact(entry.date)}
          </p>
          <p class="mt-1 text-base leading-relaxed">{entry.text}</p>
          <p :if={entry.source_slug} class="mt-1 text-xs text-base-content/55">
            <.link navigate={~p"/workspace/brains/#{@memory.id}/pages/#{Path.split(entry.source_slug)}"}>
              {entry.source_title}
            </.link>
          </p>
        </li>
      </ol>
    </li>
  </ol>

  <%!-- Year-jumper. Sticky aside, dimmed letters for empty years. --%>
  <nav class="hidden lg:block sticky top-10 self-start">
    <ul class="space-y-2 text-xs tracking-widest">
      <li :for={year <- @all_years}>
        <.link patch={"##{year}"} class="text-base-content/55 hover:text-base-content">
          {year}
        </.link>
      </li>
    </ul>
  </nav>
</div>
```

The visual trick that sells this page is the **single vertical rule
running through the year**. Each entry hangs a dot off the rule. It
reads as a literal timeline — not as a list of items.

## Screen 8 — Facts (the ledger)

Most utilitarian of the screens, but still designed. Reads like the
back-of-book reference index — sparse, navigable, with the strongest
signal up top.

```heex
<.page_header
  eyebrow="Brain · Facts"
  title={"#{@total} facts"}
>
  <:subtitle>
    Statements the brain extracted from these pages. Sort by what
    matters.
  </:subtitle>
</.page_header>

<%!-- Filter row. Tabs for notability. Inline form for kind. --%>
<div class="mt-8 flex flex-wrap gap-x-8 gap-y-3 items-baseline border-b border-base-content/10 pb-3">
  <nav class="flex flex-wrap gap-x-6">
    <.link
      :for={facet <- @notability_facets}
      patch={~p"/workspace/brains/#{@memory.id}/facts?notability=#{facet.key}"}
      class={[
        "pb-1 -mb-px border-b transition-colors text-sm",
        if(facet.key == @active_notability,
          do: "border-base-content text-base-content",
          else: "border-transparent text-base-content/55 hover:text-base-content"
        )
      ]}
    >
      {facet.label}<span class="opacity-50 ml-1">{facet.count}</span>
    </.link>
  </nav>

  <span class="text-base-content/30">·</span>

  <%!-- Kind filter as a real <select> with a label. --%>
  <form method="get" action={~p"/workspace/brains/#{@memory.id}/facts"} class="flex items-baseline gap-2">
    <label for="kind-filter" class="text-sm text-base-content/55">Kind</label>
    <select
      id="kind-filter"
      name="kind"
      onchange="this.form.submit()"
      class="text-sm bg-transparent border-b border-base-content/15 focus:border-base-content/55 focus:outline-none py-1 pr-6"
    >
      <option value="">all</option>
      <option :for={k <- ~w(fact event commitment belief preference)} value={k} selected={@active_kind == k}>
        {k}
      </option>
    </select>
  </form>
</div>

<%!-- Fact list. Pull-quote rhythm, one per row. Subjects (entities)
     get linkified inline. --%>
<ol class="mt-8 divide-y divide-base-content/5 border-y border-base-content/5">
  <li :for={fact <- @facts} class="py-6 grid grid-cols-[6rem_minmax(0,1fr)] gap-6">
    <time class="text-xs tracking-[0.2em] uppercase pt-1 text-base-content/60">
      {fmt_date_compact(fact.valid_from)}
    </time>
    <div class="min-w-0">
      <p :if={fact.notability != :medium} class="text-[11px] uppercase tracking-wider text-base-content/55 mb-1">
        {notability_word(fact.notability)}
      </p>
      <p class="text-base leading-relaxed">{fact.text}</p>
      <p class="mt-2 text-xs text-base-content/55">
        <%!-- Entity link if known, then the source. --%>
        <.link :if={fact.entity_slug}
          navigate={entity_path(@memory, fact.entity_slug)}
          class="mr-3 underline underline-offset-4 decoration-base-content/30"
        >
          {entity_display_name(fact.entity_slug)}
        </.link>
        <span class="mr-2">{kind_word(fact.kind)}</span>
        <.link :if={fact.source_slug}
          navigate={~p"/workspace/brains/#{@memory.id}/pages/#{Path.split(fact.source_slug)}"}
          class="underline underline-offset-4 decoration-base-content/30"
        >
          from {fact.source_title}
        </.link>
      </p>
    </div>
  </li>
</ol>
```

This screen is the "data view" but **does not look like a data view.**
No table headers, no zebra stripes, no checkboxes. Each fact gets the
same prose treatment a person-detail fact got. The filter strip is a
real `<nav>` and a real `<select>`-with-`<label>`. Discoverable; not
"trendy SaaS."

## Screen 9 — Page detail (the existing screen, refined)

The existing page-detail in `memory_notes_live.ex` is already close.
Three small refinements bring it in line with the new aesthetic:

1. **Move the type chip and tag chips out of the header**, into a
   small-caps eyebrow line. `meeting · 2025 · agenda · council · sjc`
   reads as kicker copy under the title. The chip aesthetic is the
   one bit of generic-SaaS slop in the page that I'd like to lose.

2. **Add a facts side-rail.** When a page has facts attached
   (`source_markdown_slug = this.slug`), render them in a right-side
   column at desktop widths, vertically aligned with the body.
   Mobile: collapse to a "Facts extracted from this page" section
   beneath the body.

   ```heex
   <div class="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_18rem] gap-x-12">
     <article class="chat-prose prose max-w-none">{@rendered}</article>
     <aside :if={@page_facts != []} class="lg:border-l lg:border-base-content/10 lg:pl-8 mt-12 lg:mt-0">
       <h2 class="text-xs tracking-[0.2em] uppercase text-base-content/60">
         Extracted from this page
       </h2>
       <ol class="mt-4 space-y-6">
         <li :for={fact <- @page_facts}>
           <p class="text-sm leading-relaxed">{fact.text}</p>
           <p class="mt-1 text-xs text-base-content/55">
             <.link
               :if={fact.entity_slug}
               navigate={entity_path(@memory, fact.entity_slug)}
               class="underline underline-offset-4 decoration-base-content/30"
             >
               {entity_display_name(fact.entity_slug)}
             </.link>
           </p>
         </li>
       </ol>
     </aside>
   </div>
   ```

3. **Refine the eyebrow to use the same `<.page_header>` rhythm.**
   Today's header is bespoke. Bring it into the workspace primitive
   ramp.

## What this means for the component module

I'd extract a small number of new primitives into `workspace_ui.ex`
once the design lands. Provisional list, with the test from `docs/ui.md`
applied:

- **`<.facet_nav>`** — the underline-on-active horizontal strip used
  on Pages and Facts. **Used twice, visually meaningful, small surface
  (label, count, key, active key) — promote on first re-use.**
- **`<.entry_block>`** — the date-column + content-column grid used by
  person detail, entity detail, facts. **Used three times — promote on
  the third copy** (i.e., when we ship Facts).
- **`<.fact_quote>`** — the indented-rule blockquote used by people
  index + entity detail lead-fact. **Used twice — promote when both
  screens ship.**

The kind-word + notability-word translation helpers
(`kind_word/1`, `notability_word/1`) belong in
`GBrainWeb.HelpfulCopy` or similar, not in `workspace_ui`. They
encode a domain decision (which atom maps to which English word),
which `docs/ui.md` calls out as the right shape for a helper.

## What this proposal isn't doing

To stay honest about scope:

- No editing UI. Pages, facts, and entities are all read-only here.
  The mothership writes everything via MCP put_page already.
- No graph visualization. The entity graph is shown editorially, not
  as a node-link diagram.
- No chat surface. The brain doesn't have a Chat tab today and this
  proposal doesn't add one. (The harness does, and they'll diverge
  more.)
- No bulk operations. No "select 5 facts and mark them low notability."
  The fact ledger is a reading surface, not a moderation queue. If
  curation lands later, it gets its own screen.
- No mobile-first redesign. Each screen has mobile rules baked in
  (single-column collapse on the grids), but the proposal is anchored
  in the desktop reading experience. The brain is a desk; the desk is
  not a phone.

## Data we don't have yet (caveats)

Three caveats from the recent debugging:

1. **`source_markdown_slug` is null on every fact** in brain 2 today.
   The upstream gbrain facts pipeline warned on this:
   `[facts] sources.local_path unset for source_id=default — falling
   through to DB-only inserts`. Without that back-pointer, "facts
   extracted from this page" and "from SJC May 14 2025 Budget Study
   Session" can't be wired up cleanly. We can either configure
   `sources.local_path` to a synthetic dir, patch upstream to write the
   slug regardless of local_path, or join through `source_session` (one
   put_page = one session id) and reverse-look-up the page that
   submitted that session. The third option is what I'd reach for since
   it doesn't require an upstream change.

2. **Facts are `visibility = private`**; MCP `recall` for remote callers
   only returns `world`. The mothership UI has to go direct to the
   brain's Postgres for facts (not through MCP). That's a Memories
   context surface we'd add: `Memories.list_facts(memory, opts)`,
   `Memories.list_entity_facts(memory, entity_slug)`, `Memories.list_people(memory)`.
   These bypass MCP and connect via the existing `Machines.exec` /
   admin-token path. Worth scoping carefully so the boundary stays
   clean — facts are a brain *internal* surface and we should be
   honest about that.

3. **Auto-link / auto-timeline skipped for remote callers** by
   upstream's prompt-injection defense (`operations.ts: put_page`).
   So `outgoing_links` on remote-imported pages is sparse. The Entity
   detail page's "Related entities" block depends on this and will
   look thin until either we run a host-side extract cycle, configure
   a trust scope, or patch upstream.

None of these block the visual design above — they shape the data
surfaces we need to add to `Memories` before any of these LiveViews can
render real rows.

## What to talk about

Things I'm least sure about and want feedback on before iterating:

- **Promoting People to a top-level section while leaving Entities for
  everything else** is opinionated for the civic use case. If the next
  use case is the real estate developer one (planning/zoning), "People"
  might not earn top-billing. Alternative: a single "Entities" section
  with a People filter on top.
- **The kind word and notability word translations.** "central /
  passing" for notability is the move I'm most happy with, but
  "fact / event / commitment / belief / preference" → English is
  trickier. Some of those map well ("preference" → "prefers"),
  others don't ("commitment" → "committed to"). Worth a separate
  small pass once we agree on the editorial register.
- **Recent vs Lately vs Latest vs On record** as the landing title.
  "Lately" is what I drafted; you may want sharper.
- **A facets / filter strip vs a sidebar.** Today I pitched
  facets-along-the-top. Easier accessibility, easier mobile.
  Alternative: a left filter sidebar (Notion-style) on Pages and Facts.
  I think top is right; flagging because it's a 50/50 call.

## Where this lives next

If you like the bones: I'd land it in three rounds.

1. **Round one — Pages reskin + Recent landing.** Re-skin the existing
   Pages screen with the type-strip and month-grouping, add the Recent
   feed as the new default brain landing. No new context functions
   yet; both use `Memories.list_pages`. Validates the editorial rhythm
   on real data without backend changes.
2. **Round two — Facts + People.** Add `Memories.list_facts/2` and
   `Memories.list_people/2` direct-to-DB helpers (with care to keep the
   boundary clean), then build the Facts and People index + detail
   screens. This is the round where the brain starts to feel like a
   brain.
3. **Round three — Entities and Timeline.** Generalize the person
   template to entities, build the Timeline feed and year-jumper.
   Polish pass on Page detail (chip removal, facts side-rail).

Each round is shippable on its own and each round teaches us what to
sharpen for the next.
