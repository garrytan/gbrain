class MakeAllPostsPublic < ActiveRecord::Migration[8.1]
  def up
    execute "UPDATE posts SET visibility = 'public' WHERE visibility = 'members_only'"
  end

  def down
    # No-op: can't determine which posts were previously members_only
  end
end
