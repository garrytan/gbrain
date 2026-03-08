class DropUniqueEventInvitationContextIndex < ActiveRecord::Migration[8.0]
  def change
    remove_index :user_emails, name: "idx_user_emails_unique_event_invitation_context"
  end
end
