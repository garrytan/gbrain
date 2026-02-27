class AddUniqueIndexForEventInvitationEmails < ActiveRecord::Migration[8.0]
  def change
    add_index :user_emails, [:event_invitation_id, :email_type, :user_context],
      unique: true,
      where: "event_invitation_id IS NOT NULL",
      name: "idx_user_emails_unique_event_invitation_context"
  end
end
