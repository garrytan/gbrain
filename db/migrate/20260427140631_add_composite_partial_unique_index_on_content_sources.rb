class AddCompositePartialUniqueIndexOnContentSources < ActiveRecord::Migration[8.0]
  # Adds the new (source_url, newsroom_id) composite unique index that will
  # eventually replace the global unique index on source_url. The old global
  # index stays in place until Schema C — uniqueness is enforced by both
  # during the transition.
  #
  # Partial filter excludes writing_sample rows: writing samples are per-user
  # voice training content, not per-newsroom. They keep their global
  # uniqueness via the existing index and stay on newsroom_id = GL after
  # backfill (effectively unused for those rows).
  disable_ddl_transaction!

  def change
    add_index :content_sources, [:source_url, :newsroom_id],
              unique: true,
              where: "source_type != 'writing_sample'",
              algorithm: :concurrently,
              if_not_exists: true,
              name: "idx_content_sources_url_newsroom"
  end
end
