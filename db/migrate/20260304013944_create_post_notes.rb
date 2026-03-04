class CreatePostNotes < ActiveRecord::Migration[8.1]
  def change
    create_table :post_notes do |t|
      t.references :post, null: false, foreign_key: true
      t.references :author, null: false, foreign_key: { to_table: :users }
      t.text :body
      t.integer :priority
      t.datetime :resolved_at
      t.references :resolved_by, foreign_key: { to_table: :users }
      t.timestamps
    end
    add_index :post_notes, [:post_id, :author_id], unique: true
  end
end
