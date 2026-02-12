class CreateArticleViews < ActiveRecord::Migration[8.1]
  def change
    create_table :article_views do |t|
      t.references :user, null: false, foreign_key: true
      t.references :post, null: false, foreign_key: true
      t.integer :duration_seconds, default: 0
      t.datetime :visited_at, null: false
      t.timestamps
    end

    add_index :article_views, [:user_id, :post_id, :visited_at]
    add_index :article_views, [:post_id, :visited_at]
    add_index :article_views, [:user_id, :visited_at]
  end
end
