defmodule GStack.Tenants.Tenant do
  use Ecto.Schema
  import Ecto.Changeset

  @statuses ~w(pending provisioning ready_for_onboarding running degraded suspended past_due archived)a

  @type t :: %__MODULE__{}

  schema "tenants" do
    field :slug, :string
    field :status, Ecto.Enum, values: @statuses, default: :pending
    field :plan_id, :string
    field :region, :string
    field :ability, :string

    belongs_to :user, GStack.Accounts.User

    field :stripe_subscription_id, :string
    field :stripe_customer_id, :string

    field :machine_id, :string
    field :volume_id, :string
    field :host, :string
    field :port, :integer

    field :gbrain_ref, :string
    # Per-tenant bearer for calls to our /api/tenants/:slug/... endpoints.
    # Encrypted at rest via Cloak (auto-decrypts on read).
    field :mcp_token_encrypted, GStack.Encrypted.Binary

    field :connected_channels, :map, default: %{}

    field :last_healthy_at, :utc_datetime_usec
    field :last_active_at, :utc_datetime_usec
    field :suspended_at, :utc_datetime_usec

    timestamps(type: :utc_datetime_usec)
  end

  @slug_regex ~r/^[a-z0-9][a-z0-9-]{1,62}$/

  def statuses, do: @statuses

  @doc "Changeset for creating a brand-new tenant (no machine yet)."
  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [:slug, :plan_id, :region, :user_id, :ability, :stripe_subscription_id, :stripe_customer_id])
    |> validate_required([:slug])
    |> validate_format(:slug, @slug_regex,
      message: "must be lowercase alphanumeric with dashes, 2-63 chars"
    )
    |> unique_constraint(:slug)
    |> unique_constraint(:stripe_subscription_id)
  end

  @doc """
  Transition changeset. Only allows valid state moves and the fields
  relevant to each transition. Anything else is rejected.
  """
  def transition_changeset(%__MODULE__{} = tenant, target_status, attrs \\ %{}) do
    tenant
    |> cast(attrs, [
      :machine_id,
      :volume_id,
      :host,
      :port,
      :gbrain_ref,
      :mcp_token_encrypted,
      :connected_channels,
      :last_healthy_at,
      :last_active_at,
      :suspended_at
    ])
    |> put_change(:status, target_status)
    |> validate_transition(tenant.status, target_status)
  end

  @allowed %{
    pending: [:provisioning, :archived],
    provisioning: [:ready_for_onboarding, :degraded, :pending],
    ready_for_onboarding: [:running, :suspended, :archived],
    running: [:degraded, :suspended, :past_due, :archived],
    degraded: [:running, :suspended, :archived],
    suspended: [:running, :archived],
    past_due: [:running, :suspended, :archived],
    archived: []
  }

  defp validate_transition(changeset, from, to) do
    cond do
      from == to ->
        changeset

      to in Map.get(@allowed, from, []) ->
        changeset

      true ->
        add_error(changeset, :status, "cannot transition from #{from} to #{to}")
    end
  end
end
