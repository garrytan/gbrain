class AddScraperFieldsToPublications < ActiveRecord::Migration[8.0]
  def change
    add_column :publications, :rss_url, :string
    add_column :publications, :scraper_type, :string, default: "firecrawl"
    add_column :publications, :max_articles_per_sync, :integer, default: 50
  end
end
