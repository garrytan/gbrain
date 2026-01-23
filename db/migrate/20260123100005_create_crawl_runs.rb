class CreateCrawlRuns < ActiveRecord::Migration[8.1]
  def change
    create_table :crawl_runs do |t|
      t.references :publication, null: false, foreign_key: true

      t.integer :status, default: 0     # pending, discovering, crawling, completed, failed
      t.datetime :started_at
      t.datetime :completed_at

      # Progress tracking
      t.integer :total_articles, default: 0
      t.integer :processed_articles, default: 0
      t.integer :successful_articles, default: 0
      t.integer :failed_articles, default: 0
      t.integer :skipped_articles, default: 0

      t.text :error_message
      t.jsonb :metadata, default: {}    # discovered URLs, timing stats

      t.timestamps
    end

    add_index :crawl_runs, [:publication_id, :status]
    add_index :crawl_runs, :created_at
  end
end
