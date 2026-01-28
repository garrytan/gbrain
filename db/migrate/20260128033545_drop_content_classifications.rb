class DropContentClassifications < ActiveRecord::Migration[8.0]
  def up
    drop_table :content_classifications
  end

  def down
    create_table :content_classifications do |t|
      t.references :content_source, null: false, foreign_key: true
      t.references :channel, null: false, foreign_key: true
      t.string :classification_source, null: false
      t.float :confidence, null: false, default: 1.0
      t.text :reasoning
      t.timestamps
    end
    add_index :content_classifications, [:content_source_id, :channel_id], unique: true
  end
end
