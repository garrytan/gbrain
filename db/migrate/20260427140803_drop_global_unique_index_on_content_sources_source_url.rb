class DropGlobalUniqueIndexOnContentSourcesSourceUrl < ActiveRecord::Migration[8.0]
  # Schema C step 4: drop the global unique index on content_sources.source_url.
  # Replaced by:
  #   - idx_content_sources_url_newsroom (composite, partial, excludes writing_sample)
  #   - idx_content_sources_writing_sample_url (partial, writing_sample only)
  #
  # Both partials together cover the full table, so uniqueness is enforced
  # at the DB level for every row.
  disable_ddl_transaction!

  def change
    remove_index :content_sources, :source_url,
                 unique: true,
                 algorithm: :concurrently,
                 if_exists: true,
                 name: "index_content_sources_on_source_url"
  end
end
