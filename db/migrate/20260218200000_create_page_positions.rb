class CreatePagePositions < ActiveRecord::Migration[8.0]
  def up
    # Create the polymorphic page_positions table
    create_table :page_positions do |t|
      t.string :page, null: false
      t.integer :position, null: false
      t.string :positionable_type, null: false
      t.bigint :positionable_id, null: false
      t.datetime :pinned_at

      t.timestamps
    end

    # Only one item can occupy a given position on a given page
    add_index :page_positions, [:page, :position], unique: true
    # Look up all positions for a given item
    add_index :page_positions, [:positionable_type, :positionable_id]

    # Migrate existing Post.pinned_position data to page_positions
    execute <<~SQL
      INSERT INTO page_positions (page, position, positionable_type, positionable_id, pinned_at, created_at, updated_at)
      SELECT 'homepage', pinned_position, 'Post', id, pinned_at, NOW(), NOW()
      FROM posts
      WHERE pinned_position IS NOT NULL
    SQL

    # Drop pin columns from posts
    remove_index :posts, name: :index_posts_on_pinned_position, if_exists: true
    remove_index :posts, name: :index_posts_on_pinned_unique, if_exists: true
    remove_column :posts, :pinned_position, :integer
    remove_column :posts, :pinned_at, :datetime
    remove_column :posts, :pinned, :boolean
  end

  def down
    # Restore columns on posts
    add_column :posts, :pinned_position, :integer
    add_column :posts, :pinned_at, :datetime
    add_column :posts, :pinned, :boolean, default: false, null: false

    # Migrate data back
    execute <<~SQL
      UPDATE posts
      SET pinned_position = pp.position,
          pinned_at = pp.pinned_at,
          pinned = CASE WHEN pp.position = 1 THEN true ELSE false END
      FROM page_positions pp
      WHERE pp.positionable_type = 'Post'
        AND pp.positionable_id = posts.id
        AND pp.page = 'homepage'
    SQL

    add_index :posts, :pinned_position, unique: true, where: "pinned_position IS NOT NULL", name: :index_posts_on_pinned_position
    add_index :posts, :pinned, unique: true, where: "pinned = true", name: :index_posts_on_pinned_unique

    drop_table :page_positions
  end
end
