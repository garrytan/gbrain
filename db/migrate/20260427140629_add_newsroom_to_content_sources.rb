class AddNewsroomToContentSources < ActiveRecord::Migration[8.0]
  # First step of the per-newsroom independent pipelines migration.
  # Adds a nullable newsroom_id to content_sources. Backfill runs in the next
  # migration. NOT NULL flip + global-unique-index drop happen in Schema C
  # after the new composite unique index is verified live.
  #
  # writing_sample source_type is excluded from per-newsroom scoping (voice
  # content is per-user, not per-newsroom). The composite unique index added
  # in the next migration uses a partial filter so writing_samples keep their
  # existing global uniqueness semantics.

  def change
    add_reference :content_sources, :newsroom, null: true, foreign_key: true, index: true
  end
end
