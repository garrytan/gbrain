defmodule GBrain.Repo.Migrations.AddAutoApproveDomainToInviteLinks do
  use Ecto.Migration

  def change do
    alter table(:org_invite_links) do
      add :auto_approve_domain, :string
    end
  end
end
