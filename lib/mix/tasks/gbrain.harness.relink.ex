defmodule Mix.Tasks.Gbrain.Harness.Relink do
  @moduledoc """
  Reconcile a harness's `machines.external_id` with whichever Fly machine
  is currently attached to its volume.

      HARNESS=45 mix gbrain.harness.relink

  ## When to reach for this

  Symptom: the workspace UI shows "Agent has no machine" / status pill
  goes degraded, but `flyctl machine list --app gbrain-app-<id>` shows
  a healthy machine. That means the FK in `machines.external_id`
  doesn't match the live machine ID on Fly.

  Cause: the machine was destroyed and recreated — by Fly (hardware
  migration, region failover) or by an operator. Recreates always
  produce a new machine ID; the mothership doesn't auto-track the
  rotation today.

  Resolution: this task. Reads the harness's `machine_fly_details`
  row, asks Fly which machine is currently on the volume, updates
  the FK. The volume → machine attachment is 1:1 by Fly contract,
  so there's no ambiguity.

  ## Output shapes

    * `relinked old_id → new_id` — FK updated.
    * `no change` — FK already matched. Common.
    * `orphan` — volume exists but no machine is attached. Reprovision
      is the right next step.
    * `error …` — Fly API or DB failure; the error is printed verbatim.
  """

  use Mix.Task
  use Boundary, top_level?: true, deps: [GBrain]

  @shortdoc "Re-link a harness FK to the current Fly machine"

  @impl Mix.Task
  def run(_args) do
    Mix.Task.run("app.start")

    harness_id = parse_harness_id()

    harness =
      GBrain.Harnesses.get(harness_id) || Mix.raise("No harness with id #{harness_id}")

    label = "harness #{harness.id} (#{harness.name})"

    case GBrain.Harnesses.relink(harness) do
      {:ok, :no_change} ->
        IO.puts("#{label}: no change — FK already current")

      {:ok, {:relinked, old_id, new_id, _machine}} ->
        IO.puts("#{label}: relinked #{old_id} → #{new_id}")

      {:ok, :orphan} ->
        IO.puts(
          "#{label}: orphan — volume exists but no machine attached. " <>
            "Run `mix gbrain.harness.reprovision HARNESS=#{harness.id}` to recreate."
        )

      {:error, reason} ->
        Mix.raise("#{label}: relink failed — #{inspect(reason)}")
    end
  end

  defp parse_harness_id do
    case System.get_env("HARNESS") do
      nil ->
        Mix.raise("Pass HARNESS=<id> in the environment.")

      raw ->
        case Integer.parse(raw) do
          {id, ""} -> id
          _ -> Mix.raise("HARNESS must be an integer, got #{inspect(raw)}")
        end
    end
  end
end
