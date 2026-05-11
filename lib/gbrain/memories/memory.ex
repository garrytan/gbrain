defmodule GBrain.Memories.Memory do
  @moduledoc """
  A hosted gbrain instance — customer label "Brain". Owned by an org;
  paired 1:1 with a Stripe subscription (`Memories.Entitlement`) and a
  compute machine (via `machine_id` → `GBrain.Machines.Machine`).

  The `runtime` field exists for symmetry with `Harness.agent` so the
  same shape ("which software runs in the box") works on both sides.
  Today the only legal value is `:gbrain` (upstream
  github.com/garrytan/gbrain).

  `internal_client_id` / `internal_client_secret_enc` carry the OAuth
  `client_credentials` we mint on the upstream gbrain instance after
  first boot. Used by the mothership for every internal MCP call.
  Lives on the Memory (not the Machine) because pairing is a property
  of the upstream gbrain instance, which persists across container
  recreates as long as the volume sticks.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  @runtimes ~w(gbrain)a

  schema "memories" do
    field :name, :string
    field :runtime, Ecto.Enum, values: @runtimes, default: :gbrain

    field :internal_client_id, :string
    field :internal_client_secret_enc, GBrain.Encrypted.Binary

    field :inference_token_hash, :binary
    field :inference_token_enc, GBrain.Encrypted.Binary
    field :previous_inference_token_hash, :binary
    field :previous_inference_token_expires_at, :utc_datetime_usec

    belongs_to :org, GBrain.Orgs.Org
    has_one :entitlement, GBrain.Memories.Entitlement
    belongs_to :machine, GBrain.Machines.Machine

    timestamps(type: :utc_datetime_usec)
  end

  def runtimes, do: @runtimes

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:org_id, :name, :runtime])
    |> validate_required([:org_id, :name])
    |> validate_inclusion(:runtime, @runtimes)
    |> foreign_key_constraint(:org_id)
  end

  def update_changeset(%__MODULE__{} = memory, attrs) do
    memory
    |> cast(attrs, [:name])
    |> validate_required([:name])
  end

  @doc """
  Stamp the memory's `machine_id` after a `machines` row is created
  for it. Idempotent.
  """
  def attach_machine_changeset(%__MODULE__{} = memory, machine_id) when is_integer(machine_id) do
    memory
    |> cast(%{machine_id: machine_id}, [:machine_id])
    |> foreign_key_constraint(:machine_id)
  end

  @doc """
  Persist the OAuth client credentials minted on the upstream gbrain
  instance during first-boot pairing. Cloak-encrypts the secret on
  the way through `internal_client_secret_enc`.
  """
  def internal_client_changeset(%__MODULE__{} = memory, attrs) do
    memory
    |> cast(attrs, [:internal_client_id, :internal_client_secret_enc])
    |> validate_required([:internal_client_id, :internal_client_secret_enc])
  end
end
