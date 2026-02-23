class AddMetricsToXPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :x_posts, :metrics, :jsonb, default: {}, null: false
  end
end
