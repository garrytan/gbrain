defmodule GBrain.Repo.Migrations.RenameBrainsToHarnesses do
  @moduledoc """
  Phase 1 of the Brain → Harness rename. Renames the `brains` and
  `brain_entitlements` tables to `harnesses` and `harness_entitlements`,
  renames every `brain_id` foreign-key column to `harness_id`, and
  renames the dependent indexes, FK constraints, primary-key indexes,
  and sequences so the catalog matches the new shape end-to-end.

  No data is moved or transformed. Reversible by construction —
  `down/0` is the inverse of `up/0`.

  Background: the hosted unit (machine + volume + org-owned, billable)
  was schematized as `brains` since the initial replace-tenants
  migration. We're moving it to `harnesses` to free up `Brain` (in our
  codebase: `GBrain.Memory`) for the gbrain knowledge layer running
  inside a Harness. See CLAUDE.md → Terminology.
  """
  use Ecto.Migration

  def up do
    # Rename FK columns first (still on the old-named tables; rename
    # works either before or after the table rename, but doing it
    # before keeps the table-rename step cleanly atomic).
    rename table(:brain_entitlements), :brain_id, to: :harness_id
    rename table(:machines), :brain_id, to: :harness_id
    rename table(:openclaw_credentials), :brain_id, to: :harness_id
    rename table(:openclaw_messages), :brain_id, to: :harness_id

    # Rename tables.
    rename table(:brains), to: table(:harnesses)
    rename table(:brain_entitlements), to: table(:harness_entitlements)

    # Rename FK constraints (auto-named `<from_table>_<from_col>_fkey`).
    execute "ALTER TABLE harnesses RENAME CONSTRAINT brains_org_id_fkey TO harnesses_org_id_fkey"

    execute "ALTER TABLE harness_entitlements RENAME CONSTRAINT brain_entitlements_brain_id_fkey TO harness_entitlements_harness_id_fkey"

    execute "ALTER TABLE machines RENAME CONSTRAINT machines_brain_id_fkey TO machines_harness_id_fkey"

    execute "ALTER TABLE openclaw_credentials RENAME CONSTRAINT openclaw_credentials_brain_id_fkey TO openclaw_credentials_harness_id_fkey"

    execute "ALTER TABLE openclaw_messages RENAME CONSTRAINT openclaw_messages_brain_id_fkey TO openclaw_messages_harness_id_fkey"

    # Rename indexes (auto-named `<table>_<col>_index`).
    execute "ALTER INDEX brain_entitlements_brain_id_index RENAME TO harness_entitlements_harness_id_index"

    execute "ALTER INDEX brain_entitlements_stripe_subscription_id_index RENAME TO harness_entitlements_stripe_subscription_id_index"

    execute "ALTER INDEX machines_brain_id_index RENAME TO machines_harness_id_index"

    execute "ALTER INDEX openclaw_credentials_brain_id_index RENAME TO openclaw_credentials_harness_id_index"

    execute "ALTER INDEX openclaw_messages_brain_id_inserted_at_index RENAME TO openclaw_messages_harness_id_inserted_at_index"

    # Rename PK indexes (Postgres names them `<table>_pkey`; renaming
    # the table does not auto-rename the index).
    execute "ALTER INDEX brains_pkey RENAME TO harnesses_pkey"
    execute "ALTER INDEX brain_entitlements_pkey RENAME TO harness_entitlements_pkey"

    # Rename sequences (auto-created for bigserial PKs as `<table>_id_seq`).
    execute "ALTER SEQUENCE brains_id_seq RENAME TO harnesses_id_seq"
    execute "ALTER SEQUENCE brain_entitlements_id_seq RENAME TO harness_entitlements_id_seq"
  end

  def down do
    execute "ALTER SEQUENCE harness_entitlements_id_seq RENAME TO brain_entitlements_id_seq"
    execute "ALTER SEQUENCE harnesses_id_seq RENAME TO brains_id_seq"

    execute "ALTER INDEX harness_entitlements_pkey RENAME TO brain_entitlements_pkey"
    execute "ALTER INDEX harnesses_pkey RENAME TO brains_pkey"

    execute "ALTER INDEX harness_entitlements_harness_id_index RENAME TO brain_entitlements_brain_id_index"

    execute "ALTER INDEX harness_entitlements_stripe_subscription_id_index RENAME TO brain_entitlements_stripe_subscription_id_index"

    execute "ALTER INDEX machines_harness_id_index RENAME TO machines_brain_id_index"

    execute "ALTER INDEX openclaw_credentials_harness_id_index RENAME TO openclaw_credentials_brain_id_index"

    execute "ALTER INDEX openclaw_messages_harness_id_inserted_at_index RENAME TO openclaw_messages_brain_id_inserted_at_index"

    execute "ALTER TABLE openclaw_messages RENAME CONSTRAINT openclaw_messages_harness_id_fkey TO openclaw_messages_brain_id_fkey"

    execute "ALTER TABLE openclaw_credentials RENAME CONSTRAINT openclaw_credentials_harness_id_fkey TO openclaw_credentials_brain_id_fkey"

    execute "ALTER TABLE machines RENAME CONSTRAINT machines_harness_id_fkey TO machines_brain_id_fkey"

    execute "ALTER TABLE harness_entitlements RENAME CONSTRAINT harness_entitlements_harness_id_fkey TO brain_entitlements_brain_id_fkey"

    execute "ALTER TABLE harnesses RENAME CONSTRAINT harnesses_org_id_fkey TO brains_org_id_fkey"

    rename table(:harness_entitlements), to: table(:brain_entitlements)
    rename table(:harnesses), to: table(:brains)

    rename table(:openclaw_messages), :harness_id, to: :brain_id
    rename table(:openclaw_credentials), :harness_id, to: :brain_id
    rename table(:machines), :harness_id, to: :brain_id
    rename table(:brain_entitlements), :harness_id, to: :brain_id
  end
end
