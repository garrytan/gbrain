class CreateArticleCrawls < ActiveRecord::Migration[8.1]
  def change
    create_table :article_crawls do |t|
      t.references :crawl_run, null: false, foreign_key: true
      t.references :content_source, foreign_key: true  # set after successful crawl

      t.string :url, null: false
      t.integer :status, default: 0    # pending, fetching, parsing, embedding, completed, failed, skipped
      t.text :error_message
      t.datetime :started_at
      t.datetime :completed_at

      t.timestamps
    end

    add_index :article_crawls, [:crawl_run_id, :status]
    add_index :article_crawls, :url
  end
end
