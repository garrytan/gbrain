class AddDeletedAtToDigestRuns < ActiveRecord::Migration[8.1]
  def change
    add_column :digest_runs, :deleted_at, :datetime
  end
end
