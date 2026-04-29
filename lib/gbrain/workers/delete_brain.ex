defmodule GBrain.Workers.DeleteBrain do
  @moduledoc """
  Tear down a brain end-to-end after the user has confirmed via the
  brain confirmation page.

  Triggered by `BrainConfirmationLive` on `answer=yes`. The async hop
  keeps the confirmation POST snappy — Stripe + adapter calls can each
  take a few seconds and would otherwise block the user's redirect.

  Idempotent: `Brains.delete/2` no-ops cleanly on already-destroyed
  rows, so a retried job won't double-cancel a Stripe sub or 500 on a
  missing brain.
  """

  use Oban.Worker, queue: :provisioning, max_attempts: 5

  alias GBrain.Brains
  alias GBrain.Brains.Brain

  @impl Oban.Worker
  def perform(%Oban.Job{args: args}) do
    brain_id = args["brain_id"]
    confirmed_by = args["confirmed_by_user_id"]

    case Brains.get(brain_id) do
      nil ->
        # Already gone — treat as success so the job doesn't retry.
        :ok

      %Brain{} = brain ->
        case Brains.delete(brain, confirmed_by_user_id: confirmed_by) do
          :ok -> :ok
          {:error, reason} -> {:error, inspect(reason)}
        end
    end
  end
end
