class AddPublishAtToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :publish_at, :datetime
    add_index :posts, :publish_at, where: "publish_at IS NOT NULL AND status = 'draft'", name: "index_posts_on_publish_at_drafts"
  end
end
