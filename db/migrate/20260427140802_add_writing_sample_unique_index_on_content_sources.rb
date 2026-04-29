class AddWritingSampleUniqueIndexOnContentSources < ActiveRecord::Migration[8.0]
  # Schema C step 3: add a writing_sample-only partial unique index on
  # source_url before we drop the global unique index in step 4.
  #
  # writing_sample ContentSources are per-user voice training content,
  # newsroom-agnostic. The composite (source_url, newsroom_id) index
  # excludes them. To preserve their existing global uniqueness, add a
  # partial unique index scoped to source_type = 'writing_sample'.
  disable_ddl_transaction!

  def change
    add_index :content_sources, :source_url,
              unique: true,
              where: "source_type = 'writing_sample'",
              algorithm: :concurrently,
              if_not_exists: true,
              name: "idx_content_sources_writing_sample_url"
  end
end
