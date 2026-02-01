class CreateProcessingRuns < ActiveRecord::Migration[8.0]
  def change
    create_table :processing_runs do |t|
      # Job identification
      t.string :job_id, null: false, index: { unique: true }  # Solid Queue job ID
      t.string :job_type, default: "ProcessJob"          # For future job types

      # What was processed
      t.references :x_post, null: true, index: true
      t.references :content_bundle, null: true, index: true

      # Overall status
      t.string :status, default: "running"  # running, complete, failed, degraded, timeout
      t.string :final_step                  # Last processing_step reached

      # Timing
      t.datetime :started_at
      t.datetime :completed_at
      t.float :duration_ms
      t.float :estimated_duration_ms        # Pre-calculated estimate

      # Outcome counts (denormalized for quick display)
      t.integer :work_items_total, default: 0
      t.integer :work_items_success, default: 0
      t.integer :work_items_failed, default: 0

      # Error summary (if failed)
      t.string :error_class
      t.text :error_message
      t.text :error_backtrace

      # Degradation info
      t.string :degraded_reason              # "timeout", "api_failures"
      t.jsonb :degraded_details, default: {}

      t.timestamps
    end

    add_index :processing_runs, :status
    add_index :processing_runs, :started_at
    add_index :processing_runs, [:status, :started_at]
  end
end
