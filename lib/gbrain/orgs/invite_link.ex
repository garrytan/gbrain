defmodule GBrain.Orgs.InviteLink do
  @moduledoc """
  An invite link an admin issued for an org. Anyone with the URL can
  follow it, sign in, and request membership while the link is active.

  Lifecycle: created → toggled disabled/active by an admin as needed.
  Setting `disabled_at` stops the token from admitting new requests;
  clearing it re-enables the same token. The `disabled_by_user_id`
  field records the most recent admin to flip it off — kept around even
  after a re-enable so the audit trail shows every off/on transition.

  No hard-delete by design — once issued, a link's row stays for the
  audit trail (who created it, who toggled it, when, what label it
  carried). A separate `expires_at` is the time-based off-switch so
  forgotten links eventually stop letting strangers in even if no
  admin remembered to disable them.
  """

  use Ecto.Schema
  import Ecto.Changeset

  @type t :: %__MODULE__{}

  schema "org_invite_links" do
    field :token, :string
    field :label, :string
    field :expires_at, :utc_datetime_usec
    field :disabled_at, :utc_datetime_usec
    # When set, visitors whose email's domain matches this string are
    # auto-approved on join (no admin review). NULL means standard
    # request-and-approve flow. Stored lowercase; comparison is exact.
    field :auto_approve_domain, :string

    belongs_to :org, GBrain.Orgs.Org
    belongs_to :created_by, GBrain.Accounts.User, foreign_key: :created_by_user_id
    belongs_to :disabled_by, GBrain.Accounts.User, foreign_key: :disabled_by_user_id

    timestamps(type: :utc_datetime_usec)
  end

  @domain_regex ~r/\A[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+\z/

  def create_changeset(attrs) do
    %__MODULE__{}
    |> cast(attrs, [
      :org_id,
      :token,
      :label,
      :expires_at,
      :created_by_user_id,
      :auto_approve_domain
    ])
    |> normalize_domain()
    |> validate_required([:org_id, :token, :created_by_user_id])
    |> validate_length(:label, max: 80)
    |> validate_domain()
    |> unique_constraint(:token)
    |> foreign_key_constraint(:org_id)
    |> foreign_key_constraint(:created_by_user_id)
  end

  # Empty / whitespace → NULL. Anything else → lowercased + trimmed.
  defp normalize_domain(changeset) do
    case get_change(changeset, :auto_approve_domain) do
      nil ->
        changeset

      value when is_binary(value) ->
        case value |> String.trim() |> String.downcase() do
          "" -> put_change(changeset, :auto_approve_domain, nil)
          normalized -> put_change(changeset, :auto_approve_domain, normalized)
        end

      _ ->
        changeset
    end
  end

  defp validate_domain(changeset) do
    case get_field(changeset, :auto_approve_domain) do
      nil ->
        changeset

      domain ->
        if Regex.match?(@domain_regex, domain) do
          changeset
        else
          add_error(
            changeset,
            :auto_approve_domain,
            "must look like a domain — e.g. acme.com"
          )
        end
    end
  end

  @doc """
  Edit an existing link's settings: label, approval-domain rule,
  and expiry. Lifecycle toggling (disable/re-enable) goes through
  `disable_changeset/3` instead, since it has its own audit fields.
  """
  def update_changeset(%__MODULE__{} = link, attrs) do
    link
    |> cast(attrs, [:label, :auto_approve_domain, :expires_at])
    |> normalize_domain()
    |> validate_length(:label, max: 80)
    |> validate_domain()
  end

  def disable_changeset(%__MODULE__{} = link, disabled_by_user_id, disabled_at) do
    link
    |> cast(%{disabled_at: disabled_at, disabled_by_user_id: disabled_by_user_id}, [
      :disabled_at,
      :disabled_by_user_id
    ])
    |> validate_required([:disabled_at])
  end

  @doc "True if the link is non-disabled and not past its expiry (if any)."
  @spec active?(t()) :: boolean()
  def active?(%__MODULE__{disabled_at: nil, expires_at: nil}), do: true

  def active?(%__MODULE__{disabled_at: nil, expires_at: %DateTime{} = exp}) do
    DateTime.compare(exp, DateTime.utc_now()) == :gt
  end

  def active?(%__MODULE__{}), do: false
end
