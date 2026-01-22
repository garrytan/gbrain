class CreateContentChunks < ActiveRecord::Migration[8.1]
  def change
    create_table :content_chunks do |t|
      t.references :content_source, null: false, foreign_key: true
      t.text :chunk_text, null: false
      t.integer :chunk_position
      t.vector :embedding, limit: 1536  # OpenAI text-embedding-3-small dimensions (within HNSW limit)
      t.integer :token_count
      t.datetime :embedded_at

      t.timestamps
    end

    # Add HNSW index for fast similarity search
    add_index :content_chunks, :embedding, using: :hnsw, opclass: :vector_cosine_ops
  end
end
