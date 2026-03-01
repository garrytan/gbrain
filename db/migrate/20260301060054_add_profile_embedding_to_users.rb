class AddProfileEmbeddingToUsers < ActiveRecord::Migration[8.1]
  def change
    add_column :users, :profile_embedding, :vector, limit: 1536
    add_index :users, :profile_embedding, using: :hnsw, opclass: :vector_cosine_ops
  end
end
