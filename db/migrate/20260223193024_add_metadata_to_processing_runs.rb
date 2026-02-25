class AddMetadataToProcessingRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :processing_runs, :metadata, :jsonb, default: {}
  end
end
