defmodule GBrain.Infra do
  @moduledoc """
  Adapters for external services: Fly Machines, the tenant container
  runtime, Google tokens. This namespace is the only place that talks to
  non-Ecto external systems. Contexts under `GBrain` route through here;
  the web layer does not reach in directly.
  """

  use Boundary,
    # The Fly adapter (and its GraphQL companion) is the layer that
    # actually drives HTTP against the Fly Machines + GraphQL APIs.
    # Req is in deps so the adapter can construct calls; application
    # contexts can't see Req because they go through Machines.http_*,
    # never through GBrain.Infra directly.
    deps: [Req],
    exports: [GBrain, MachineAdapter, Adapters.Fly.Safety]
end
