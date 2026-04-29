class BackfillContentSourcesNewsroom < ActiveRecord::Migration[8.0]
  # Batched backfill of content_sources.newsroom_id to GL.
  # GL has been the only active newsroom up to this migration, so every
  # existing ContentSource (regardless of source_type) is logically owned
  # by GL. writing_sample rows are intentionally backfilled here as well
  # so the column is uniformly populated; the partial unique index added
  # in the next migration treats writing_samples specially.
  #
  # Single-statement UPDATE on content_sources would block ProcessJob
  # writes due to the table size (RAG corpus). Batched in 1000-row chunks
  # to keep each lock window short.
  disable_ddl_transaction!

  def up
    gl = Newsroom.find_by!(slug: "garrys-list")

    ContentSource.unscoped.where(newsroom_id: nil).in_batches(of: 1000) do |batch|
      batch.update_all(newsroom_id: gl.id)
    end

    null_count = ContentSource.unscoped.where(newsroom_id: nil).count
    if null_count > 0
      raise "Backfill incomplete: #{null_count} content_sources still have NULL newsroom_id"
    end
  end

  def down
    # Backfill is a one-way data fix; rolling back the column add (the prior
    # migration) drops the data anyway. No-op on rollback.
  end
end
