class AddEventEmailRunToUserEmails < ActiveRecord::Migration[8.0]
  def change
    add_reference :user_emails, :event_email_run, null: true, foreign_key: true

    add_index :user_emails, [:event_email_run_id, :user_id], unique: true,
      where: "event_email_run_id IS NOT NULL",
      name: "idx_user_emails_on_event_email_run_and_user"
    add_index :user_emails, [:event_email_run_id, :status],
      where: "event_email_run_id IS NOT NULL",
      name: "idx_user_emails_on_event_email_run_and_status"
  end
end
