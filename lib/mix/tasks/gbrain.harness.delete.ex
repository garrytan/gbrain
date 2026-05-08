defmodule Mix.Tasks.Gbrain.Harness.Delete do
  @moduledoc """
  Permanently destroy a brain — cancels its Stripe subscription,
  destroys its machine + volume, deletes the brain row.

      HARNESS=3 mix gbrain.harness.delete
      HARNESS=3 mix gbrain.harness.delete --skip-stripe

  Synchronous (does not enqueue an Oban job). Use the UI confirmation
  flow for normal user-driven destruction; this task is the operator
  fallback when the UI is unavailable or the brain row is in a state
  the UI won't render.

  Pass `--skip-stripe` if the subscription has already been canceled
  out of band (e.g., a Stripe dashboard cancel) and you just need the
  compute torn down.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Permanently destroy a brain (Stripe + compute + DB row)"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()
    skip_stripe? = "--skip-stripe" in args

    case GBrain.Harnesses.get(harness_id) do
      nil ->
        Mix.raise("No harness with id #{harness_id}")

      harness ->
        Mix.shell().info(
          IO.ANSI.bright() <>
            "Destroying brain ##{harness.id} (#{harness.name})…" <>
            IO.ANSI.reset()
        )

        case GBrain.Harnesses.delete(harness, cancel_subscription: not skip_stripe?) do
          :ok ->
            Mix.shell().info(IO.ANSI.green() <> "  → Done." <> IO.ANSI.reset())

          {:error, reason} ->
            Mix.raise("Delete failed: #{inspect(reason)}")
        end
    end
  end

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id>")

      str ->
        case Integer.parse(str) do
          {n, ""} -> n
          _ -> Mix.raise("BRAIN must be an integer (got #{inspect(str)})")
        end
    end
  end
end
