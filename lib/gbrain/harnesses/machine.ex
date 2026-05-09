defmodule GBrain.Harnesses.Machine do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @adapters ~w(docker fly)a
  @statuses ~w(pending provisioning running degraded upgrading stopped destroying destroyed)a
  # Observed-reality axis (separate from `status`, which is operator
  # intent). `:ok` while the agent presence channel is healthy;
  # `:degraded` when meta says `gateway_ok: false` despite the channel
  # being up; `:unreachable` when presence shows `leave`; `:unknown`
  # for never-seen rows. See `docs/plans/agent-health.md → Data model`.
  @agent_statuses ~w(ok degraded unreachable unknown)a

  schema "machines" do
    field :adapter, Ecto.Enum, values: @adapters
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :external_id, :string
    # Adapter-output, runtime-agnostic URL string the mothership uses to
    # reach this Agent's runtime. e.g. "ws://127.0.0.1:18234" (dev) or
    # "ws://abc.vm.app.internal:18789" (Fly). The protocol spoken over
    # this URL depends on the runtime (agent.agent — vestige field name),
    # not the adapter.
    field :endpoint_url, :string
    field :last_healthy_at, :utc_datetime_usec

    # Cached runtime-health columns. Kept in sync by the agent presence
    # channel on join + update_meta. The sidebar reads these on cold
    # mount, before the first Phoenix.Presence diff lands. NULL until an
    # Agent has ever reported presence.
    field :last_agent_at, :utc_datetime_usec
    field :last_agent_status, Ecto.Enum, values: @agent_statuses
    field :last_agent_latency_ms, :integer
    field :consecutive_failures, :integer, default: 0

    belongs_to :harness, GBrain.Harnesses.Harness
    has_one :fly_detail, GBrain.Harnesses.MachineFlyDetail
    has_one :health, GBrain.Harnesses.Health

    timestamps(type: :utc_datetime_usec)
  end

  def adapters, do: @adapters
  def statuses, do: @statuses
  def agent_statuses, do: @agent_statuses

  @doc """
  Updates the cached agent-health columns. Used by the channel on join
  (status: :ok), on meta update (status derived from gateway_ok), and
  on leave (status: :unreachable, latency: nil).
  """
  def agent_health_changeset(%__MODULE__{} = machine, attrs) do
    machine
    |> cast(attrs, [
      :last_agent_at,
      :last_agent_status,
      :last_agent_latency_ms,
      :consecutive_failures
    ])
    |> validate_inclusion(:last_agent_status, @agent_statuses)
  end

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:harness_id, :adapter, :status, :external_id])
    |> validate_required([:harness_id, :adapter])
    |> validate_inclusion(:adapter, @adapters)
    |> validate_inclusion(:status, @statuses)
    |> unique_constraint(:harness_id)
    |> foreign_key_constraint(:harness_id)
  end

  def external_id_changeset(%__MODULE__{} = machine, external_id) do
    machine
    |> cast(%{external_id: external_id}, [:external_id])
  end

  def endpoint_url_changeset(%__MODULE__{} = machine, endpoint_url) do
    machine
    |> cast(%{endpoint_url: endpoint_url}, [:endpoint_url])
  end

  @allowed_transitions %{
    pending: [:provisioning, :destroying, :destroyed],
    provisioning: [:running, :degraded, :destroying, :destroyed],
    running: [:degraded, :upgrading, :stopped, :destroying, :destroyed],
    degraded: [:running, :upgrading, :stopped, :destroying, :destroyed],
    upgrading: [:running, :degraded, :destroying, :destroyed],
    stopped: [:running, :upgrading, :destroying, :destroyed],
    destroying: [:destroyed],
    destroyed: []
  }

  def transition_changeset(%__MODULE__{} = machine, target_status, attrs \\ %{}) do
    machine
    |> cast(attrs, [:last_healthy_at])
    |> put_change(:status, target_status)
    |> validate_transition(machine.status, target_status)
  end

  defp validate_transition(changeset, from, to) do
    cond do
      from == to ->
        changeset

      to in Map.get(@allowed_transitions, from, []) ->
        changeset

      true ->
        add_error(changeset, :status, "cannot transition from #{from} to #{to}")
    end
  end
end
