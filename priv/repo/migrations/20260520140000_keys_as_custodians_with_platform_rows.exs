defmodule GBrain.Repo.Migrations.KeysAsCustodiansWithPlatformRows do
  use Ecto.Migration

  # Per docs/plans/explicit-inference-attachments.md (custodian rewrite):
  # every brain's inference is described by an attachment row pointing
  # at a real key row. The key row's `custodian_org_id` tells us who
  # holds custody:
  #
  #   NULL → the platform holds it (gbrain pays; key bytes live in env)
  #   set  → that org holds it (customer key; bytes live in encrypted_key)
  #
  # Schema changes:
  #
  # 1. Rename `owner_org_id` → `custodian_org_id` on `anthropic_keys`
  #    and `openai_keys`. "Owner" was always slightly wrong — Anthropic
  #    owns the underlying credential; the org has custody of it.
  #
  # 2. Make `custodian_org_id`, `encrypted_key`, `key_hash`, `key_hint`
  #    nullable. The platform row has none of those — its key bytes
  #    live in env, not in the DB.
  #
  # 3. Drop the (owner_org_id, key_hash) unique constraint and recreate
  #    it as a partial index scoped to `custodian_org_id IS NOT NULL`
  #    so the platform row doesn't collide with the customer-key
  #    uniqueness rule.
  #
  # 4. Insert exactly one platform row per provider (a one-shot data
  #    step). After the migration, every fresh target has the platform
  #    rows in place — no separate seed step on a runbook.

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

    # Drop the old unique constraint (still named under the legacy
    # column) and recreate as a partial index that only applies to
    # customer rows. The platform row has NULL custodian_org_id +
    # NULL key_hash, so it's outside the constraint by construction.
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

    # At most one platform row per table — the custodian-IS-NULL row
    # is "the house"; multiple would be ambiguous. Postgres requires
    # at least one indexed column, so we index a constant expression
    # (always TRUE for the rows the WHERE clause selects).
    execute("""
    CREATE UNIQUE INDEX anthropic_keys_one_platform_row
    ON anthropic_keys ((TRUE)) WHERE custodian_org_id IS NULL
    """)

    execute("""
    CREATE UNIQUE INDEX openai_keys_one_platform_row
    ON openai_keys ((TRUE)) WHERE custodian_org_id IS NULL
    """)

    # Seed the platform rows. Empty encrypted_key + key_hash because
    # the actual key bytes live in env (`config :gbrain, anthropic_api_key: ...`).
    # The proxy detects `custodian_org_id IS NULL` and reads from env.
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
        "irreversible: rolling back this migration would orphan attachment FKs " <>
          "and lose the platform-row seed. Drop the dev DB and re-migrate up if " <>
          "you need to undo."
  end
end
