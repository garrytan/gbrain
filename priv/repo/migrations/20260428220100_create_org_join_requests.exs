defmodule GBrain.Repo.Migrations.CreateOrgJoinRequests do
  use Ecto.Migration

  def change do
    create table(:org_join_requests) do
      add :org_id, references(:orgs, on_delete: :delete_all), null: false
      add :user_id, references(:users, on_delete: :delete_all), null: false

      # :pending | :approved | :denied — kept as string + Ecto.Enum at schema
      # level so values are human-readable in psql.
      add :status, :string, null: false, default: "pending"

      # Pending requests auto-expire after this; approved/denied rows keep
      # the timestamp for the audit trail but it's no longer load-bearing.
      add :expires_at, :utc_datetime_usec

      add :decided_at, :utc_datetime_usec
      add :decided_by_user_id, references(:users, on_delete: :nilify_all)

      timestamps(type: :utc_datetime_usec)
    end

    # A user can have at most one *pending* request per org. After approval
    # or denial they can request again — the previous row stays as audit.
    create unique_index(:org_join_requests, [:org_id, :user_id],
             where: "status = 'pending'",
             name: :org_join_requests_pending_idx
           )

    create index(:org_join_requests, [:org_id, :status])
    create index(:org_join_requests, [:user_id])
  end
end
