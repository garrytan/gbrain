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
  #
  # IMPORTANT: index built CONCURRENTLY and FK validation deferred. content_sources
  # is the RAG-corpus-sized hot table. A blocking ACCESS EXCLUSIVE add_index runs
  # behind concurrent writes and effectively wedges the queue (saw this on
  # staging 2026-04-28 — single migration ran past 10-min release_command
  # timeout before being killed). Concurrent + unvalidated FK keeps the lock
  # window short on prod.
  #
  # Each step is idempotent. `disable_ddl_transaction!` means a mid-migration
  # crash leaves prior steps applied without recording the migration as done —
  # next attempt must resume gracefully. Belt-and-suspenders since this
  # migration partially applied on prod 2026-04-29 before the FK fix landed.
  disable_ddl_transaction!

  def change
    add_column :content_sources, :newsroom_id, :bigint, if_not_exists: true
    add_index :content_sources, :newsroom_id,
      algorithm: :concurrently, if_not_exists: true
    unless foreign_key_exists?(:content_sources, :newsrooms)
      add_foreign_key :content_sources, :newsrooms, validate: false
    end
  end
end
