defmodule GBrain.Timeline do
  @moduledoc """
  Brain timeline — typed events grouped chronologically per brain, and
  optionally per thread (chat) within the brain.

  See `docs/decisions/0001-brain-timeline-model.md` for the model:
  events use delegated types, with a shell row in `timeline_events`
  and a typed body in a per-type table chosen by `event_type`.

  ## Public surface

    * `list_for_display/2` — everything that goes into the LiveView
      stream, with `:body` populated on each event.
    * `context_for_turn/2` — the slice of events the agent should see
      when assembling a prompt. Strictly text-message events from user
      and agent actors. Approvals, lifecycle events, credit alerts —
      all excluded.
    * `create_text_message/2`, `create_approval/2`,
      `create_credit_alert/2`, `create_agent_lifecycle/2` — one
      function per event type. Each inserts shell + body in a single
      transaction and returns `{:ok, %Event{body: body}}` on success.

  ## Why creators are separate per event type

  Each event type has its own body shape, its own validation rules, and
  its own callers (the chat send path will call `create_text_message`;
  billing will call `create_credit_alert`; the agent facade will call
  `create_approval` from a `:turn_action_request` event; the lifecycle
  pipeline will call `create_agent_lifecycle`). A single
  `create_event(kind, attrs)` would force every caller through a typed
  switch on `kind` and lose changeset specificity. Per-function
  signatures keep each caller honest about which event it's actually
  emitting.
  """

  import Ecto.Query

  alias Ecto.Multi
  alias GBrain.Harnesses.Harness
  alias GBrain.Repo
  alias GBrain.Timeline.{AgentLifecycle, Approval, CreditAlert, Event, TextMessage}

  # ── Reads ───────────────────────────────────────────────────────

  @doc """
  List events for the LiveView render, chronological ascending, with
  the typed body preloaded onto the virtual `:body` field.

  Options:
    * `:thread` — filter to a single thread (`thread_id` string).
      Default `nil` (all threads for the brain).
    * `:limit` — cap on result count. Default 200.
  """
  @spec list_for_display(Harness.t(), keyword()) :: [Event.t()]
  def list_for_display(%Harness{} = brain, opts \\ []) do
    thread = Keyword.get(opts, :thread)
    limit = Keyword.get(opts, :limit, 200)

    Event
    |> where([e], e.harness_id == ^brain.id)
    |> maybe_filter_thread(thread)
    |> where([e], is_nil(e.deleted_at))
    |> order_by([e], desc: e.occurred_at, desc: e.id)
    |> limit(^limit)
    |> Repo.all()
    |> Enum.reverse()
    |> preload_bodies()
  end

  @doc """
  Turn-context slice for the agent prompt assembly. Returns the
  most-recent `:window` text-message events from `:user` and `:agent`
  actors, ordered oldest-first, with bodies preloaded.

  This is the *only* read path the agent facade is supposed to use
  for context assembly. Anything not text-message-shaped (approvals,
  lifecycle events, credit alerts) is excluded by design — the agent
  never re-reads its own approval prompts or lifecycle nudges.

  Options:
    * `:thread` — filter to a single thread (`thread_id`).
    * `:window` — cap on rows returned. Default 100.
  """
  @spec context_for_turn(Harness.t(), keyword()) :: [Event.t()]
  def context_for_turn(%Harness{} = brain, opts \\ []) do
    thread = Keyword.get(opts, :thread)
    window = Keyword.get(opts, :window, 100)

    Event
    |> where([e], e.harness_id == ^brain.id)
    |> maybe_filter_thread(thread)
    |> where([e], is_nil(e.deleted_at))
    |> where([e], e.event_type == :text_message)
    |> where([e], e.actor_kind in [:user, :agent])
    |> order_by([e], desc: e.occurred_at, desc: e.id)
    |> limit(^window)
    |> Repo.all()
    |> Enum.reverse()
    |> preload_bodies()
  end

  defp maybe_filter_thread(query, nil), do: query
  defp maybe_filter_thread(query, thread), do: where(query, [e], e.thread_id == ^thread)

  # ── Body dispatcher (delegated-types preloader) ────────────────

  # Batches one body-table query per type present in the result set.
  # 4 event types → at most 4 queries (each `WHERE id IN (…)`), plus
  # the 1 shell query. Adding a fifth type adds a fifth query, not N+1.
  defp preload_bodies([]), do: []

  defp preload_bodies(events) do
    bodies_by_type =
      events
      |> Enum.group_by(& &1.event_type)
      |> Map.new(fn {type, evs} ->
        ids = Enum.map(evs, & &1.body_id)
        rows = Repo.all(from b in body_module(type), where: b.id in ^ids)
        {type, Map.new(rows, &{&1.id, &1})}
      end)

    Enum.map(events, fn event ->
      body =
        bodies_by_type
        |> Map.fetch!(event.event_type)
        |> Map.get(event.body_id)

      %{event | body: body}
    end)
  end

  defp body_module(:text_message), do: TextMessage
  defp body_module(:approval), do: Approval
  defp body_module(:credit_alert), do: CreditAlert
  defp body_module(:agent_lifecycle), do: AgentLifecycle

  # ── Creators ────────────────────────────────────────────────────

  @doc """
  Insert a text-message event (shell + body).

  Required attrs: `:actor_kind` (`:user` requires `:actor_user_id`),
  `:content`. Optional: `:streaming`, `:thread_id`, `:occurred_at`,
  `:parent_event_id`.
  """
  @spec create_text_message(Harness.t(), map() | keyword()) ::
          {:ok, Event.t()} | {:error, Ecto.Changeset.t()}
  def create_text_message(%Harness{} = brain, attrs) do
    attrs = Map.new(attrs)
    body_cs = TextMessage.changeset(%TextMessage{}, Map.take(attrs, [:content, :streaming]))
    do_create(brain, :text_message, body_cs, attrs)
  end

  @doc """
  Insert an approval event (shell + body) for a pending agent tool
  call. The `:action_id` is unique-indexed so duplicate creates fail
  loudly.

  Required attrs: `:action_id`, `:prompt`, `:expires_at`. Optional:
  `:thread_id`, `:parent_event_id`, `:occurred_at`. Always
  `actor_kind: :system`.
  """
  @spec create_approval(Harness.t(), map() | keyword()) ::
          {:ok, Event.t()} | {:error, Ecto.Changeset.t()}
  def create_approval(%Harness{} = brain, attrs) do
    attrs = attrs |> Map.new() |> Map.put(:actor_kind, :system)
    body_cs = Approval.create_changeset(Map.take(attrs, [:action_id, :prompt, :expires_at]))
    do_create(brain, :approval, body_cs, attrs)
  end

  @doc """
  Insert a credit-alert event. `actor_kind` is always `:system`.

  Required attrs: `:level` (`:nudge | :exhausted`). Optional:
  `:credit_balance_at_event`, `:thread_id`, `:occurred_at`.
  """
  @spec create_credit_alert(Harness.t(), map() | keyword()) ::
          {:ok, Event.t()} | {:error, Ecto.Changeset.t()}
  def create_credit_alert(%Harness{} = brain, attrs) do
    attrs = attrs |> Map.new() |> Map.put(:actor_kind, :system)

    body_cs =
      CreditAlert.create_changeset(Map.take(attrs, [:level, :credit_balance_at_event]))

    do_create(brain, :credit_alert, body_cs, attrs)
  end

  @doc """
  Insert an agent-lifecycle event. `actor_kind` is always `:system`.

  Required attrs: `:kind`. Optional: `:from_version`, `:to_version`,
  `:detail`, `:thread_id`, `:occurred_at`.
  """
  @spec create_agent_lifecycle(Harness.t(), map() | keyword()) ::
          {:ok, Event.t()} | {:error, Ecto.Changeset.t()}
  def create_agent_lifecycle(%Harness{} = brain, attrs) do
    attrs = attrs |> Map.new() |> Map.put(:actor_kind, :system)

    body_cs =
      AgentLifecycle.changeset(
        %AgentLifecycle{},
        Map.take(attrs, [:kind, :from_version, :to_version, :detail])
      )

    do_create(brain, :agent_lifecycle, body_cs, attrs)
  end

  # ── Shared insert ──────────────────────────────────────────────

  defp do_create(brain, event_type, body_changeset, attrs) do
    Multi.new()
    |> Multi.insert(:body, body_changeset)
    |> Multi.insert(:shell, fn %{body: body} ->
      Event.changeset(build_shell_attrs(brain, event_type, body.id, attrs))
    end)
    |> Repo.transaction()
    |> case do
      {:ok, %{shell: event, body: body}} ->
        {:ok, %{event | body: body}}

      {:error, _step, changeset, _} ->
        {:error, changeset}
    end
  end

  defp build_shell_attrs(brain, event_type, body_id, attrs) do
    %{
      harness_id: brain.id,
      actor_kind: Map.get(attrs, :actor_kind, :system),
      actor_user_id: Map.get(attrs, :actor_user_id),
      event_type: event_type,
      thread_id: Map.get(attrs, :thread_id),
      parent_event_id: Map.get(attrs, :parent_event_id),
      body_id: body_id,
      occurred_at: Map.get(attrs, :occurred_at, DateTime.utc_now())
    }
  end
end
