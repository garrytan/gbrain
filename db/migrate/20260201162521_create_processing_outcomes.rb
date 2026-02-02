class CreateProcessingOutcomes < ActiveRecord::Migration[8.0]
  def change
    create_table :processing_outcomes do |t|
      # Link to parent run
      t.references :processing_run, null: false, index: true

      # What was processed
      t.string :operation_type, null: false  # "crawl", "youtube_transcript", "video_transcribe", "image_ocr"
      t.string :service_name                 # "firecrawl", "supadata", "whisper", "claude_vision"

      # Link to SPECIFIC objects
      t.references :content_source, null: true, index: true
      t.references :content_media, null: true, index: true

      # Execution context
      t.string :thread_id                    # Concurrent thread identifier
      t.integer :batch_number                # Which batch (1, 2, 3...)
      t.integer :pass_number                 # Which pass of the loop

      # Outcome
      t.string :outcome, null: false         # "success", "api_error", "timeout", "code_error", "rate_limited"
      t.float :duration_ms

      # Error details (for failures)
      t.string :error_class                  # "StandardError", "Timeout::Error", "NoMethodError"
      t.text :error_message
      t.text :error_backtrace                # First 20 lines
      t.jsonb :error_context, default: {}    # Request params, response codes

      # Retry tracking
      t.integer :attempt_number, default: 1  # Which attempt (1, 2, 3)
      t.boolean :will_retry, default: false

      t.datetime :started_at
      t.datetime :completed_at
      t.timestamps
    end

    add_index :processing_outcomes, :operation_type
    add_index :processing_outcomes, :outcome
    add_index :processing_outcomes, [:operation_type, :outcome]
    add_index :processing_outcomes, [:processing_run_id, :started_at]
  end
end
