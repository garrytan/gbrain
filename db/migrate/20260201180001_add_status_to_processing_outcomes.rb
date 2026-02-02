class AddStatusToProcessingOutcomes < ActiveRecord::Migration[8.0]
  def change
    # ProcessingOutcome already has: operation_type, outcome (success/api_error/etc), duration_ms
    # Add status for real-time tracking: running/success/failed (no pending - create when work starts)
    # Add target_url for display in queue:doing
    add_column :processing_outcomes, :status, :string, default: "running"
    add_column :processing_outcomes, :target_url, :string

    add_index :processing_outcomes, [:processing_run_id, :status]
  end
end
