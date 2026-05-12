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
end
