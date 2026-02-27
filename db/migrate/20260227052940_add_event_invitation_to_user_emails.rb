class AddEventInvitationToUserEmails < ActiveRecord::Migration[8.1]
  def change
    add_reference :user_emails, :event_invitation, null: true, foreign_key: true
  end
end
