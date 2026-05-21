defmodule GBrain.HarnessControl.Approvals do
  @moduledoc """
  Approval request-await flow.

  See `docs/harness-control.md`. Pattern: request-await.

  Callers:
    - `GBrainWeb.Channels.HarnessControlChannel` — plugin RPC via the
      Phoenix Channel (hard gate).
    - `GBrainWeb.Workspace.EventApprovalLive` — LiveView resolution
      from the human side.
    - `GBrainWeb.MCP.Tools.Approvals` (future) — agent-discoverable
      tool that delegates here.
    - Internal callers (Oban, LV handlers, billing webhooks) — same
      surface, with `actor: :system`.

  No transport awareness in this module. Tests hit the functions
  directly.
  """

  import Ecto.Query

  alias GBrain.HarnessControl.{Audit, Authorization, RequestAwait}
  alias GBrain.Harnesses.Events
  alias GBrain.Harnesses.Harness
  alias GBrain.Timeline
  alias GBrain.Timeline.{Approval, Event}

  @capability :approval

  # Default timeout for `request_and_wait`. Matches the approval row's
  # `expires_at` default — if the row expires server-side without a
  # human response, the awaiter times out at the same moment.
  @default_await_ms :timer.minutes(30)

  @type action_id :: String.t()
  @type state :: :pending | :approved | :denied | :expired

  @doc """
  Create an approval (state `:pending`) and return immediately. The
  caller does NOT block. Used when a caller wants to surface an
  approval prompt in the LV but doesn't need to wait for the
  resolution (e.g., the existing agent-voluntary `:turn_action_request`
  flow).

  Required keys in `attrs`: `:action_id`, `:prompt`. Optional:
  `:expires_at`, `:thread_id`.

  Required opt: `:actor`.
  """
  @spec request(Harness.t(), map(), keyword()) ::
          {:ok, Event.t()} | {:error, :forbidden | Ecto.Changeset.t()}
  def request(%Harness{} = harness, attrs, opts) do
    actor = Keyword.fetch!(opts, :actor)

    with :ok <- Authorization.authorize(actor, :approval_request, harness),
         attrs = ensure_expires_at(attrs),
         {:ok, event} <- Timeline.create_approval(harness, attrs) do
      Audit.record(harness, actor, :approval_request, %{
        action_id: event.body.action_id,
        prompt_preview: preview(event.body.prompt)
      })

      Events.broadcast_timeline_event(harness, event)
      {:ok, event}
    end
  end

  @doc """
  Create an approval and block until the human resolves it (or it
  expires). The combined "hard gate" entry point — plugins on the
  channel call this and don't return to the agent until the user
  has clicked Approve / Deny.

  Returns `{:ok, %{event: %Event{}, state: :approved | :denied | :expired}}`
  on resolution; `{:error, :timeout}` if no resolution within
  `:await_timeout_ms` (default 30 min, matching the row expiry).
  """
  @spec request_and_wait(Harness.t(), map(), keyword()) ::
          {:ok, %{event: Event.t(), state: state()}}
          | {:error, :forbidden | :timeout | Ecto.Changeset.t()}
  def request_and_wait(%Harness{} = harness, attrs, opts) do
    timeout_ms = Keyword.get(opts, :await_timeout_ms, @default_await_ms)

    with {:ok, event} <- request(harness, attrs, opts),
         :ok <- RequestAwait.subscribe(@capability, event.body.action_id),
         {:ok, state} <- RequestAwait.await(@capability, event.body.action_id, timeout_ms) do
      {:ok, %{event: event, state: state}}
    end
  end

  @doc """
  Resolve a pending approval. Called from the LiveView `phx-click`
  handler when a user clicks Approve or Deny.

  Updates the body row's state, audits, and broadcasts on the
  RequestAwait topic so anyone in `request_and_wait/3` wakes up.

  Required opt: `:actor` (must be a user — only humans can resolve).
  """
  @spec resolve(Approval.t(), state(), keyword()) ::
          {:ok, Approval.t()} | {:error, :forbidden | Ecto.Changeset.t()}
  def resolve(%Approval{} = body, choice, opts) when choice in [:approved, :denied] do
    actor = Keyword.fetch!(opts, :actor)

    with :ok <- Authorization.authorize(actor, :approval_resolve) do
      user_id = user_id_from_actor(actor)

      case body
           |> Approval.resolve_changeset(choice, user_id)
           |> GBrain.Repo.update() do
        {:ok, updated} ->
          updated = GBrain.Repo.preload(updated, :resolved_by_user)

          Audit.record(harness_from_body(body), actor, :approval_resolve, %{
            action_id: body.action_id,
            choice: choice
          })

          RequestAwait.broadcast_resolved(@capability, body.action_id, choice)
          {:ok, updated}

        err ->
          err
      end
    end
  end

  # ── Helpers ─────────────────────────────────────────────────────

  defp ensure_expires_at(attrs) do
    case Map.get(attrs, :expires_at) do
      nil -> Map.put(attrs, :expires_at, default_expiry())
      _ -> attrs
    end
  end

  defp default_expiry, do: DateTime.add(DateTime.utc_now(), 30 * 60, :second)

  defp preview(text) when is_binary(text) and byte_size(text) <= 120, do: text
  defp preview(text) when is_binary(text), do: String.slice(text, 0, 117) <> "…"

  defp user_id_from_actor({:user, %{id: id}}), do: id
  defp user_id_from_actor(_), do: nil

  # The body's `event_id` is implicit via the back-ref the LV passes.
  # For Audit's harness scoping, derive from the timeline event.
  defp harness_from_body(%Approval{} = body) do
    case GBrain.Repo.one(
           from(e in Event,
             where: e.body_id == ^body.id and e.event_type == :approval,
             preload: [:harness],
             limit: 1
           )
         ) do
      %Event{harness: harness} -> harness
      _ -> %Harness{id: 0}
    end
  end
end
