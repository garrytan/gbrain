class CreateDraftComments < ActiveRecord::Migration[8.0]
  def change
    create_table :draft_comments do |t|
      t.references :post, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.text :body, null: false
      t.text :highlighted_text, null: false
      t.text :text_context
      t.integer :paragraph_index

      t.timestamps
    end

    add_index :draft_comments, [:post_id, :created_at]
  end
end
