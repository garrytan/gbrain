defmodule GBrain.Infra.MachineAdapter do
  @moduledoc """
  Behaviour every backend (Docker for dev, Fly for prod) implements.

  Thin wrapper over the underlying platform. No business logic here —
  orchestration lives in `GBrain.Brains`. Adapters take a string `name`
  for naming containers, machines, and volumes — derived by the caller
  from `brain.id` (currently `b<id>`).

  ## App lifecycle (`ensure_app/1`, `destroy_app/1`)

  On Fly, each tenant brain runs in its own Fly app for kernel-level
  isolation (separate 6PN per app, eBPF-enforced). The orchestrator
  calls `ensure_app/1` before creating volumes/machines, and
  `destroy_app/1` after destroying them. On adapters where "app" is
  not a primitive (Docker, Stub), both are no-ops.

  ## `app_name` opt on per-resource ops

  All other callbacks accept an optional `:app_name` in opts. The
  Fly adapter requires it (every URL it builds is scoped to that
  app); Docker and Stub ignore it. Callers pass the value computed
  by `GBrain.Infra.Adapters.Fly.Safety.tenant_app_name!/1` so the
  whole flow is impossible to misroute.
  """

  @type name :: String.t()
  @type brain_id :: integer()
  @type machine_id :: String.t()
  @type volume_id :: String.t()
  @type endpoint :: %{host: String.t(), port: non_neg_integer()}

  @typedoc """
  Free-form metadata applied to a created resource so we can later
  identify what the mothership owns (vs. unrelated containers/volumes
  on the same host) and which brain a given resource belongs to.

  Adapters that don't have a native label concept may ignore this
  option, but Docker and Fly both do.
  """
  @type labels :: [{String.t() | atom(), String.t() | atom()}]

  @callback ensure_app(brain_id()) :: :ok | {:error, term()}
  @callback destroy_app(brain_id()) :: :ok | {:error, term()}

  @callback create_volume(name :: name(), opts :: keyword()) ::
              {:ok, %{id: volume_id()}} | {:error, term()}

  @callback destroy_volume(volume_id(), opts :: keyword()) :: :ok | {:error, term()}

  @callback create_machine(name :: name(), opts :: keyword()) ::
              {:ok, %{id: machine_id(), endpoint: endpoint()}} | {:error, term()}

  @callback start_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}
  @callback stop_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}
  @callback restart_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}
  @callback destroy_machine(machine_id(), opts :: keyword()) :: :ok | {:error, term()}

  @callback get_status(machine_id(), opts :: keyword()) ::
              {:ok, :started | :stopped | :failed | :missing} | {:error, term()}

  @callback exec(machine_id(), cmd :: [String.t()], opts :: keyword()) ::
              {:ok, String.t()} | {:error, term()}

  @doc """
  List every app this adapter manages within its configured scope.
  Used by the drift janitor to reconcile control-plane DB state with
  the live platform.

  Adapters that don't have a meaningful "list of apps" concept (Docker
  for dev, Stub for tests) return `{:ok, []}` — drift becomes a no-op
  outside production targets.

  Each map should at minimum carry `"name"` (string app name).
  """
  @callback list_org_apps() :: {:ok, [map()]} | {:error, term()}

  @doc "Returns the configured adapter module."
  @spec adapter() :: module()
  def adapter do
    Application.fetch_env!(:gbrain, :machine_adapter)
  end
end
