defmodule GBrain.Sources.Adapter do
  @moduledoc """
  Behaviour every portal-system implementation satisfies.

  Adapters are pure fetch + parse — no LLM, no summarization. They
  speak HTTP to a portal (Legistar's JSON API, Granicus' HTML, etc.)
  and return uniformly-shaped meeting metadata + raw text.

  Summarization, topic-matching, brief rendering, and delivery all
  live above this layer. That separation is what lets us plug in a
  third portal type (CivicClerk, NovusAgenda, …) without touching
  the worker or the brain.

  ## Adding a new adapter

    1. Create `lib/gbrain/sources/adapters/<name>.ex` implementing
       this behaviour.
    2. Register it in `GBrain.Sources`'s `@adapters` map under an
       atom key (e.g. `:civic_clerk`).
    3. Set `adapter: <atom>` in the relevant `source.md` frontmatter.

  Adapter implementations should be tested against captured real
  responses (HTTP fixtures), not by hitting the live portal in CI.
  See `test/gbrain/sources/adapters/legistar_test.exs` for the
  pattern.
  """

  @typedoc """
  Adapter-specific configuration loaded from the source's frontmatter.
  Each adapter defines its own keys — Legistar wants `client` +
  `body_id`, Granicus wants `site_id` + `view_id`, etc.
  """
  @type config :: map()

  @typedoc "Adapter-stable id for a single meeting on its portal."
  @type meeting_id :: String.t()

  @typedoc """
  Uniform meeting metadata. Adapters translate their portal-native
  shape into this. Fields that aren't available on a given portal are
  `nil` — never make up a synthetic value.

    * `:id` — adapter-stable id (used as natural key with the
      `source_id` for `source_meetings` rows).
    * `:date` — meeting date (with portal's local timezone applied).
    * `:body` — the meeting body name as the portal labels it. Should
      match the source's `body:` frontmatter when fetched correctly;
      callers may use this to verify the adapter is configured against
      the right body.
    * `:title` — adapter-derived title, e.g. "Regular Meeting".
    * `:agenda_url`, `:minutes_url` — direct links to the documents
      on the portal, when posted.
    * `:status` — lifecycle of the meeting itself.
  """
  @type meeting_meta :: %{
          id: meeting_id(),
          date: DateTime.t(),
          body: String.t(),
          title: String.t(),
          agenda_url: String.t() | nil,
          minutes_url: String.t() | nil,
          status: :scheduled | :in_progress | :concluded | :cancelled
        }

  @type attachment :: %{name: String.t(), url: String.t(), content: binary() | nil}

  @callback list_meetings(config(), keyword()) ::
              {:ok, [meeting_meta()]} | {:error, term()}

  @callback fetch_agenda(config(), meeting_id()) ::
              {:ok, %{text: String.t(), attachments: [attachment()]}} | {:error, term()}

  @callback fetch_minutes(config(), meeting_id()) ::
              {:ok, %{text: String.t()}} | {:error, term()}
end
