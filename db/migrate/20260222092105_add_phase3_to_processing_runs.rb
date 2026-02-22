class AddPhase3ToProcessingRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :processing_runs, :phase_3_started_at, :datetime
    add_column :processing_runs, :phase_3_completed_at, :datetime
  end
end
