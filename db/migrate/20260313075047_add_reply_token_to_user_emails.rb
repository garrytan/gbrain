class AddReplyTokenToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_column :user_emails, :reply_token, :string
    add_index :user_emails, :reply_token, unique: true, where: "reply_token IS NOT NULL"
  end
end
