class CreateIngestLogs < ActiveRecord::Migration[8.0]
  def change
    create_table :ingest_logs do |t|
      # Link to relevant records (all nullable for flexibility)
      t.references :x_post, null: true, index: true
      t.references :content_source, null: true, index: true
      t.references :content_bundle, null: true, index: true
      t.references :content_media, null: true, index: true

      # Correlation for parallel threads
      t.string :job_id, index: true           # ProcessTweetJob ID
      t.string :thread_id                      # Concurrent thread identifier

      # Log data
      t.string :step                           # ingest, parallel_io, crawl, transcribe, ocr, evaluate, generate
      t.string :level, default: "info"         # info, warn, error
      t.text :message
      t.float :duration_ms                     # How long this operation took
      t.jsonb :metadata, default: {}           # Extra context

      # Append-only: no updated_at needed
      t.datetime :created_at, null: false
    end

    add_index :ingest_logs, [:x_post_id, :created_at]  # Timeline per XPost
    add_index :ingest_logs, [:job_id, :created_at]     # All logs from one job run
    add_index :ingest_logs, :level                      # Filter errors quickly
    add_index :ingest_logs, :step                       # Filter by processing step
  end
end
