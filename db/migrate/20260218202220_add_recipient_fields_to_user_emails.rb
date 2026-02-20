class AddRecipientFieldsToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_column :user_emails, :final_to, :jsonb, default: []
    add_column :user_emails, :final_cc, :jsonb, default: []
    add_column :user_emails, :final_bcc, :jsonb, default: []
  end
end
