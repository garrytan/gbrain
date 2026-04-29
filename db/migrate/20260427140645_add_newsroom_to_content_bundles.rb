class AddNewsroomToContentBundles < ActiveRecord::Migration[8.0]
  # Adds content_bundles.newsroom_id. The column was previously listed in
  # structure.sql without a real migration that creates it (structure.sql
  # drift, see 52a76f808 + 5bc70ab36 history) — staging confirmed the column
  # did not exist on the live DB. This migration is the real one.
  #
  # Idempotent — guarded by column_exists? / foreign_key_exists? so dev DBs
  # that may already have the column from earlier reverted work are safe.
  #
  # Index built CONCURRENTLY and FK validation deferred (companion migration
  # 20260427140705_validate_content_bundles_newsroom_fk runs after the
  # backfill) — content_bundles is hot enough that an ACCESS EXCLUSIVE lock
  # would queue ProcessJob writes. Same pattern as content_sources Schema A.
  disable_ddl_transaction!

  def change
    unless column_exists?(:content_bundles, :newsroom_id)
      add_column :content_bundles, :newsroom_id, :bigint
    end

    add_index :content_bundles, :newsroom_id,
              algorithm: :concurrently,
              if_not_exists: true

    unless foreign_key_exists?(:content_bundles, :newsrooms)
      add_foreign_key :content_bundles, :newsrooms, validate: false
    end
  end
end
