class CreatePostAuthors < ActiveRecord::Migration[8.1]
  def up
    create_table :post_authors do |t|
      t.references :post, null: false, foreign_key: true
      t.references :user, null: false, foreign_key: true
      t.integer :position, null: false, default: 0
      t.timestamps
    end

    add_index :post_authors, [:post_id, :user_id], unique: true
    add_index :post_authors, [:post_id, :position]

    # Seed post_authors from existing author_id
    execute <<~SQL
      INSERT INTO post_authors (post_id, user_id, position, created_at, updated_at)
      SELECT id, author_id, 0, NOW(), NOW()
      FROM posts
      WHERE author_id IS NOT NULL
    SQL
  end

  def down
    drop_table :post_authors
  end
end
