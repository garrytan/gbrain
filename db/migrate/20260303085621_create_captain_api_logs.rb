class CreateCaptainApiLogs < ActiveRecord::Migration[8.0]
  def change
    create_table :captain_api_logs do |t|
      t.string :endpoint, null: false          # "search" or "fetch_article"
      t.string :dataset, null: false            # "washpost", "nytimes", etc.
      t.text :query                             # search query text (null for fetch_article)
      t.string :url                             # article URL for fetch_article
      t.string :caller_name, null: false        # "fact_check", "post_research", "post_source_finder", "chat", "url_fetcher", "news_scan", "admin_playground"
      t.string :caller_context                  # "post_123", "user_456", "bundle_789"
      t.integer :result_count
      t.integer :response_time_ms
      t.boolean :cache_hit, default: false, null: false
      t.boolean :error, default: false, null: false
      t.string :error_message
      t.jsonb :metadata, default: {}
      t.timestamps
    end

    add_index :captain_api_logs, :created_at
    add_index :captain_api_logs, :caller_name
    add_index :captain_api_logs, [:created_at, :caller_name]
    add_index :captain_api_logs, [:dataset, :created_at]
  end
end
