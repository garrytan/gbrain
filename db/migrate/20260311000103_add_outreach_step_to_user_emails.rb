class AddOutreachStepToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_column :user_emails, :outreach_step, :string
    add_index :user_emails, [:user_id, :email_type, :outreach_step]
  end
end
