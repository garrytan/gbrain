class AddSentByToUserEmails < ActiveRecord::Migration[8.0]
  def change
    add_reference :user_emails, :sent_by, foreign_key: { to_table: :users }, null: true
  end
end
