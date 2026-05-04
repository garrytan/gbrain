defmodule GBrain.Repo.Migrations.CreateWaitlistEntries do
  use Ecto.Migration

  @moduledoc """
  One row per signed-in user; the gate the waitlist plug consults to
  decide "approved → through" vs "pending → redirect to status."

  Pre-launch every newly-OAuth'd user gets a `:pending` row inserted
  by the OAuth callback. Admin moves them to `:approved` to grant
  access. Post-launch, the table outlives the launch event and is
  reused by capacity-throttle logic when we hit provisioning caps.

  No `email` column — `users.email` is the source of truth; one
  waitlist_entry per user is enforced by the unique index on user_id.
  """

  def change do
    create table(:waitlist_entries) do
      add :user_id, references(:users, on_delete: :delete_all), null: false
      add :status, :string, null: false, default: "pending"
      add :source, :string, null: false
      add :approved_at, :utc_datetime_usec
      add :approved_by_id, references(:users, on_delete: :nilify_all)
      add :notified_at, :utc_datetime_usec
      add :notes, :text

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:waitlist_entries, [:user_id])
    create index(:waitlist_entries, [:status])
  end
end
