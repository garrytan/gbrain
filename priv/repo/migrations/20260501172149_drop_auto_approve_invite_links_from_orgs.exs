defmodule GBrain.Repo.Migrations.DropAutoApproveInviteLinksFromOrgs do
  use Ecto.Migration

  def up do
    alter table(:orgs) do
      remove :auto_approve_invite_links
    end
  end

  def down do
    alter table(:orgs) do
      add :auto_approve_invite_links, :boolean, null: false, default: false
    end
  end
end
