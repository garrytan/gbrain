defmodule GBrain.Timeline do
  @moduledoc """
  Brain timeline — typed events chronologically per brain, optionally
  per thread (chat) within the brain. See
  `docs/decisions/0001-brain-timeline-model.md` for the model: events
  use delegated types (shell row + per-type body table chosen by
  `event_type`).
  """

  import Ecto.Query

  alias Ecto.Multi
  alias GBrain.Harnesses.Harness
  alias GBrain.Repo
  alias GBrain.Timeline.{AgentLifecycle, Approval, ChangeSet, CreditAlert, Event, TextMessage}

  # ── Reads ───────────────────────────────────────────────────────

  @doc """
  List events for the LiveView render, chronological ascending, with
  the typed body preloaded onto the virtual `:body` field.

  Selects the *most-recent* `:limit` events and returns them
  oldest-first. With `:before_id` set, returns the page of events
  older than that cursor — used by the LiveView's lazy-load.

  Options:
    * `:thread` — filter to a single thread (`thread_id` string).
      Default `nil` (all threads for the brain).
    * `:limit` — cap on result count. Default 200.
    * `:before_id` — cursor: only return events with `id` strictly
      less than this value. Default `nil` (no cursor).
  """
  @spec list_for_display(Harness.t(), keyword()) :: [Event.t()]
  def list_for_display(%Harness{} = brain, opts \\ []) do
    thread = Keyword.get(opts, :thread)
    limit = Keyword.get(opts, :limit, 200)
    before_id = Keyword.get(opts, :before_id)

    Event
    |> where([e], e.harness_id == ^brain.id)
    |> maybe_filter_thread(thread)
    |> where([e], is_nil(e.deleted_at))
    |> maybe_before(before_id)
    |> order_by([e], desc: e.occurred_at, desc: e.id)
    |> limit(^limit)
    |> Repo.all()
    |> Repo.preload(:actor_user)
    |> Enum.reverse()
    |> preload_bodies()
  end

  defp maybe_before(query, nil), do: query

  defp maybe_before(query, before_id) when is_integer(before_id),
    do: where(query, [e], e.id < ^before_id)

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

  # One query per event_type present in the result set (each is
  # `WHERE id IN (…)`). Adding a new body type adds a query, not N+1.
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

  @doc """
  The body schema module for a given `event_type` atom. Public so
  the invariant tests in `test/gbrain/timeline/invariants_test.exs`
  can walk every type and confirm each has a clause.
  """
  @spec body_module(atom()) :: module()
  def body_module(:text_message), do: TextMessage
  def body_module(:approval), do: Approval
  def body_module(:credit_alert), do: CreditAlert
  def body_module(:agent_lifecycle), do: AgentLifecycle
  def body_module(:change_set), do: ChangeSet

  # ── Creators ────────────────────────────────────────────────────

  @doc """
  Insert a text-message event (shell + body).

  Required attrs: `:actor_kind` (`:user` requires `:actor_user_id`),
  `:content`. Optional: `:completed_at` (set to mark the body final;
  leave nil for in-flight streaming rows), `:thread_id`,
  `:occurred_at`, `:parent_event_id`.
  """
  @spec create_text_message(Harness.t(), map() | keyword()) ::
          {:ok, Event.t()} | {:error, Ecto.Changeset.t()}
  def create_text_message(%Harness{} = brain, attrs) do
    attrs = Map.new(attrs)

    # Treat omitted :completed_at as "this is a final-state message"
    # (the common case — every user typed message and assistant final
    # reply enters with completion set). Streaming callers pass
    # `completed_at: nil` explicitly.
    body_attrs =
      attrs
      |> Map.take([:content, :completed_at])
      |> Map.put_new(:completed_at, attrs[:occurred_at] || DateTime.utc_now())

    body_cs = TextMessage.changeset(%TextMessage{}, body_attrs)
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
  Insert a change-set event — a Garry's List edit the brain proposed.
  `actor_kind` is always `:system` (the mothership noticed the proposal;
  the brain itself only emitted prose). `change_set_id` is unique-indexed
  so a duplicate create (the brain mentioning the same change set twice)
  fails loudly and the detection hook can treat that as "card exists".

  Required attrs: `:change_set_id`. Optional: `:summary`, `:thread_id`,
  `:parent_event_id`, `:occurred_at`.
  """
  @spec create_change_set(Harness.t(), map() | keyword()) ::
          {:ok, Event.t()} | {:error, Ecto.Changeset.t()}
  def create_change_set(%Harness{} = brain, attrs) do
    attrs = attrs |> Map.new() |> Map.put(:actor_kind, :system)
    body_cs = ChangeSet.create_changeset(Map.take(attrs, [:change_set_id, :summary]))
    do_create(brain, :change_set, body_cs, attrs)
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
