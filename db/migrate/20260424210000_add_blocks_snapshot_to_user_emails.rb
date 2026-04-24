class AddBlocksSnapshotToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_column :user_emails, :blocks, :jsonb
  end
end
