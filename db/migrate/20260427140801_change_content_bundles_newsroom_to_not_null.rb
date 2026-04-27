class ChangeContentBundlesNewsroomToNotNull < ActiveRecord::Migration[8.0]
  # Schema C step 2: flip content_bundles.newsroom_id to NOT NULL.

  def up
    null_count = execute("SELECT COUNT(*) FROM content_bundles WHERE newsroom_id IS NULL").first["count"].to_i
    if null_count > 0
      raise "Cannot flip NOT NULL: #{null_count} content_bundles rows have NULL newsroom_id. Re-run BackfillContentBundlesNewsroom."
    end

    change_column_null :content_bundles, :newsroom_id, false
  end

  def down
    change_column_null :content_bundles, :newsroom_id, true
  end
end
