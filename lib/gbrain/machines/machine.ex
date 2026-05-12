defmodule GBrain.Machines.Machine do
  @moduledoc """
  Compute backing a Harness or a Memory: a Docker container in dev,
  a Fly Machine in staging/prod. One global `machines` table — the
  application that wants to run on the machine carries a
  `machine_id` foreign key (Harness, Memory, or some future kind).

  The schema is pure infra: adapter, status, external_id, endpoint_url,
  last_healthy_at. App-specific concerns (OAuth pairing for Memory,
  agent runtime selection for Harness) live on the application row,
  not here.

  Companions still keyed off `machine_id`:

    * `machine_fly_details` — Fly-specific metadata (1:1)
    * `machine_health` — current observed health (1:1)
    * `machine_transitions` — append-only lifecycle history
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @adapters ~w(docker fly)a
  @statuses ~w(pending provisioning running degraded upgrading stopped destroying destroyed)a

  schema "machines" do
    field :adapter, Ecto.Enum, values: @adapters
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :external_id, :string
    field :endpoint_url, :string
    field :image_ref, :string
    field :last_healthy_at, :utc_datetime_usec

    has_one :fly_detail, GBrain.Machines.FlyDetail, foreign_key: :machine_id
    has_one :health, GBrain.Machines.Health, foreign_key: :machine_id
    has_many :transitions, GBrain.Machines.Transition, foreign_key: :machine_id

    timestamps(type: :utc_datetime_usec)
  end

  def adapters, do: @adapters
  def statuses, do: @statuses

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:adapter, :status, :external_id])
    |> validate_required([:adapter])
    |> validate_inclusion(:adapter, @adapters)
    |> validate_inclusion(:status, @statuses)
  end

  def external_id_changeset(%__MODULE__{} = machine, external_id) do
    machine
    |> cast(%{external_id: external_id}, [:external_id])
  end

  def endpoint_url_changeset(%__MODULE__{} = machine, endpoint_url) do
    machine
    |> cast(%{endpoint_url: endpoint_url}, [:endpoint_url])
  end

  def image_ref_changeset(%__MODULE__{} = machine, image_ref)
      when is_binary(image_ref) or is_nil(image_ref) do
    machine
    |> cast(%{image_ref: image_ref}, [:image_ref])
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
