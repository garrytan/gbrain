defmodule GBrain.Infra do
  @moduledoc """
  Adapters for external services: Fly Machines, the tenant container
  runtime, Google tokens. This namespace is the only place that talks to
  non-Ecto external systems. Contexts under `GBrain` route through here;
  the web layer does not reach in directly.
  """

  use Boundary,
    deps: [],
    exports: [GBrain, MachineAdapter, Adapters.Fly.Safety]
end
