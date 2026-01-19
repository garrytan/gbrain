class CreatePosts < ActiveRecord::Migration[8.1]
  def change
    create_table :posts do |t|
      t.string :title, null: false
      t.string :slug, null: false
      t.references :author, null: false, foreign_key: { to_table: :users }
      t.string :visibility, null: false, default: "public"
      t.string :status, null: false, default: "draft"
      t.datetime :published_at

      t.timestamps
    end
    add_index :posts, :slug, unique: true
    add_index :posts, :status
    add_index :posts, :visibility
  end
end
