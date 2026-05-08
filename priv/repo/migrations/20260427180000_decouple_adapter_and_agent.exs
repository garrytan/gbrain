defmodule GBrain.Repo.Migrations.DecoupleAdapterAndAgent do
  use Ecto.Migration

  @moduledoc """
  Splits the brain runtime onto two orthogonal axes — adapter (compute
  substrate: docker/fly) and agent (software running inside: openclaw,
  future hermes). See `docs/architecture.md → Two axes` and
  `docs/plans/harness-control-channel.md`.

  Three changes:

    1. `brains.agent` — which agent the brain runs. Lives on the brain
       (not the machine) because the agent persists across machine
       recreates: same volume + new container = same agent.

    2. `machines.endpoint_url` — the URL string the mothership uses to
       reach the brain's agent. Adapter-output, agent-agnostic format
       (e.g. `ws://127.0.0.1:18234` in dev or
       `ws://abc.vm.app.internal:18789` on Fly).

    3. `openclaw_credentials` — per-agent auth state. Cloak-encrypted
       gateway token, keyed by brain_id. Per the rule in CLAUDE.md, no
       polymorphic `agent_credentials` table with a `:type` column —
       when hermes lands it gets `hermes_credentials` separately.
  """

  def change do
    # 1. brains.agent
    alter table(:brains) do
      add :agent, :string, null: false, default: "openclaw"
    end

    # Existing rows already inherit the default. Future rows can override
    # at the changeset level. Drop the default once we have a second
    # agent — the goal is "callers always specify which agent."

    # 2. machines.endpoint_url
    alter table(:machines) do
      add :endpoint_url, :string
    end

    # 3. openclaw_credentials
    create table(:openclaw_credentials) do
      add :brain_id, references(:brains, on_delete: :delete_all), null: false
      add :auth_token, :binary, null: false

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:openclaw_credentials, [:brain_id])
  end
end
