class AddAdminTrackingToStories < ActiveRecord::Migration[8.0]
  def change
    add_column :stories, :admin_edited_at, :datetime
    add_column :stories, :excluded_post_ids, :integer, array: true, default: []
  end
end
