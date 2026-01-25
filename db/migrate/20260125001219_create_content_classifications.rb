class CreateContentClassifications < ActiveRecord::Migration[8.1]
  def change
    create_table :content_classifications do |t|
      t.references :content_source, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.float :confidence, null: false, default: 1.0
      t.string :classification_source, null: false  # "keyword", "llm", "manual"
      t.text :reasoning
      t.timestamps
    end

    add_index :content_classifications, [:content_source_id, :channel_id], unique: true, name: "idx_content_class_unique"
    add_index :content_classifications, :classification_source
  end
end
