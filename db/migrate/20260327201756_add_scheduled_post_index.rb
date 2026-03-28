class AddScheduledPostIndex < ActiveRecord::Migration[8.1]
  def change
    add_index :posts, :publish_at,
      where: "publish_at IS NOT NULL AND status = 'scheduled'",
      name: "index_posts_on_publish_at_scheduled"
  end
end
