class AddErrorTrackingToDigestRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :digest_runs, :error_message, :text
    add_column :digest_runs, :failed_count, :integer, default: 0, null: false
  end
end
