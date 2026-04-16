class AddBlocksToEventEmailRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :event_email_runs, :blocks, :jsonb, default: [], null: false
  end
end
