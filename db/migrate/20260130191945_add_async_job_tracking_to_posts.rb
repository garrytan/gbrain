class AddAsyncJobTrackingToPosts < ActiveRecord::Migration[8.1]
  def change
    add_column :posts, :async_job_type, :string
    add_column :posts, :async_job_started_at, :datetime
  end
end
