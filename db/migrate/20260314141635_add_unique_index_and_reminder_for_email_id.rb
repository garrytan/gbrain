class AddUniqueIndexAndReminderForEmailId < ActiveRecord::Migration[8.1]
  def change
    # Replace plain btree with unique partial index — prevents duplicate active drafts per reply.
    # Terminal states (sent, bounced) are excluded so new drafts can be created after delivery.
    # The regenerate flow destroys the old email first, so it won't conflict.
    remove_index :user_emails, :in_response_to_reply_id
    add_index :user_emails, :in_response_to_reply_id,
              unique: true,
              where: "in_response_to_reply_id IS NOT NULL AND status NOT IN ('sent', 'bounced')",
              name: "index_user_emails_unique_active_draft_per_reply"

    # Reminder emails: FK to the sent email being followed up on.
    # A reminder is a manual follow-up note, distinct from an AI-generated response.
    add_reference :user_emails, :reminder_for_email,
                  foreign_key: { to_table: :user_emails },
                  null: true

    # One active reminder draft per sent email (multiple sent reminders allowed).
    add_index :user_emails, :reminder_for_email_id,
              unique: true,
              where: "reminder_for_email_id IS NOT NULL AND status NOT IN ('sent', 'bounced')",
              name: "index_user_emails_unique_active_reminder_per_email"
  end
end
