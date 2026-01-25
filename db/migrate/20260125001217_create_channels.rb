class CreateChannels < ActiveRecord::Migration[8.1]
  def change
    create_table :channels do |t|
      t.string :channel_type, null: false  # "issue", "race", "proposition", "politician"
      t.string :name, null: false          # slug: "housing", "sf_prop_m_2024"
      t.string :display_name, null: false  # "Housing & YIMBY", "SF Prop M (2024)"
      t.text :description
      t.jsonb :keywords, default: []       # for keyword matching
      t.jsonb :metadata, default: {}       # type-specific: election_date, jurisdiction, party, etc.
      t.vector :embedding, limit: 1536     # for semantic similarity
      t.boolean :is_active, default: true
      t.integer :position, default: 0
      t.timestamps
    end

    add_index :channels, :name, unique: true
    add_index :channels, :channel_type
    add_index :channels, :is_active
    add_index :channels, :embedding, using: :hnsw, opclass: :vector_cosine_ops
  end
end
