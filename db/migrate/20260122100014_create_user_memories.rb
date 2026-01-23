class CreateUserMemories < ActiveRecord::Migration[8.0]
  def change
    create_table :user_memories do |t|
      t.references :user, null: false, foreign_key: true

      t.string :memory_type, null: false  # 'insight', 'preference', 'fact', 'correction'
      t.string :category                   # 'issue', 'politician', 'group', 'personal', 'behavior'
      t.text :content, null: false
      t.text :source_context

      # Confidence tracking
      t.integer :confidence, default: 50   # 0-100, increases with reinforcement
      t.integer :reinforcement_count, default: 1
      t.datetime :last_reinforced_at

      # Vector search
      t.vector :embedding, limit: 1536

      # Supersession (when memories get updated)
      t.boolean :superseded, default: false
      t.bigint :superseded_by_id

      t.timestamps
    end

    add_index :user_memories, :embedding, using: :hnsw, opclass: :vector_cosine_ops
    add_index :user_memories, [:user_id, :memory_type]
    add_index :user_memories, [:user_id, :category]
    add_index :user_memories, [:user_id, :superseded]
  end
end
