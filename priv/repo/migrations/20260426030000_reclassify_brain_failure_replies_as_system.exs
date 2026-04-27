defmodule GStack.Repo.Migrations.ReclassifyBrainFailureRepliesAsSystem do
  use Ecto.Migration

  @moduledoc """
  Pre-existing assistant messages that hold a failure summary like
  "(brain didn't reply: ...)" or "(brain crashed: ...)" should be
  rendered as Slack-style system messages, not as fake brain replies.
  Updates their role from `assistant` to `system` so the UI picks the
  right component.

  Idempotent: running twice changes nothing on the second pass since
  the WHERE clause excludes rows already at role='system'.
  """

  def up do
    execute("""
    UPDATE openclaw_messages
    SET role = 'system'
    WHERE role = 'assistant'
      AND (
        content LIKE '(brain didn''t reply:%'
        OR content LIKE '(brain crashed:%'
        OR content LIKE 'Brain didn''t reply:%'
        OR content LIKE 'Brain crashed:%'
      )
    """)
  end

  def down do
    # Reversible: same shape would re-fire `up/0`. We don't restore the
    # synthetic-assistant-reply representation because it was wrong in
    # the first place.
    execute("""
    UPDATE openclaw_messages
    SET role = 'assistant'
    WHERE role = 'system'
      AND (
        content LIKE '(brain didn''t reply:%'
        OR content LIKE '(brain crashed:%'
        OR content LIKE 'Brain didn''t reply:%'
        OR content LIKE 'Brain crashed:%'
      )
    """)
  end
end
