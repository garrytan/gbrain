defmodule GBrain.Repo.Migrations.CreateSessions do
  use Ecto.Migration

  # The sessions table backs server-side session storage — see
  # docs/identity-model.md.
  #
  # One row per signed-in instance. A user has many sessions (one per
  # device they're signed in on). A device-cookie may hold many
  # session ids (one per account on that browser). The cookie carries
  # the ids; this table carries the user binding + per-session
  # revocation + audit metadata.

  def change do
    create table(:sessions) do
      add :user_id, references(:users, on_delete: :delete_all), null: false
      add :user_agent, :text
      # The IP this session was *opened from*. Not updated on
      # subsequent activity — last_seen_at is "when," this is
      # "where the cookie was issued." Stored as a string (no inet
      # type — we don't query by IP).
      add :signed_in_from_ip, :string

      # Set on revoke. `WHERE revoked_at IS NULL` is the "still alive"
      # filter on every session-resolving read.
      add :revoked_at, :utc_datetime_usec

      # Bumped on each request from this session so the "your devices"
      # view can show "last active 5 minutes ago." Cheap because we
      # only update if it's been more than a minute since the last bump.
      add :last_seen_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create index(:sessions, [:user_id])

    # Partial index for "active sessions for user X" — the common query
    # path for the switcher + "your devices" + revoke-all-for-user.
    create index(:sessions, [:user_id],
             where: "revoked_at IS NULL",
             name: :sessions_user_id_active_index
           )
  end
end
