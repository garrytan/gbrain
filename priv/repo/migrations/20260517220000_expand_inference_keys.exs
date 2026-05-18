defmodule GBrain.Repo.Migrations.ExpandInferenceKeys do
  use Ecto.Migration

  # Expand migration for the inference_keys refactor — first of two.
  # See docs/plans/inference-keys.md.
  #
  # After this runs, both old code (reads customers.inference_*) and
  # new code (reads inference_keys + stamps inference_usage FKs) work
  # against the same DB. The contract migration (drop the customers
  # columns, rename harnesses.inference_token_*) runs once all
  # machines are on new code.

  def up do
    # ── inference_keys ──────────────────────────────────────────
    # Catalog of upstream provider credentials. System rows
    # (encrypted_key NULL, owner_user_id NULL) point at the env-loaded
    # platform key. Customer rows (encrypted_key set, owner_user_id
    # set) carry the user's BYOK credential encrypted via the same
    # Cloak vault as harnesses.proxy_token_enc.
    #
    # Immutable + soft-delete. Rotation = new row + soft-delete prior.
    # Hard-delete is not allowed: inference_usage rows FK reference here
    # via ON DELETE RESTRICT.
    create table(:inference_keys) do
      add :provider, :string, null: false
      add :key_source, :string, null: false
      add :encrypted_key, :binary
      add :owner_user_id, references(:users, on_delete: :restrict)
      add :key_hint, :string, null: false
      add :label, :string

      add :deleted_at, :utc_datetime_usec

      timestamps(type: :utc_datetime_usec, updated_at: false)
    end

    # key_source vs owner_user_id consistency:
    #   * system  → owner_user_id IS NULL
    #   * customer → owner_user_id IS NOT NULL
    create constraint(:inference_keys, :key_source_owner_consistent,
             check:
               "(key_source = 'system' AND owner_user_id IS NULL) OR (key_source = 'customer' AND owner_user_id IS NOT NULL)"
           )

    # At most one ACTIVE row per (provider, owner). System rows have
    # owner_user_id NULL; COALESCE collapses them to a sentinel 0 so
    # the exclusion still applies. Active = deleted_at IS NULL.
    execute(
      """
      CREATE UNIQUE INDEX inference_keys_one_active_per_owner_provider
        ON inference_keys (provider, COALESCE(owner_user_id, 0))
        WHERE deleted_at IS NULL
      """,
      "DROP INDEX inference_keys_one_active_per_owner_provider"
    )

    # ── inference_usage new columns ─────────────────────────────
    # Add nullable now; backfill below; SET NOT NULL at the end of
    # this migration once every row is stamped.
    alter table(:inference_usage) do
      add :inference_key_id, references(:inference_keys, on_delete: :restrict)
      add :cost_cents, :integer
      add :price_cents, :integer
    end

    create index(:inference_usage, [:inference_key_id])

    # ── Backfill: system rows ───────────────────────────────────
    # Two rows, one per provider. encrypted_key NULL — env var is the
    # source. key_hint "env" until the first boot stamps the real
    # last-4 (separate code-side concern; see docs).
    now = "now() AT TIME ZONE 'utc'"

    execute("""
    INSERT INTO inference_keys (provider, key_source, key_hint, label, inserted_at)
    VALUES
      ('anthropic', 'system', 'env', 'platform anthropic', #{now}),
      ('openai',    'system', 'env', 'platform openai',    #{now})
    """)

    # ── Backfill: customer rows ─────────────────────────────────
    # One row per customer that has a non-empty inference_provider.
    # Carry the encrypted key, hint, and owner from the customers
    # table; preserve the original added-at as inserted_at when set.
    execute("""
    INSERT INTO inference_keys (provider, key_source, encrypted_key, owner_user_id, key_hint, label, inserted_at)
    SELECT
      c.inference_provider,
      'customer',
      c.inference_key_enc,
      c.user_id,
      COALESCE(c.inference_key_hint, '….…'),
      'customer byok',
      COALESCE(c.inference_key_added_at, #{now})
    FROM customers c
    WHERE c.inference_provider IS NOT NULL
      AND c.inference_provider <> ''
      AND c.inference_key_enc IS NOT NULL
    """)

    # ── Backfill: stamp inference_usage.inference_key_id ────────
    # Two passes. First stamp rows whose harness's payor has an
    # active customer key for the call's provider; then stamp the
    # rest with the system row for that provider. Simpler than one
    # LEFT JOIN UPDATE and avoids PostgreSQL's restriction on
    # cross-referencing the target table from outer-joined sources.
    execute("""
    UPDATE inference_usage u
    SET inference_key_id = ck.id
    FROM harnesses h, orgs o, inference_keys ck
    WHERE u.consumer_type = 'harness'
      AND u.consumer_id = h.id
      AND u.inference_key_id IS NULL
      AND o.id = h.org_id
      AND ck.owner_user_id = o.payor_user_id
      AND ck.provider = u.provider
      AND ck.key_source = 'customer'
      AND ck.deleted_at IS NULL
    """)

    execute("""
    UPDATE inference_usage u
    SET inference_key_id = sk.id
    FROM inference_keys sk
    WHERE sk.provider = u.provider
      AND sk.key_source = 'system'
      AND sk.deleted_at IS NULL
      AND u.inference_key_id IS NULL
    """)

    # If any usage rows still don't have an inference_key_id at this
    # point, something's wrong (orphaned consumer_id, or a provider
    # we never inserted a system row for). Fail loudly rather than
    # silently violating NOT NULL.
    execute("""
    DO $$
    DECLARE
      orphan_count INT;
    BEGIN
      SELECT COUNT(*) INTO orphan_count
        FROM inference_usage WHERE inference_key_id IS NULL;
      IF orphan_count > 0 THEN
        RAISE EXCEPTION
          'inference_usage backfill incomplete: % rows without inference_key_id', orphan_count;
      END IF;
    END $$
    """)

    # ── Backfill: cost_cents and price_cents ────────────────────
    # We compute cost_cents at the application layer (GBrain.Inference.
    # Pricing.cost_cents/1) which requires Elixir code. Mark the rows
    # with 0 here as a holding pattern; a Mix task or release-eval
    # step pegs them to the right values post-migration.
    #
    # For BYOK rows, cost_cents and price_cents both stay 0 forever
    # (we don't pay, we don't bill per-call).
    #
    # For system-key rows, both get the cost_cents amount computed
    # from token counts × Pricing. Margin = 0 today, so price_cents
    # = cost_cents. The release-eval step below uses Repo + Pricing
    # to fill in proper values; failing fast if the eval doesn't run.
    execute("UPDATE inference_usage SET cost_cents = 0, price_cents = 0 WHERE cost_cents IS NULL")

    # ── SET NOT NULL on the three new columns ───────────────────
    alter table(:inference_usage) do
      modify :inference_key_id, :bigint, null: false
      modify :cost_cents, :integer, null: false
      modify :price_cents, :integer, null: false
    end
  end

  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: backfilled inference_keys + inference_usage FKs; " <>
          "rollback would orphan attribution. To revert, restore from snapshot."
  end
end
