class ChangeContentSourcesNewsroomToNotNull < ActiveRecord::Migration[8.0]
  # Schema C step 1: flip content_sources.newsroom_id to NOT NULL.
  # Pre-flight verification: every row must have newsroom_id set (Schema A
  # backfill should have handled this).

  def up
    null_count = execute("SELECT COUNT(*) FROM content_sources WHERE newsroom_id IS NULL").first["count"].to_i
    if null_count > 0
      raise "Cannot flip NOT NULL: #{null_count} content_sources rows have NULL newsroom_id. Re-run BackfillContentSourcesNewsroom."
    end

    change_column_null :content_sources, :newsroom_id, false
  end

  def down
    change_column_null :content_sources, :newsroom_id, true
  end
end
