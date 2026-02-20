class AddRetryCountToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_column :user_emails, :retry_count, :integer, default: 0, null: false
  end
end
