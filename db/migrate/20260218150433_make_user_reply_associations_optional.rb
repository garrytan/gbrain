class MakeUserReplyAssociationsOptional < ActiveRecord::Migration[8.1]
  def up
    change_column_null :user_replies, :user_email_id, true
    change_column_null :user_replies, :user_id, true

    # conversation_id was FK'd to user_emails(id), but cold inbound replies
    # need to self-assign their own ID as conversation_id. Drop the FK so
    # conversation_id is a logical grouping key, not a strict reference.
    remove_foreign_key :user_replies, column: :conversation_id
  end

  def down
    add_foreign_key :user_replies, :user_emails, column: :conversation_id
    change_column_null :user_replies, :user_id, false
    change_column_null :user_replies, :user_email_id, false
  end
end
