class AddUserToProcessingRuns < ActiveRecord::Migration[8.1]
  def change
    add_reference :processing_runs, :user, foreign_key: true, null: true
  end
end
