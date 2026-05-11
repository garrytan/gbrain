defmodule Mix.Tasks.Gbrain.Harness.Inference.Cap do
  @moduledoc """
  Set or clear a harness's monthly inference cap (in cents).

      HARNESS=3 mix gbrain.harness.inference.cap --cents=5000
      HARNESS=3 mix gbrain.harness.inference.cap --cents=unlimited
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Set a harness's monthly inference cap"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("HARNESS")
    raw = Mix.Tasks.Gbrain.Inference.CLI.parse_string!(args, "--cents")

    cap =
      case raw do
        "unlimited" ->
          nil

        s ->
          case Integer.parse(s) do
            {n, ""} when n >= 0 -> n
            _ -> Mix.raise("--cents must be a non-negative integer or 'unlimited'")
          end
      end

    GBrain.Harnesses.get(id) || Mix.raise("No harness with id #{id}")

    case GBrain.Inference.set_monthly_cap({:harness, id}, cap) do
      :ok ->
        case cap do
          nil ->
            Mix.shell().info("harness ##{id}: monthly cap cleared (unlimited)")

          n ->
            Mix.shell().info(
              "harness ##{id}: monthly cap set to $#{Mix.Tasks.Gbrain.Inference.CLI.format_cents(n)}"
            )
        end

      {:error, :no_entitlement} ->
        Mix.raise("harness ##{id} has no entitlement row yet — provisioning incomplete?")
    end
  end
end
