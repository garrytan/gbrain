class AddResendEmailIdToUserReplies < ActiveRecord::Migration[8.0]
  def change
    add_column :user_replies, :resend_email_id, :string
    add_index :user_replies, :resend_email_id, unique: true, where: "resend_email_id IS NOT NULL"
  end
end
