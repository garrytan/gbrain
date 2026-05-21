defmodule GBrain.Repo.Migrations.CreateBrainTimeline do
  use Ecto.Migration

  # Brain timeline — delegated-types schema. See
  # docs/decisions/0001-brain-timeline-model.md for the why.
  #
  # `timeline_events` is the shell: identity + position on the brain's
  # timeline. Each row's body lives in a per-type table chosen by
  # `event_type` (`timeline_text_messages`, `timeline_approvals`,
  # `timeline_credit_alerts`, `timeline_agent_lifecycles`). `body_id`
  # on the shell points at the row in that table.
  #
  # There's no DB-level FK on `body_id` because the target table
  # varies by `event_type`. Same trade as Rails' delegated_type. The
  # invariant ("exactly one body per event of the matching type") is
  # enforced by application code (`GBrain.Timeline.*`), not Postgres.
  #
  # This migration is additive: it does NOT touch `openclaw_messages`
  # / `openclaw_chats`. Backfill + cutover are separate commits;
  # dropping the old tables is a follow-up irreversible migration
  # after a stable window.

  def up do
    create table(:timeline_events) do
      add :harness_id, references(:harnesses, on_delete: :delete_all), null: false
      add :actor_user_id, references(:users, on_delete: :nilify_all), null: true

      add :actor_kind, :string, null: false
      add :event_type, :string, null: false
      add :thread_id, :string, null: true

      add :parent_event_id, references(:timeline_events, on_delete: :nilify_all), null: true
      add :body_id, :bigint, null: false

      add :occurred_at, :utc_datetime_usec, null: false
      add :edited_at, :utc_datetime_usec, null: true
      add :deleted_at, :utc_datetime_usec, null: true

      timestamps(type: :utc_datetime_usec)
    end

    create index(:timeline_events, [:harness_id, :occurred_at])
    create index(:timeline_events, [:thread_id, :occurred_at])
    create index(:timeline_events, [:parent_event_id])

    # ── Bodies ─────────────────────────────────────────────────────

    create table(:timeline_text_messages) do
      add :content, :text, null: false
      add :streaming, :boolean, null: false, default: false
      timestamps(type: :utc_datetime_usec)
    end

    # Find in-flight assistant streams quickly without scanning the
    # whole body table.
    create index(:timeline_text_messages, [:streaming], where: "streaming = true")

    create table(:timeline_approvals) do
      # The agent-side handle that ties this approval to the pending
      # tool call in claw. Unique so resolve_action/3 lookups are
      # single-row.
      add :action_id, :string, null: false
      add :prompt, :text, null: false
      add :state, :string, null: false, default: "pending"
      add :resolved_by_user_id, references(:users, on_delete: :nilify_all), null: true
      add :resolved_at, :utc_datetime_usec, null: true
      add :expires_at, :utc_datetime_usec, null: false
      timestamps(type: :utc_datetime_usec)
    end

    create unique_index(:timeline_approvals, [:action_id])

    create table(:timeline_credit_alerts) do
      add :level, :string, null: false
      # Frozen snapshot of the brain's balance when the alert fired
      # (currency units chosen by the billing context — cents today).
      add :credit_balance_at_event, :integer, null: true
      add :state, :string, null: false, default: "open"
      add :resolved_at, :utc_datetime_usec, null: true
      timestamps(type: :utc_datetime_usec)
    end

    create table(:timeline_agent_lifecycles) do
      add :kind, :string, null: false
      add :from_version, :string, null: true
      add :to_version, :string, null: true
      add :detail, :string, null: true
      timestamps(type: :utc_datetime_usec)
    end
  end

  def down do
    drop table(:timeline_agent_lifecycles)
    drop table(:timeline_credit_alerts)
    drop table(:timeline_approvals)
    drop table(:timeline_text_messages)
    drop table(:timeline_events)
  end
end
