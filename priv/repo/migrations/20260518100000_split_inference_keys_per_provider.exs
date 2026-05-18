defmodule GBrain.Repo.Migrations.SplitInferenceKeysPerProvider do
  use Ecto.Migration

  # Replace the polymorphic `inference_keys` table with per-provider
  # tables + per-provider harness↔key attachment tables.
  #
  # Before this migration:
  #   - `inference_keys` (one table, `provider` discriminator, key_source
  #     either "system" or "customer")
  #   - `inference_usage.inference_key_id` FK pointed at it
  #   - `inference_usage.(consumer_type, consumer_id)` polymorph
  #     for the tenant
  #
  # After:
  #   - `anthropic_keys` and `openai_keys` — customer-provided keys
  #     owned by an org. System keys live in env, not in the DB.
  #   - `harness_anthropic_keys` and `harness_openai_keys` — junction
  #     between a harness and the customer key it's using.
  #   - `inference_usage.harness_id` — real FK to the tenant.
  #   - `inference_usage.paid_by_org_id` — nullable FK; NULL means the
  #     system key paid (we eat the cost). Stamped at write time, so
  #     attribution doesn't drift if a customer adds/removes BYOK later.
  #
  # Backfill steps (in order):
  #   1. Create the four new tables.
  #   2. Copy customer rows from `inference_keys` to the right
  #      per-provider table, converting `owner_user_id` → `owner_org_id`
  #      via the orgs.payor_user_id chain.
  #   3. Auto-attach: for every migrated key, insert junction rows for
  #      every harness in its owning org. Matches the V1 product UX
  #      ("paste once, applies everywhere in your org").
  #   4. Add `harness_id` + `paid_by_org_id` to `inference_usage`,
  #      backfill from the old columns.
  #   5. Drop `inference_keys`, `inference_usage.inference_key_id`,
  #      `inference_usage.consumer_type`, `inference_usage.consumer_id`,
  #      `inference_usage.cost_cents`, `inference_usage.price_cents`.
  #      cost/price moved to read-time via Pricing — they were stamped
  #      to support a future markup that didn't ship and rotate poorly
  #      across pricing-version cutovers anyway.

  def up do
    # `digest()` for the key_hash dedup column comes from pgcrypto.
    execute("CREATE EXTENSION IF NOT EXISTS pgcrypto", "DROP EXTENSION IF EXISTS pgcrypto")

    create_provider_tables()
    create_junction_tables()
    migrate_customer_keys()
    auto_attach_to_harnesses()
    rewire_inference_usage()
    drop_old()
  end

  defp create_provider_tables do
    # anthropic_keys: customer-provided Anthropic API keys.
    create table(:anthropic_keys) do
      add :encrypted_key, :binary, null: false
      add :owner_org_id, references(:orgs, on_delete: :restrict), null: false
      add :added_by_user_id, references(:users, on_delete: :nilify_all)
      add :key_hint, :string, null: false
      add :label, :string
      add :key_hash, :binary, null: false

      add :deleted_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create index(:anthropic_keys, [:owner_org_id])

    # Dedupe: same key bytes can't be active twice in the same org.
    # Customer pastes the same key by accident, second attempt becomes
    # a no-op rather than two identical rows.
    create unique_index(:anthropic_keys, [:owner_org_id, :key_hash],
             where: "deleted_at IS NULL",
             name: :anthropic_keys_one_active_key_per_org
           )

    create table(:openai_keys) do
      add :encrypted_key, :binary, null: false
      add :owner_org_id, references(:orgs, on_delete: :restrict), null: false
      add :added_by_user_id, references(:users, on_delete: :nilify_all)
      add :key_hint, :string, null: false
      add :label, :string
      add :key_hash, :binary, null: false

      add :deleted_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    create index(:openai_keys, [:owner_org_id])

    create unique_index(:openai_keys, [:owner_org_id, :key_hash],
             where: "deleted_at IS NULL",
             name: :openai_keys_one_active_key_per_org
           )
  end

  defp create_junction_tables do
    # harness_anthropic_keys: which Anthropic key (if any) is attached
    # to which harness. harness_id is PK so at most one Anthropic key
    # per harness. The same key id can appear in many rows (one org
    # key attached to many harnesses).
    create table(:harness_anthropic_keys, primary_key: false) do
      add :harness_id, references(:harnesses, on_delete: :delete_all), primary_key: true
      add :anthropic_key_id, references(:anthropic_keys, on_delete: :restrict), null: false
      add :attached_by_user_id, references(:users, on_delete: :nilify_all)
      add :attached_at, :utc_datetime_usec, null: false, default: fragment("now()")
    end

    create index(:harness_anthropic_keys, [:anthropic_key_id])

    create table(:harness_openai_keys, primary_key: false) do
      add :harness_id, references(:harnesses, on_delete: :delete_all), primary_key: true
      add :openai_key_id, references(:openai_keys, on_delete: :restrict), null: false
      add :attached_by_user_id, references(:users, on_delete: :nilify_all)
      add :attached_at, :utc_datetime_usec, null: false, default: fragment("now()")
    end

    create index(:harness_openai_keys, [:openai_key_id])
  end

  defp migrate_customer_keys do
    # Hash the encrypted bytes for the dedupe index. Using the
    # ciphertext (not plaintext) — same plaintext re-pasted produces
    # a different ciphertext under Cloak's nonce, so duplicates in
    # practice come from genuine re-inserts which we want flagged.
    # For the backfill the existing rows are unique by construction.
    #
    # owner_user_id → owner_org_id: a customer key was logically
    # "owned by the user who pasted it." We resolve through
    # orgs.payor_user_id, which is the linkage the old proxy used
    # to find the right BYOK key for a harness.

    execute("""
    INSERT INTO anthropic_keys
      (encrypted_key, owner_org_id, added_by_user_id, key_hint, label, key_hash, deleted_at, inserted_at)
    SELECT
      ik.encrypted_key,
      o.id,
      ik.owner_user_id,
      ik.key_hint,
      ik.label,
      digest(ik.encrypted_key, 'sha256'),
      ik.deleted_at,
      ik.inserted_at
    FROM inference_keys ik
    JOIN orgs o ON o.payor_user_id = ik.owner_user_id
    WHERE ik.provider = 'anthropic'
      AND ik.key_source = 'customer'
    """)

    execute("""
    INSERT INTO openai_keys
      (encrypted_key, owner_org_id, added_by_user_id, key_hint, label, key_hash, deleted_at, inserted_at)
    SELECT
      ik.encrypted_key,
      o.id,
      ik.owner_user_id,
      ik.key_hint,
      ik.label,
      digest(ik.encrypted_key, 'sha256'),
      ik.deleted_at,
      ik.inserted_at
    FROM inference_keys ik
    JOIN orgs o ON o.payor_user_id = ik.owner_user_id
    WHERE ik.provider = 'openai'
      AND ik.key_source = 'customer'
    """)
  end

  defp auto_attach_to_harnesses do
    # V1 UX: a customer's BYOK key gets auto-attached to every harness
    # in their org. Backfill matches that — every active migrated key
    # attaches to every harness in its owning org.
    execute("""
    INSERT INTO harness_anthropic_keys (harness_id, anthropic_key_id, attached_by_user_id, attached_at)
    SELECT h.id, ak.id, ak.added_by_user_id, ak.inserted_at
    FROM anthropic_keys ak
    JOIN harnesses h ON h.org_id = ak.owner_org_id
    WHERE ak.deleted_at IS NULL
    """)

    execute("""
    INSERT INTO harness_openai_keys (harness_id, openai_key_id, attached_by_user_id, attached_at)
    SELECT h.id, ok.id, ok.added_by_user_id, ok.inserted_at
    FROM openai_keys ok
    JOIN harnesses h ON h.org_id = ok.owner_org_id
    WHERE ok.deleted_at IS NULL
    """)
  end

  defp rewire_inference_usage do
    # Add the new columns nullable, backfill, then SET NOT NULL on harness_id.
    alter table(:inference_usage) do
      add :harness_id, references(:harnesses, on_delete: :restrict)
      add :paid_by_org_id, references(:orgs, on_delete: :restrict)
    end

    create index(:inference_usage, [:harness_id])
    create index(:inference_usage, [:paid_by_org_id])

    # Clean up orphan rows first. The old polymorphic
    # (consumer_type, consumer_id) shape had no FK, so deleting a
    # harness left dangling usage rows pointing at it. The new
    # `harness_id` FK rejects those, so we drop them — they're
    # un-attributable audit history with no recoverable owner.
    execute("""
    DELETE FROM inference_usage
    WHERE consumer_type = 'harness'
      AND NOT EXISTS (
        SELECT 1 FROM harnesses h WHERE h.id = inference_usage.consumer_id
      )
    """)

    # harness_id: copy from old consumer_id where consumer_type='harness'.
    # There is no other consumer_type in production today, so this is
    # a total backfill of what remains after orphan cleanup.
    execute("""
    UPDATE inference_usage
    SET harness_id = consumer_id
    WHERE consumer_type = 'harness'
    """)

    # If anything's left without a harness_id we have a bug — fail loud.
    execute("""
    DO $$
    DECLARE
      orphan_count INT;
    BEGIN
      SELECT COUNT(*) INTO orphan_count
      FROM inference_usage WHERE harness_id IS NULL;
      IF orphan_count > 0 THEN
        RAISE EXCEPTION
          'inference_usage backfill incomplete: % rows without harness_id', orphan_count;
      END IF;
    END $$
    """)

    # paid_by_org_id: NULL for system rows, harness.org_id for customer rows.
    # Derived from the old inference_keys.key_source for each usage row.
    execute("""
    UPDATE inference_usage u
    SET paid_by_org_id = h.org_id
    FROM inference_keys ik, harnesses h
    WHERE u.inference_key_id = ik.id
      AND ik.key_source = 'customer'
      AND h.id = u.harness_id
    """)

    alter table(:inference_usage) do
      modify :harness_id, :bigint, null: false
    end
  end

  defp drop_old do
    # Old indexes that referenced columns we're about to drop.
    drop index(:inference_usage, [:inference_key_id])

    drop index(:inference_usage, [:consumer_type, :consumer_id, :inserted_at])

    drop_if_exists(
      unique_index(:inference_usage, [:consumer_type, :consumer_id, :idempotency_key],
        name: :inference_usage_idempotency_unique
      )
    )

    alter table(:inference_usage) do
      remove :consumer_type
      remove :consumer_id
      remove :inference_key_id
      remove :cost_cents
      remove :price_cents
    end

    # Rebuilt indexes keyed on harness_id.
    create index(:inference_usage, [:harness_id, :inserted_at])

    create unique_index(:inference_usage, [:harness_id, :idempotency_key],
             where: "idempotency_key IS NOT NULL",
             name: :inference_usage_idempotency_unique
           )

    drop table(:inference_keys)
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: inference_keys split into per-provider tables + " <>
          "inference_usage rewired to harness_id/paid_by_org_id. " <>
          "Rollback would orphan attribution; restore from snapshot if needed."
  end
end
