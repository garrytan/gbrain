class AddPinnedPositionToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :pinned_position, :integer

    # Unique index - only one post per position (nulls allowed)
    add_index :posts, :pinned_position, unique: true, where: "pinned_position IS NOT NULL"

    # Migrate existing pinned post to position 1 (hero)
    reversible do |dir|
      dir.up do
        execute <<-SQL
          UPDATE posts
          SET pinned_position = 1
          WHERE pinned = true
          AND id = (
            SELECT id FROM posts
            WHERE pinned = true
            ORDER BY pinned_at DESC
            LIMIT 1
          )
        SQL
      end
    end
  end
end
