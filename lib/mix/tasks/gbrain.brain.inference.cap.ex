defmodule Mix.Tasks.Gbrain.Brain.Inference.Cap do
  @moduledoc """
  Set or clear a brain's monthly inference cap (in cents).

      BRAIN=3 mix gbrain.brain.inference.cap --cents=5000   # $50/month
      BRAIN=3 mix gbrain.brain.inference.cap --cents=unlimited  # null = no cap

  When spend reaches the cap mid-month, the proxy returns 429 on every
  subsequent call until the operator clears the cap or the next month
  rolls over.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Set a brain's monthly inference cap"

  @impl Mix.Task
  def run(args) do
    Mix.Task.run("app.start")

    id = Mix.Tasks.Gbrain.Inference.CLI.parse_id!("BRAIN")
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

    GBrain.Memories.get(id) || Mix.raise("No brain with id #{id}")

    case GBrain.Inference.set_monthly_cap({:memory, id}, cap) do
      :ok ->
        case cap do
          nil ->
            Mix.shell().info("brain ##{id}: monthly cap cleared (unlimited)")

          n ->
            Mix.shell().info(
              "brain ##{id}: monthly cap set to $#{Mix.Tasks.Gbrain.Inference.CLI.format_cents(n)}"
            )
        end

      {:error, :no_entitlement} ->
        Mix.raise(
          "brain ##{id} has no entitlement row yet — provisioning incomplete? Re-check with `mix gbrain.brain.info BRAIN=#{id}`."
        )
    end
  end
end
