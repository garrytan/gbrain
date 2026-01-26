class CreatePermaslugsForExistingPosts < ActiveRecord::Migration[8.1]
  def up
    # Create a permaslug for each existing post
    execute <<-SQL
      INSERT INTO permaslugs (post_id, slug, "primary", created_at, updated_at)
      SELECT id, slug, true, NOW(), NOW()
      FROM posts
      WHERE NOT EXISTS (
        SELECT 1 FROM permaslugs WHERE permaslugs.post_id = posts.id
      )
    SQL
  end

  def down
    # Remove all permaslugs (they'll be recreated by the callback)
    execute "DELETE FROM permaslugs"
  end
end
