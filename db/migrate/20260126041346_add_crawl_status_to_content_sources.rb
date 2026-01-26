class AddCrawlStatusToContentSources < ActiveRecord::Migration[8.1]
  def change
    add_column :content_sources, :crawl_status, :string, default: "pending", null: false
    add_column :content_sources, :last_error, :text
    add_column :content_sources, :error_count, :integer, default: 0, null: false
    add_column :content_sources, :last_attempted_at, :datetime

    add_index :content_sources, :crawl_status
    add_index :content_sources, [:crawl_status, :error_count]
  end
end
