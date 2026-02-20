class AddEmbeddingToContentBundles < ActiveRecord::Migration[8.1]
  def change
    add_column :content_bundles, :embedding, :vector, limit: 1536
    add_column :content_bundles, :topic_summary, :text
    add_column :content_bundles, :promoted_at, :datetime
    add_column :content_bundles, :promoted_by_id, :bigint

    add_index :content_bundles, :embedding, using: :hnsw, opclass: :vector_cosine_ops, name: "idx_content_bundles_embedding_hnsw"
    add_index :content_bundles, :promoted_by_id
    add_foreign_key :content_bundles, :content_bundles, column: :promoted_by_id
  end
end
