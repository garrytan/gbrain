class AddPreviousErrorMessageToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_column :user_emails, :previous_error_message, :text
  end
end
