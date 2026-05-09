defmodule GBrain.Harnesses.Machine do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @adapters ~w(docker fly)a
  @statuses ~w(pending provisioning running degraded upgrading stopped destroying destroyed)a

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

    belongs_to :harness, GBrain.Harnesses.Harness
    has_one :fly_detail, GBrain.Harnesses.MachineFlyDetail
    has_one :health, GBrain.Harnesses.Health

    timestamps(type: :utc_datetime_usec)
  end

  def adapters, do: @adapters
  def statuses, do: @statuses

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
