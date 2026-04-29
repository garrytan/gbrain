defmodule GBrain.Repo.Migrations.InviteLinksReplaceInviteToken do
  use Ecto.Migration

  @moduledoc """
  Replaces the single rotatable token on `orgs` with a per-org table of
  invite links. An admin can create as many links as they want, label
  them, and disable individual ones — old links become audit rows
  rather than disappearing under a rotate. The chat URL shape
  (`/workspace/join/:token`) is unchanged; lookups now hit
  `org_invite_links` instead of `orgs.invite_token`.
  """

  def up do
    drop_if_exists unique_index(:orgs, [:invite_token], name: :orgs_invite_token_idx)

    alter table(:orgs) do
      remove :invite_token
      remove :invite_token_expires_at
    end

    create table(:org_invite_links) do
      add :org_id, references(:orgs, on_delete: :delete_all), null: false
      add :token, :string, null: false
      add :label, :string

      add :created_by_user_id, references(:users, on_delete: :nilify_all)

      # `disabled_at` is the audit-friendly off-switch — once a link
      # exists, it stays in the row count for "who created what when"
      # questions. Hard-delete is intentionally absent.
      add :disabled_at, :utc_datetime_usec
      add :disabled_by_user_id, references(:users, on_delete: :nilify_all)

      # Mirrors the prior 30-day TTL semantics, but per-link instead of
      # per-org. Null = no expiry.
      add :expires_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:org_invite_links, [:token])
    create index(:org_invite_links, [:org_id, :disabled_at])
  end

  def down do
    drop table(:org_invite_links)

    alter table(:orgs) do
      add :invite_token, :string
      add :invite_token_expires_at, :utc_datetime_usec
    end

    create unique_index(:orgs, [:invite_token],
             where: "invite_token IS NOT NULL",
             name: :orgs_invite_token_idx
           )
  end
end
