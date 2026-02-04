class AddHomepageFieldsToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :pinned, :boolean, default: false, null: false
    add_column :posts, :pinned_at, :datetime
    add_column :posts, :view_count, :integer, default: 0, null: false
    add_column :posts, :view_count_7d, :integer, default: 0, null: false
    add_column :posts, :view_count_synced_at, :datetime

    # Unique partial index enforces only one pinned post at a time
    add_index :posts, :pinned, where: "pinned = true", unique: true, name: "index_posts_on_pinned_unique"
    add_index :posts, :view_count
    add_index :posts, :view_count_7d
  end
end
