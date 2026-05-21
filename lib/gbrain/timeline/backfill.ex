defmodule GBrain.Timeline.Backfill do
  @moduledoc """
  One-time data migration: copy `openclaw_messages` rows into
  `timeline_events` + `timeline_text_messages`.

  Idempotent on (harness_id, occurred_at, :text_message) — re-running
  skips rows already present. Safe to run alongside live writes once
  the LV is reading from the timeline (the existing
  `Harnesses.send_message/4` path will be retired in the same deploy
  that lands the LV rewire, so concurrent writes against
  `openclaw_messages` stop at cutover).

  Removed in a follow-up commit after the old `openclaw_*` tables
  are dropped.
  """

  import Ecto.Query

  alias GBrain.Harnesses.{Chat, Harness, Message}
  alias GBrain.Repo
  alias GBrain.Timeline.{Event, TextMessage}

  @type opts :: [
          dry_run: boolean(),
          harness_id: integer() | nil
        ]

  @type result :: %{migrated: non_neg_integer(), skipped: non_neg_integer()}

  @spec run(opts()) :: result()
  def run(opts \\ []) do
    dry_run? = Keyword.get(opts, :dry_run, false)
    harness_id = Keyword.get(opts, :harness_id)

    rows = fetch_source_rows(harness_id)

    result =
      Enum.reduce(rows, %{migrated: 0, skipped: 0}, fn row, acc ->
        case migrate_one(row, dry_run?) do
          :migrated -> %{acc | migrated: acc.migrated + 1}
          :skipped -> %{acc | skipped: acc.skipped + 1}
        end
      end)

    unless dry_run?, do: stamp_completed(harness_id)

    result
  end

  # Stamp `harnesses.timeline_backfilled_at` once a brain's rows are
  # all migrated. Subsequent backfill calls + the LV's lazy-backfill
  # gate both check this column and skip on hit.
  defp stamp_completed(nil) do
    Repo.update_all(
      from(h in Harness, where: is_nil(h.timeline_backfilled_at)),
      set: [timeline_backfilled_at: DateTime.utc_now()]
    )
  end

  defp stamp_completed(harness_id) do
    Repo.update_all(
      from(h in Harness, where: h.id == ^harness_id and is_nil(h.timeline_backfilled_at)),
      set: [timeline_backfilled_at: DateTime.utc_now()]
    )
  end

  defp fetch_source_rows(nil) do
    base_query() |> Repo.all()
  end

  defp fetch_source_rows(harness_id) do
    base_query()
    |> where([m, _c], m.harness_id == ^harness_id)
    |> Repo.all()
  end

  defp base_query do
    from m in Message,
      join: c in Chat,
      on: c.id == m.chat_id,
      order_by: [asc: m.inserted_at, asc: m.id],
      select: %{
        message_id: m.id,
        harness_id: m.harness_id,
        role: m.role,
        content: m.content,
        user_id: m.user_id,
        occurred_at: m.inserted_at,
        thread_id: c.openclaw_session_id
      }
  end

  defp migrate_one(row, dry_run?) do
    cond do
      already_migrated?(row) -> :skipped
      dry_run? -> :migrated
      true -> do_migrate(row)
    end
  end

  defp already_migrated?(%{harness_id: h_id, occurred_at: occurred_at}) do
    Repo.exists?(
      from e in Event,
        where:
          e.harness_id == ^h_id and
            e.event_type == :text_message and
            e.occurred_at == ^occurred_at
    )
  end

  defp do_migrate(row) do
    # Backfilled rows preserve the source timestamps so forensics on
    # body.inserted_at line up with the chat history. Bypasses
    # changeset validations so legacy rows with empty / over-length
    # content still migrate intact.
    body = %TextMessage{
      content: row.content || "",
      completed_at: row.occurred_at,
      inserted_at: row.occurred_at,
      updated_at: row.occurred_at
    }

    case Repo.transaction(fn ->
           {:ok, inserted_body} = Repo.insert(body)

           %{
             harness_id: row.harness_id,
             actor_kind: actor_kind(row.role),
             actor_user_id: actor_user_id(row.role, row.user_id),
             event_type: :text_message,
             thread_id: row.thread_id,
             body_id: inserted_body.id,
             occurred_at: row.occurred_at
           }
           |> Event.changeset()
           |> Repo.insert(
             on_conflict: :nothing,
             conflict_target: [:harness_id, :thread_id, :occurred_at, :event_type]
           )
         end) do
      {:ok, _} -> :migrated
      {:error, _} -> :skipped
    end
  end

  defp actor_kind(:user), do: :user
  defp actor_kind(:assistant), do: :agent
  defp actor_kind(:system), do: :system

  defp actor_user_id(:user, user_id), do: user_id
  defp actor_user_id(_, _), do: nil
end
