defmodule GBrain.Workers.DeleteHarness do
  @moduledoc """
  Tear down a brain end-to-end after the user has confirmed via the
  brain confirmation page.

  Triggered by `HarnessConfirmationLive` on `answer=yes`. The async hop
  keeps the confirmation POST snappy — Stripe + adapter calls can each
  take a few seconds and would otherwise block the user's redirect.

  Idempotent: `Harnesses.delete/2` no-ops cleanly on already-destroyed
  rows, so a retried job won't double-cancel a Stripe sub or 500 on a
  missing brain.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GBrain.Harnesses
  alias GBrain.Harnesses.{Harness, Lifecycle}

  @doc """
  Enqueue a delete job for `harness`. Marks the harness `:destroying`
  in the same transaction-ish window so the UI flips immediately and
  the operator-confirmation timeline gets a row.

  Lives on the worker, not on `Harnesses`, so the context doesn't
  reference the worker module — that back-edge is the cycle source.
  """
  @spec enqueue(Harness.t(), keyword()) :: {:ok, Oban.Job.t()} | {:error, term()}
  def enqueue(%Harness{id: harness_id} = harness, opts \\ []) do
    confirmed_by = Keyword.get(opts, :confirmed_by_user_id)

    _ =
      Lifecycle.mark_destroying(harness,
        reason: "destroy confirmed by user",
        metadata: %{"confirmed_by_user_id" => confirmed_by}
      )

    %{
      "harness_id" => harness_id,
      "confirmed_by_user_id" => confirmed_by
    }
    |> __MODULE__.new()
    |> Oban.insert()
  end

  @impl Oban.Worker
  def perform(%Oban.Job{args: args}) do
    harness_id = args["harness_id"]
    confirmed_by = args["confirmed_by_user_id"]

    case Harnesses.get(harness_id) do
      nil ->
        # Already gone — treat as success so the job doesn't retry.
        :ok

      %Harness{} = harness ->
        case Harnesses.delete(harness, confirmed_by_user_id: confirmed_by) do
          :ok -> :ok
          {:error, reason} -> {:error, inspect(reason)}
        end
    end
  end
end
