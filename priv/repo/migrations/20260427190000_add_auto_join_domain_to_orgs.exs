defmodule GBrain.Repo.Migrations.AddAutoJoinDomainToOrgs do
  use Ecto.Migration

  def change do
    alter table(:orgs) do
      add :auto_join_domain, :string
    end

    # Partial unique index: only enforce uniqueness for non-NULL values, so
    # personal-style orgs (no domain) can co-exist freely.
    create unique_index(:orgs, [:auto_join_domain],
             where: "auto_join_domain IS NOT NULL",
             name: :orgs_auto_join_domain_idx
           )
  end
end
