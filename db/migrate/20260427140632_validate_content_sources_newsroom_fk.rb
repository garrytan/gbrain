class ValidateContentSourcesNewsroomFk < ActiveRecord::Migration[8.0]
  # Companion to 20260427140629 which adds the FK with validate: false to
  # avoid an ACCESS EXCLUSIVE lock on the RAG-corpus-sized content_sources
  # table. Once the backfill (20260427140630) has populated newsroom_id for
  # every row, this migration runs the row-by-row validation as a SHARE-lock
  # operation, which doesn't block writes.
  #
  # On staging the FK was added with validate: true (old migration code).
  # validate_foreign_key is a no-op for an already-valid FK, so this migration
  # is safe to apply to staging post-hoc as well as to fresh DBs.

  def up
    validate_foreign_key :content_sources, :newsrooms
  end

  def down
    # No-op — un-validating a FK isn't a meaningful rollback.
  end
end
