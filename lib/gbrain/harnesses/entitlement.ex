defmodule GBrain.Harnesses.Entitlement do
  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "harness_entitlements" do
    field :stripe_subscription_id, :string

    field :inference_shutoff_at, :utc_datetime_usec
    field :inference_shutoff_reason, :string

    # Per-cycle inference allowance (cents), stamped from the plan's
    # frontmatter (`priv/plans/<id>/plan.md` → `inference.allowance_cents`)
    # at checkout-success. Resets each billing cycle. Nullable for legacy
    # rows; readers fall back to the system-wide floor at
    # `:gbrain, :inference, :max_allowance_cents`. Per-entitlement admin
    # overrides write directly here.
    field :allowance_cents, :integer

    # When a comp / trial entitlement is supposed to expire. Set by
    # the promo-link redemption flow and by `mix gbrain.harness.provision
    # TRIAL_DAYS=N`. Nullable for regular paid entitlements.
    field :trial_ends_at, :utc_datetime_usec

    # Plan slug — points at `priv/plans/<plan_id>/plan.md`. Inference
    # semantics (threshold, key source, machine size, etc.) are read
    # from that plan file. Nullable for legacy rows that pre-date
    # this column; readers fall back to the system-wide floor when
    # nil.
    field :plan_id, :string

    # Runtime config snapshotted from the plan at entitlement-create
    # time. The entitlement is the source of truth for "what is this
    # brain entitled to" — `Machines.*` carries a cache of "what's
    # currently deployed." A diff between the two surfaces drift
    # (fleet upgrade pending). Nullable for legacy rows; readers fall
    # back to the plan file when nil. See
    # docs/plans/decouple-brain-config-from-plans.md.
    field :docker_image, :string
    field :fly_size, :string
    field :memory_mb, :integer
    field :volume_gb, :integer

    belongs_to :harness, GBrain.Harnesses.Harness

    timestamps(type: :utc_datetime_usec)
  end

  @runtime_fields ~w(docker_image fly_size memory_mb volume_gb)a

  def changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :harness_id,
      :stripe_subscription_id,
      :allowance_cents,
      :trial_ends_at,
      :plan_id
      | @runtime_fields
    ])
    |> validate_required([:harness_id])
    |> validate_number(:memory_mb, greater_than: 0)
    |> validate_number(:volume_gb, greater_than: 0)
    |> unique_constraint(:harness_id)
    |> unique_constraint(:stripe_subscription_id)
    |> foreign_key_constraint(:harness_id)
  end

  def update_changeset(%__MODULE__{} = entitlement, attrs) do
    entitlement
    |> cast(
      attrs,
      [:stripe_subscription_id, :allowance_cents, :trial_ends_at, :plan_id] ++ @runtime_fields
    )
    |> validate_number(:memory_mb, greater_than: 0)
    |> validate_number(:volume_gb, greater_than: 0)
    |> unique_constraint(:stripe_subscription_id)
  end
end
