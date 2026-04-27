defmodule GBrain.Brains.Machine do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @adapters ~w(docker fly)a
  @statuses ~w(pending provisioning running degraded stopped destroyed)a

  schema "machines" do
    field :adapter, Ecto.Enum, values: @adapters
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :external_id, :string
    # Adapter-output, agent-agnostic URL string the mothership uses to
    # reach this brain's agent. e.g. "ws://127.0.0.1:18234" (dev) or
    # "ws://abc.vm.app.internal:18789" (Fly). The protocol spoken over
    # this URL depends on the agent (brain.agent), not the adapter.
    field :endpoint_url, :string
    field :last_healthy_at, :utc_datetime_usec

    belongs_to :brain, GBrain.Brains.Brain
    has_one :fly_detail, GBrain.Brains.MachineFlyDetail

    timestamps(type: :utc_datetime_usec)
  end

  def adapters, do: @adapters
  def statuses, do: @statuses

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:brain_id, :adapter, :status, :external_id])
    |> validate_required([:brain_id, :adapter])
    |> validate_inclusion(:adapter, @adapters)
    |> validate_inclusion(:status, @statuses)
    |> unique_constraint(:brain_id)
    |> foreign_key_constraint(:brain_id)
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
    pending: [:provisioning, :destroyed],
    provisioning: [:running, :degraded, :destroyed],
    running: [:degraded, :stopped, :destroyed],
    degraded: [:running, :stopped, :destroyed],
    stopped: [:running, :destroyed],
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
