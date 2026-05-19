defmodule GBrainWeb.Plugs.Gates do
  @moduledoc """
  Runs the active gates for the current target. Mounted in the
  `:gated` pipeline; scopes that need protection opt in via
  `pipe_through [:browser, :gated]`. Public scopes (marketing, trust,
  branding, OAuth, healthchecks, webhooks) pipe through `:browser`
  alone and never see this plug.

  When the gate list is empty (every dev request, post-launch
  production, anything not flipped on for the current target) the
  reducer iterates zero gates and returns the conn untouched. Same
  code path on every target — only the gate list differs.

  ## Mounting

      pipeline :gated do
        plug GBrainWeb.Plugs.Gates
      end

      scope "/workspace", GBrainWeb.Workspace do
        pipe_through [:browser, :gated]
        # ...
      end

  ## Adding a gate

  1. Implement Plug in a module under `GBrainWeb.Gates.*` (`init/1`,
     `call/2`).
  2. Add a clause to `gate_module/1` mapping its atom to the module.
  3. Add the atom to `GBrain.Target.Manifest.@known_gates` so
     manifests validate.
  """

  @behaviour Plug

  @impl Plug
  def init(opts) do
    registry = Keyword.get(opts, :registry, &__MODULE__.gate_module/1)
    %{registry: registry}
  end

  @impl Plug
  def call(conn, %{registry: registry}) do
    GBrain.Target.gates()
    |> Enum.reduce_while(conn, fn gate, conn ->
      module = registry.(gate)
      conn = module.call(conn, module.init([]))
      if conn.halted, do: {:halt, conn}, else: {:cont, conn}
    end)
  end

  @doc """
  Resolve a gate atom to its module. Add a clause when shipping a
  new gate; the catch-all raises so an unknown atom can't silently
  no-op past the boot-time manifest validator.
  """
  @spec gate_module(atom()) :: module()
  def gate_module(:waitlist), do: GBrainWeb.Gates.Waitlist
  def gate_module(:closed), do: GBrainWeb.Gates.Closed
  def gate_module(:maintenance), do: GBrainWeb.Gates.Maintenance

  def gate_module(name) do
    raise """
    Unknown gate: #{inspect(name)}.

    A gate atom appeared in the active list without a corresponding
    clause in GBrainWeb.Plugs.Gates.gate_module/1. Either:

      * the manifest references a gate that hasn't been wired up yet, or
      * GBrain.Target.Manifest.@known_gates has drifted from the
        registry here.

    Add the gate's module mapping above this catch-all and re-test.
    """
  end
end
