defmodule GBrain.Repo.Migrations.CreateMemories do
  @moduledoc """
  First migration for `GBrain.Memories` — the hosted-gbrain product
  surface (customer label "Brain"). A Memory is a per-tenant gbrain
  instance running upstream `gbrain serve --http` in its own machine
  with a volume; mothership wraps it with auth, billing, and routing.

  Five tables, all owned by `GBrain.Memories`:

    * `memories` — the brain itself, owned by an org.
    * `memory_entitlements` — Stripe subscription pointer (1:1 with memory).
    * `memory_machines` — compute row (1:1 with memory at any moment),
      plus the OAuth client_id/secret we minted on the upstream gbrain
      instance for our own internal calls.
    * `memory_machine_fly_details` — Fly-specific machine metadata.
    * `memory_external_clients` — OAuth clients we minted for external
      agents (Claude Desktop, ChatGPT, third-party harnesses) to reach
      this memory through the mothership's `/brains/:id/mcp` proxy.

  No slugs — same convention as Harnesses: address by integer PK,
  derive the adapter-side name (container/volume/Fly machine) from
  `memory.id`.
  """
  use Ecto.Migration

  def change do
    create table(:memories) do
      add :org_id, references(:orgs, on_delete: :delete_all), null: false
      add :name, :string, null: false
      add :runtime, :string, null: false, default: "gbrain"

      timestamps(type: :utc_datetime_usec)
    end

    create index(:memories, [:org_id])

    create table(:memory_entitlements) do
      add :memory_id, references(:memories, on_delete: :delete_all), null: false
      add :stripe_subscription_id, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:memory_entitlements, [:memory_id])
    create unique_index(:memory_entitlements, [:stripe_subscription_id])

    create table(:memory_machines) do
      add :memory_id, references(:memories, on_delete: :delete_all), null: false
      add :adapter, :string, null: false
      add :status, :string, null: false, default: "pending"
      add :external_id, :string
      add :last_healthy_at, :utc_datetime_usec

      # OAuth client_credentials we minted on the upstream gbrain
      # instance after first boot. Used by the mothership for all
      # internal MCP calls (LiveView, harness plugin RPCs). Bootstrap
      # token is consumed and discarded — only this client_id/secret
      # pair survives. The secret is encrypted at rest (Cloak vault).
      add :internal_client_id, :string
      add :internal_client_secret_enc, :binary

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:memory_machines, [:memory_id])
    create index(:memory_machines, [:status])

    create table(:memory_machine_fly_details) do
      add :machine_id, references(:memory_machines, on_delete: :delete_all), null: false
      add :app_name, :string, null: false
      add :fly_machine_id, :string
      add :volume_id, :string
      add :fly_region, :string
      add :private_host, :string

      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:memory_machine_fly_details, [:machine_id])

    create unique_index(:memory_machine_fly_details, [:fly_machine_id],
             where: "fly_machine_id IS NOT NULL"
           )

    create table(:memory_external_clients) do
      add :memory_id, references(:memories, on_delete: :delete_all), null: false
      add :name, :string, null: false

      # SHA-256 of the bearer token we hand out. Caller presents the
      # raw token in `Authorization: Bearer …`; we hash + look up.
      # Raw token is only ever shown once (at creation).
      add :our_token_hash, :binary, null: false

      # Upstream gbrain client_credentials this external token unlocks.
      # The tenant never sees these — the proxy exchanges
      # client_credentials for a short-lived access token on every
      # request, then forwards. Secret is encrypted at rest.
      add :upstream_client_id, :string, null: false
      add :upstream_client_secret_enc, :binary, null: false

      add :revoked_at, :utc_datetime_usec
      add :last_used_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec)
    end

    create index(:memory_external_clients, [:memory_id])
    create unique_index(:memory_external_clients, [:our_token_hash])
  end
end
