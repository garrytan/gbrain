defmodule GBrain.Workers.DeleteOrg do
  @moduledoc """
  Tear down an org once all of its brains have been deleted.

  `Orgs.enqueue_delete/2` enqueues per-brain delete jobs first, then
  this job. Brain deletes are async (their own Stripe + adapter calls
  take seconds each), so this worker may run before they finish — when
  it sees brains still hanging around, it snoozes for 15 seconds and
  retries. After ~15 minutes of snoozing it gives up and surfaces the
  error so an operator can intervene.

  Idempotent + dedup'd:

    * `unique:` prevents two enqueues for the same org from racing in
      the queue (cluster-wide, since Oban's unique constraint is
      backed by Postgres).
    * `Orgs.delete/1` returns `{:error, :brains_remaining}` when the
      cascade isn't done yet — we map that to `{:snooze, 15}`.
    * Already-deleted org → `Orgs.get/1` returns nil, we no-op.
  """

  use Oban.Worker,
    queue: :provisioning,
    max_attempts: 60,
    unique: [period: 60, fields: [:args, :worker], keys: [:org_id]]

  alias GBrain.Harnesses
  alias GBrain.Orgs
  alias GBrain.Orgs.Org
  alias GBrain.Workers.DeleteHarness

  @doc """
  Initiate an org delete: mark the org as deleting, fan out per-brain
  delete jobs, then enqueue this worker (which snoozes until every
  brain row is gone before deleting the org row itself).

  Returns `{:ok, marked_org, job}`. Idempotent — already-deleting orgs
  re-fire the per-brain dispatch (cheap, deduped on the queue) and
  re-enqueue the org job (the unique constraint absorbs that).

  Lives on the worker (not on `Orgs`) so the context doesn't reference
  this module — same cycle-avoidance pattern as the harness side.
  """
  @spec enqueue(Org.t(), keyword()) ::
          {:ok, Org.t(), Oban.Job.t()} | {:error, term()}
  def enqueue(%Org{} = org, opts \\ []) do
    confirmed_by = Keyword.get(opts, :confirmed_by_user_id)

    with {:ok, marked} <- Orgs.mark_deleting(org) do
      # Per-brain delete fan-out. Each `DeleteHarness.enqueue` already
      # flips that machine to :destroying + broadcasts.
      for harness <- Harnesses.list_for_org(marked) do
        _ = DeleteHarness.enqueue(harness, confirmed_by_user_id: confirmed_by)
      end

      args = %{"org_id" => marked.id, "confirmed_by_user_id" => confirmed_by}

      case args |> __MODULE__.new() |> Oban.insert() do
        {:ok, job} -> {:ok, marked, job}
        {:error, _} = err -> err
      end
    end
  end

  @impl Oban.Worker
  def perform(%Oban.Job{args: args, attempt: attempt}) do
    org_id = args["org_id"]

    case Orgs.get(org_id) do
      nil ->
        # Already gone — treat as success.
        :ok

      org ->
        case Orgs.delete(org) do
          :ok ->
            :ok

          {:error, :brains_remaining} ->
            # Snooze and check again. We've sized max_attempts so the
            # total wait covers a slow Stripe + adapter teardown for a
            # handful of brains.
            cond do
              attempt < 60 -> {:snooze, 15}
              true -> {:error, "brains still remaining after #{attempt} attempts"}
            end

          {:error, reason} ->
            {:error, inspect(reason)}
        end
    end
  end
end
