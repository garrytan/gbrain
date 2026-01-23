class CreatePublications < ActiveRecord::Migration[8.1]
  def change
    create_table :publications do |t|
      t.string :name, null: false
      t.string :slug, null: false
      t.string :root_url, null: false
      t.string :source_type, null: false  # growsf, substack, blog_post, etc.

      # Discovered/configured scraping patterns
      t.string :pagination_pattern       # "/page/{n}", "?page={n}", "sitemap", "rss"
      t.string :article_link_selector    # CSS selector for article links
      t.string :content_selector         # CSS selector for main content
      t.string :title_selector
      t.string :author_selector
      t.string :date_selector
      t.string :date_format              # strptime format if non-standard

      # Capabilities
      t.boolean :requires_js, default: false  # needs headless browser
      t.integer :crawl_delay_ms, default: 500 # rate limiting

      # Status
      t.integer :status, default: 0      # idle, analyzing, crawling, completed, failed
      t.datetime :last_crawled_at
      t.datetime :last_analyzed_at
      t.integer :article_count, default: 0
      t.text :last_error
      t.jsonb :crawl_notes, default: {}

      t.boolean :active, default: true
      t.timestamps
    end

    add_index :publications, :slug, unique: true
    add_index :publications, :active
  end
end
