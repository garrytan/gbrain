defmodule GStack.Infra.MachineAdapter do
  @moduledoc """
  Behaviour every backend (Docker for dev, Fly for prod) implements.

  Thin wrapper over the underlying platform. No business logic here —
  orchestration lives in `GStack.Brains`. Adapters take a string `name`
  for naming containers, machines, and volumes — derived by the caller
  from `brain.id` (currently `b<id>`).
  """

  @type name :: String.t()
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

  @callback create_volume(name :: name(), opts :: keyword()) ::
              {:ok, %{id: volume_id()}} | {:error, term()}

  @callback destroy_volume(volume_id()) :: :ok | {:error, term()}

  @callback create_machine(name :: name(), opts :: keyword()) ::
              {:ok, %{id: machine_id(), endpoint: endpoint()}} | {:error, term()}

  @callback start_machine(machine_id()) :: :ok | {:error, term()}
  @callback stop_machine(machine_id()) :: :ok | {:error, term()}
  @callback restart_machine(machine_id()) :: :ok | {:error, term()}
  @callback destroy_machine(machine_id()) :: :ok | {:error, term()}

  @callback get_status(machine_id()) ::
              {:ok, :started | :stopped | :failed | :missing} | {:error, term()}

  @callback exec(machine_id(), cmd :: [String.t()]) ::
              {:ok, String.t()} | {:error, term()}

  @doc "Returns the configured adapter module."
  @spec adapter() :: module()
  def adapter do
    Application.fetch_env!(:gstack, :machine_adapter)
  end
end
