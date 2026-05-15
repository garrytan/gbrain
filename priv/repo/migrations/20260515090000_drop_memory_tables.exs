defmodule GBrain.Repo.Migrations.DropMemoryTables do
  use Ecto.Migration

  # Brain-to-harness merge, Phase 6. The Memory product is gone — the
  # harness runs gbrain inside openclaw, full collapse. This migration
  # drops the tables that backed it.
  #
  # The DO-blocks below tolerate FK-cleanup on tables that may or may
  # not exist (`installs` and `chatgpt_grants` were reverted in
  # earlier work; some DBs have them, some don't). We only need to
  # drop the FK constraint into `memories` so the memories table can
  # go — we leave whatever table the constraint lived on alone.
  #
  # `harnesses.brain_memory_id` survives this migration as a dangling
  # column (no FK, no Elixir-side reader). Cleaning it up is a separate
  # one-line follow-up migration if/when it bothers anyone.

  def up do
    execute """
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'installs') THEN
        ALTER TABLE installs DROP CONSTRAINT IF EXISTS installs_memory_id_fkey;
      END IF;
    END$$;
    """

    execute """
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'chatgpt_grants') THEN
        ALTER TABLE chatgpt_grants DROP CONSTRAINT IF EXISTS chatgpt_grants_memory_id_fkey;
      END IF;
    END$$;
    """

    execute """
    DO $$
    BEGIN
      IF EXISTS (SELECT FROM information_schema.tables WHERE table_name = 'harnesses') THEN
        ALTER TABLE harnesses DROP CONSTRAINT IF EXISTS harnesses_brain_memory_id_fkey;
      END IF;
    END$$;
    """

    drop_if_exists table(:memory_external_clients)
    drop_if_exists table(:memory_entitlements)
    drop_if_exists table(:memories)
  end

  # Irreversible per CLAUDE.md → "Migrations must be reversible — or
  # explicitly marked irreversible". Recreating the tables here without
  # their data is worse than refusing — operators who run `down` get
  # empty schemas that wouldn't match any extant DB. If a rollback is
  # ever needed, restore from a PITR snapshot taken before the deploy
  # that landed this migration.
  def down do
    raise Ecto.MigrationError,
      message:
        "irreversible: dropped memories, memory_entitlements, memory_external_clients — " <>
          "the Memory product is gone for good. Restore from a pre-deploy PITR snapshot if " <>
          "you need the data back."
  end
end
