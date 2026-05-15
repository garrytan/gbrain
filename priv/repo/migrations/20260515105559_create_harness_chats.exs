defmodule GBrain.Repo.Migrations.CreateHarnessChats do
  use Ecto.Migration

  # Multi-chat per harness. Every harness already has a single
  # implicit chat thread backed by openclaw session_id `brain-<id>`;
  # this migration makes that thread an explicit row, then lets new
  # threads be created against the same harness with arbitrary
  # session_ids.

  def up do
    create table(:harness_chats) do
      add :harness_id, references(:harnesses, on_delete: :delete_all), null: false
      add :name, :string
      add :openclaw_session_id, :string, null: false
      add :last_active_at, :utc_datetime, null: false

      timestamps()
    end

    create unique_index(:harness_chats, [:openclaw_session_id])
    create index(:harness_chats, [:harness_id])

    alter table(:openclaw_messages) do
      add :chat_id, references(:harness_chats, on_delete: :delete_all)
    end

    create index(:openclaw_messages, [:chat_id])

    flush()

    # Backfill: one "Main" chat per existing harness, pointing at the
    # legacy session_id. Any existing messages get linked to that chat.
    execute """
    INSERT INTO harness_chats (harness_id, name, openclaw_session_id, last_active_at, inserted_at, updated_at)
    SELECT id, 'Main', 'brain-' || id, NOW(), NOW(), NOW()
    FROM harnesses
    """

    execute """
    UPDATE openclaw_messages m
    SET chat_id = c.id
    FROM harness_chats c
    WHERE c.harness_id = m.harness_id
      AND m.chat_id IS NULL
    """

    # Going forward, every message belongs to a chat.
    execute "ALTER TABLE openclaw_messages ALTER COLUMN chat_id SET NOT NULL"
  end

  def down do
    alter table(:openclaw_messages) do
      remove :chat_id
    end

    drop table(:harness_chats)
  end
end
