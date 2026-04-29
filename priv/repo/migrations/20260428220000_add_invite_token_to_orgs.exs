defmodule GBrain.Repo.Migrations.AddInviteTokenToOrgs do
  use Ecto.Migration

  def change do
    alter table(:orgs) do
      add :invite_token, :string
      add :invite_token_expires_at, :utc_datetime_usec
    end

    # Partial unique: only enforce uniqueness when a token is set, so orgs
    # without a generated link don't collide on NULL.
    create unique_index(:orgs, [:invite_token],
             where: "invite_token IS NOT NULL",
             name: :orgs_invite_token_idx
           )
  end
end
