defmodule GBrain.Fleet do
  @moduledoc """
  Fleet management: convert observation (HealthMonitor) into action.

  Today this module is the umbrella for:

    * `Fleet.Recovery` — automatic restart → recreate → escalate ladder
      for machines whose health probes fail past the threshold.

  Future phases under `docs/plans/fleet-manager.md` will land:

    * `Fleet.Drift` — image-pin vs running-image divergence detection.
    * `Fleet.Upgrades` — wave-based rolling reconciliation.
    * `Fleet.BlastRadius` — concurrent-op + per-org rate limits.

  The pattern: each piece is its own GenServer or pure module under
  this namespace, so the supervision tree + boundary rules stay
  explicit.
  """

  alias GBrain.{Harnesses, Memories, Plans}
  alias GBrain.Fleet.Drift
  alias GBrain.Harnesses.Harness
  alias GBrain.Memories.Memory

  @doc """
  Drift report across the fleet. For every Harness and Memory with
  a running machine, returns:

      [%{kind: :harness | :memory,
         owner_id: integer(),
         owner_name: String.t(),
         machine_id: integer(),
         drift: :aligned | :drifted | :unknown,
         running: String.t() | nil,
         expected: String.t() | nil}, …]

  Looks up `running` from the machine's stored adapter snapshot (the
  `image_ref` written at provision time / on subsequent adapter
  refreshes). Looks up `expected` from the owner's resolved plan.

  Reads the DB only — no adapter round-trip. Phase 4 will re-inspect
  via the adapter when it's about to reconcile, since by then we
  need a fresh answer anyway.
  """
  @spec fleet_drift_status() :: [map()]
  def fleet_drift_status do
    harnesses = Harnesses.list_all_with_runtime()
    memories = Memories.list_all_with_runtime()

    Enum.concat(
      Enum.map(harnesses, &drift_row(:harness, &1)),
      Enum.map(memories, &drift_row(:memory, &1))
    )
  end

  defp drift_row(kind, %{machine: nil} = owner) do
    %{
      kind: kind,
      owner_id: owner.id,
      owner_name: Map.get(owner, :name) || "—",
      machine_id: nil,
      drift: :unknown,
      running: nil,
      expected: expected_image(kind, owner)
    }
  end

  defp drift_row(kind, owner) do
    machine = owner.machine
    expected = expected_image(kind, owner)
    running = running_image_for(machine)
    {status, detail} = Drift.describe(running, expected)

    %{
      kind: kind,
      owner_id: owner.id,
      owner_name: Map.get(owner, :name) || "—",
      machine_id: machine.id,
      drift: status,
      running: detail.running,
      expected: detail.expected
    }
  end

  # Pull the image the machine is *actually* running from whatever
  # adapter snapshot we have on the row. For Fly that's the value
  # we last persisted from `inspect_machine`; for Docker it's the
  # equivalent. If neither is populated (e.g., machine row predates
  # the snapshot field), this returns nil and `compare/2` yields
  # `:unknown`.
  defp running_image_for(machine) do
    Map.get(machine, :image_ref) ||
      get_in(machine, [Access.key(:fly_detail), Access.key(:image_ref)])
  end

  defp expected_image(:harness, %Harness{}), do: lookup_plan_image("starter")
  defp expected_image(:memory, %Memory{}), do: lookup_plan_image("brain-starter")

  defp lookup_plan_image(plan_id) do
    case Plans.get(plan_id) do
      %{docker: %{image: image}} when is_binary(image) -> image
      _ -> nil
    end
  end
end
