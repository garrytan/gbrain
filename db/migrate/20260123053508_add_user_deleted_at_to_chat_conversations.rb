class AddUserDeletedAtToChatConversations < ActiveRecord::Migration[8.1]
  def change
    add_column :chat_conversations, :user_deleted_at, :datetime
  end
end
