defmodule GBrain.Repo.Migrations.KeysAsCustodiansWithPlatformRows do
  use Ecto.Migration

  # Per docs/plans/explicit-inference-attachments.md: every brain's
  # inference is described by an attachment row pointing at a real
  # key row. The key row's `custodian_org_id` tells us who holds
  # custody:
  #
  #   NULL → the platform holds it (gbrain pays; key bytes live in env)
  #   set  → that org holds it (customer key; bytes in encrypted_key)
  #
  # Schema changes:
  #
  # 1. Rename `owner_org_id` → `custodian_org_id` on `anthropic_keys`
  #    and `openai_keys`.
  #
  # 2. Make `custodian_org_id`, `encrypted_key`, `key_hash`, `key_hint`
  #    nullable. The platform row has none of those — its bytes live
  #    in env.
  #
  # 3. Drop the (owner_org_id, key_hash) unique constraint and
  #    recreate it as a partial index scoped to
  #    `custodian_org_id IS NOT NULL`.
  #
  # 4. Add a partial unique index enforcing at most one platform row
  #    per provider.
  #
  # 5. Seed exactly one platform row per provider.
  #
  # ## Deploy window
  #
  # The release_command runs this BEFORE the new code rolls out, so
  # for ~30-60s during a Fly rolling deploy the old container is
  # serving requests against the new schema. Old code queries
  # `owner_org_id` and fails — every customer-keyed inference call
  # returns a 5xx until the new VM takes over.
  #
  # This is acceptable: customers' clients retry, the new container
  # finishes its boot, and everything normalizes on its own. The
  # explicit tradeoff vs an expand/contract two-PR rename.

  def up do
    alter table(:anthropic_keys) do
      modify :owner_org_id, :integer, null: true
      modify :encrypted_key, :binary, null: true
      modify :key_hash, :binary, null: true
      modify :key_hint, :string, null: true
    end

    alter table(:openai_keys) do
      modify :owner_org_id, :integer, null: true
      modify :encrypted_key, :binary, null: true
      modify :key_hash, :binary, null: true
      modify :key_hint, :string, null: true
    end

    rename(table(:anthropic_keys), :owner_org_id, to: :custodian_org_id)
    rename(table(:openai_keys), :owner_org_id, to: :custodian_org_id)

    drop_if_exists index(:anthropic_keys, [:owner_org_id, :key_hash],
                     name: :anthropic_keys_one_active_key_per_org
                   )

    drop_if_exists index(:openai_keys, [:owner_org_id, :key_hash],
                     name: :openai_keys_one_active_key_per_org
                   )

    create unique_index(:anthropic_keys, [:custodian_org_id, :key_hash],
             name: :anthropic_keys_one_active_key_per_org,
             where: "custodian_org_id IS NOT NULL"
           )

    create unique_index(:openai_keys, [:custodian_org_id, :key_hash],
             name: :openai_keys_one_active_key_per_org,
             where: "custodian_org_id IS NOT NULL"
           )

    # At most one platform row per provider. Postgres requires at
    # least one indexed column, so we index a constant expression
    # (always TRUE for the rows the WHERE clause selects).
    execute("""
    CREATE UNIQUE INDEX anthropic_keys_one_platform_row
    ON anthropic_keys ((TRUE)) WHERE custodian_org_id IS NULL
    """)

    execute("""
    CREATE UNIQUE INDEX openai_keys_one_platform_row
    ON openai_keys ((TRUE)) WHERE custodian_org_id IS NULL
    """)

    # Seed the platform rows. Empty bytes — the actual key lives in
    # env (`config :gbrain, anthropic_api_key: ...`).
    execute("""
    INSERT INTO anthropic_keys (label, inserted_at)
    VALUES ('platform · anthropic', now())
    """)

    execute("""
    INSERT INTO openai_keys (label, inserted_at)
    VALUES ('platform · openai', now())
    """)
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: rolling back would orphan attachment FKs and lose the seeded " <>
          "platform rows. Drop the dev DB and re-migrate up if you need to undo."
  end
end
